/**
 * The research loop: PLAN → SEARCH → FETCH → RANK → EXTRACT → GAP → SYNTH.
 *
 * Design notes worth keeping in mind when editing:
 *  - No stage may throw the run away. A dead source, a refused search, a
 *    malformed model reply — each degrades to "less evidence", never a crash.
 *  - Every claim is quote-verified against the chunk it came from before it is
 *    allowed into the report. Ungrounded claims are counted, not silently
 *    dropped, so the report can be honest about its own noise floor.
 */

import { createSearcher } from './search.js';
import { chunkText, createFetcher } from './fetch.js';
import { loadCorpus } from './corpus.js';
import { diversifyByDomain, pool, rankChunks } from './rank.js';
import { asStringArray } from './json.js';
import { verifyQuote } from './verify.js';
import {
  extractPrompt,
  gapPrompt,
  planPrompt,
  synthOverviewPrompt,
  synthQuestionPrompt,
} from './prompts.js';

export async function runResearch({ query, cfg, ollama, logger }) {
  const startedAt = new Date();
  const stats = {
    searches: 0,
    fetched: 0,
    fetchFailed: 0,
    chunks: 0,
    claimsProposed: 0,
    claimsGrounded: 0,
    claimsRejected: 0,
    rounds: 0,
  };

  /* ---------------------------------------------------------------- PLAN */
  logger.stage('plan', `decomposing "${query}"`);
  const plan = await makePlan({ query, cfg, ollama });
  logger.ok(`${plan.length} sub-questions`);
  for (const sq of plan) logger.debug(`  · ${sq.question}`);

  /* ------------------------------------------------- SEARCH / FETCH loop */
  const searcher = cfg.offline ? null : await createSearcher(cfg, logger);
  const fetchPage = cfg.offline ? null : createFetcher(cfg, logger);
  if (!cfg.offline) logger.info(`search backend: ${searcher.name}`);

  // url -> { url, title, text, chunks: [{text, index}] }
  const sources = new Map();

  if (cfg.offline) {
    logger.stage('corpus', `loading ${cfg.corpusDir}`);
    const docs = await loadCorpus(cfg.corpusDir, cfg, logger);
    for (const doc of docs) sources.set(doc.url, doc);
    // Count corpus documents as "fetched" so the run summary and the report's
    // statistics table describe the same thing in both modes.
    stats.fetched = docs.length;
    logger.ok(`${docs.length} local documents`);
  }

  const sections = [];
  let round = 0;
  // One mutable state object per sub-question. `pending` holds references to
  // these same objects — never copies — so claims gathered in a later round
  // land on the object synthesis will read.
  const state = plan.map((sq) => ({ question: sq.question, queries: sq.queries, claims: [] }));
  let pending = [...state];

  while (pending.length && round < cfg.maxRounds) {
    round++;
    stats.rounds = round;
    logger.stage('round', `${round}/${cfg.maxRounds} — ${pending.length} open sub-question(s)`);

    if (!cfg.offline) {
      const queries = [...new Set(pending.flatMap((sq) => sq.queries))];
      await gatherSources({
        queries, searcher, fetchPage, sources, cfg, logger, stats,
        // Hold back part of the source budget for later rounds. Without this,
        // round 1 spends all of it and the gap-filling round can only add a
        // page or two — which makes the whole loop close to pointless.
        budget: roundBudget(cfg, round, sources.size),
      });
    }

    const allChunks = flattenChunks(sources);
    stats.chunks = allChunks.length;
    if (allChunks.length === 0) {
      logger.warn('no usable source text this round');
      break;
    }

    const stillOpen = [];
    for (const sq of pending) {
      logger.stage('extract', sq.question);

      const top = await rankChunks(ollama, sq.question, allChunks, {
        topK: cfg.chunksPerQuestion,
      });
      const spread = diversifyByDomain(top, cfg.chunksPerQuestion);
      logger.debug(`  ranked ${allChunks.length} chunks → ${spread.length} selected`);

      const newClaims = await extractClaims({ sq, chunks: spread, ollama, logger, stats });
      sq.claims = dedupeClaims([...sq.claims, ...newClaims]);
      logger.ok(`${sq.claims.length} grounded claim(s)`);

      // Last round: no point asking what's missing, nothing left to do about it.
      if (round >= cfg.maxRounds || cfg.offline) continue;

      const gap = await assessGap({ sq, ollama, logger });
      if (!gap.sufficient && gap.queries.length) {
        logger.info(`  gap: ${gap.missing || 'insufficient evidence'}`);
        sq.queries = gap.queries; // mutate in place; keep the same object
        stillOpen.push(sq);
      }
    }
    pending = stillOpen;
  }

  /* --------------------------------------------------------------- SYNTH */
  logger.stage('synth', 'writing sections');
  for (const sq of state) {
    if (!sq.claims?.length) {
      sections.push({
        question: sq.question,
        answer: 'No grounded evidence was found for this sub-question.',
        confidence: 'none',
        claims: [],
      });
      continue;
    }
    const section = await synthesizeSection({ sq, ollama, logger });
    sections.push(section);
  }

  const overview = await synthesizeOverview({ query, sections, ollama, logger });

  return {
    query,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt.getTime(),
    config: {
      model: cfg.model,
      embedModel: cfg.embedModel,
      searchBackend: cfg.offline ? 'offline-corpus' : searcher.name,
      offline: cfg.offline,
      maxRounds: cfg.maxRounds,
    },
    stats,
    summary: overview.summary,
    openQuestions: overview.open_questions,
    sections,
    sources: [...sources.values()].map((s) => ({
      url: s.url,
      title: s.title,
      chars: s.text.length,
    })),
  };
}

/* ------------------------------------------------------------------ stages */

async function makePlan({ query, cfg, ollama }) {
  const fallback = [{ question: query, queries: [query] }];
  try {
    const parsed = await ollama.chatJSON(planPrompt(query, cfg), {
      validate(v) {
        const list = Array.isArray(v?.sub_questions) ? v.sub_questions : [];
        const out = list
          .map((sq) => ({
            question: String(sq?.question || '').trim(),
            queries: asStringArray(sq?.queries, { max: 3 }),
          }))
          .filter((sq) => sq.question && sq.queries.length);
        if (out.length === 0) throw new Error('no usable sub-questions');
        return out.slice(0, cfg.subQuestions);
      },
    });
    return parsed;
  } catch {
    return fallback;
  }
}

/**
 * How many new sources this round may fetch.
 *
 * The first round gets the largest share but not all of it; each later round
 * gets an equal slice of what remains, and the final round may use everything
 * left over. Exported for tests.
 */
export function roundBudget(cfg, round, alreadyHave) {
  const remaining = Math.max(0, cfg.maxSources - alreadyHave);
  if (cfg.maxRounds <= 1 || round >= cfg.maxRounds) return remaining;

  const firstRoundShare = 0.7;
  if (round === 1) return Math.max(1, Math.ceil(cfg.maxSources * firstRoundShare));

  // Spread what is left evenly over the rounds that remain.
  const roundsLeft = cfg.maxRounds - round + 1;
  return Math.max(1, Math.ceil(remaining / roundsLeft));
}

async function gatherSources({ queries, searcher, fetchPage, sources, cfg, logger, stats, budget }) {
  logger.stage('search', `${queries.length} quer${queries.length === 1 ? 'y' : 'ies'}`);

  const hits = await pool(queries, searcher.concurrency, async (q) => {
    const r = await searcher.search(q, { limit: cfg.resultsPerQuery });
    stats.searches++;
    logger.debug(`  "${q}" → ${r.length}`);
    return r;
  });

  const candidates = [];
  const seen = new Set([...sources.keys()]);
  for (const r of hits.flat().filter(Boolean)) {
    if (seen.has(r.url)) continue;
    seen.add(r.url);
    candidates.push(r);
  }

  const picked = diversifyByDomain(candidates, budget);
  if (picked.length < candidates.length) {
    logger.debug(`  ${candidates.length} candidates → fetching ${picked.length} (source budget)`);
  }
  if (picked.length === 0) {
    logger.warn('no new sources found');
    return;
  }

  logger.stage('fetch', `${picked.length} page(s), ${cfg.concurrency} at a time`);
  const pages = await pool(picked, cfg.concurrency, async (cand) => {
    const page = await fetchPage(cand.url);
    if (!page.ok) {
      stats.fetchFailed++;
      logger.debug(`  ✗ ${cand.url} (${page.reason})`);
      return null;
    }
    stats.fetched++;
    logger.debug(`  ✓ ${page.title.slice(0, 60)} (${page.chars} chars)`);
    return { ...page, title: page.title || cand.title };
  });

  for (const page of pages.filter(Boolean)) {
    const chunks = chunkText(page.text, cfg).map((text, index) => ({ text, index }));
    if (chunks.length === 0) continue;
    sources.set(page.url, { url: page.url, title: page.title, text: page.text, chunks });
  }
  logger.ok(`${stats.fetched} fetched, ${stats.fetchFailed} failed`);
}

function flattenChunks(sources) {
  const out = [];
  for (const src of sources.values()) {
    for (const chunk of src.chunks) {
      out.push({
        text: chunk.text,
        index: chunk.index,
        url: src.url,
        sourceTitle: src.title,
      });
    }
  }
  return out;
}

async function extractClaims({ sq, chunks, ollama, logger, stats }) {
  const claims = [];

  // Sequential: ollama serialises generation anyway, and this keeps the
  // GPU queue predictable while embeddings are also in flight.
  for (const chunk of chunks) {
    let parsed;
    try {
      parsed = await ollama.chatJSON(
        extractPrompt(sq.question, { title: chunk.sourceTitle, url: chunk.url }, chunk.text),
        {
          attempts: 2,
          validate(v) {
            const list = Array.isArray(v?.claims) ? v.claims : [];
            return list
              .map((c) => ({
                claim: String(c?.claim || '').trim(),
                quote: String(c?.quote || '').trim(),
              }))
              .filter((c) => c.claim && c.quote)
              .slice(0, 4);
          },
        },
      );
    } catch (err) {
      logger.debug(`  extract failed on ${chunk.url}: ${err.message}`);
      continue;
    }

    for (const c of parsed) {
      stats.claimsProposed++;
      const check = verifyQuote(c.quote, chunk.text);
      if (!check.grounded) {
        stats.claimsRejected++;
        logger.debug(`  ✗ ungrounded quote (${check.reason}): "${c.quote.slice(0, 70)}…"`);
        continue;
      }
      stats.claimsGrounded++;
      claims.push({
        claim: c.claim,
        quote: c.quote,
        url: chunk.url,
        sourceTitle: chunk.sourceTitle,
        groundedBy: check.method,
        relevance: chunk.score ?? null,
      });
    }
  }
  return claims;
}

/** Drop near-identical claims from the same URL. */
function dedupeClaims(claims) {
  const seen = new Set();
  const out = [];
  for (const c of claims) {
    const key = c.url + '|' + c.claim.toLowerCase().replace(/\W+/g, ' ').trim().slice(0, 120);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(c);
  }
  return out;
}

async function assessGap({ sq, ollama, logger }) {
  try {
    return await ollama.chatJSON(gapPrompt(sq.question, sq.claims), {
      attempts: 2,
      validate(v) {
        return {
          sufficient: Boolean(v?.sufficient),
          missing: String(v?.missing || '').trim(),
          queries: asStringArray(v?.queries, { max: 2 }),
        };
      },
    });
  } catch (err) {
    logger.debug(`gap check failed: ${err.message}`);
    // On failure, assume sufficient — better to under-search than to loop.
    return { sufficient: true, missing: '', queries: [] };
  }
}

async function synthesizeSection({ sq, ollama, logger }) {
  try {
    const res = await ollama.chatJSON(synthQuestionPrompt(sq.question, sq.claims), {
      attempts: 2,
      validate(v) {
        const answer = String(v?.answer || '').trim();
        if (!answer) throw new Error('empty answer');
        const conf = String(v?.confidence || 'low').toLowerCase();
        return {
          answer,
          confidence: ['high', 'medium', 'low'].includes(conf) ? conf : 'low',
        };
      },
    });
    return { question: sq.question, ...res, claims: sq.claims };
  } catch (err) {
    logger.debug(`section synth failed: ${err.message}`);
    // Fall back to listing the evidence rather than losing it.
    return {
      question: sq.question,
      answer:
        'Synthesis failed for this section; the grounded evidence is listed below unsummarised.',
      confidence: 'low',
      claims: sq.claims,
    };
  }
}

async function synthesizeOverview({ query, sections, ollama, logger }) {
  const usable = sections.filter((s) => s.claims.length);
  if (usable.length === 0) {
    return {
      summary: 'No grounded evidence was gathered, so no summary can be made.',
      open_questions: [],
    };
  }
  try {
    return await ollama.chatJSON(synthOverviewPrompt(query, usable), {
      attempts: 2,
      validate(v) {
        const summary = String(v?.summary || '').trim();
        if (!summary) throw new Error('empty summary');
        return { summary, open_questions: asStringArray(v?.open_questions, { max: 8 }) };
      },
    });
  } catch (err) {
    logger.debug(`overview synth failed: ${err.message}`);
    return {
      summary: 'Overview synthesis failed. Per-question findings below are unaffected.',
      open_questions: [],
    };
  }
}
