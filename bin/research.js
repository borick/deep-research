#!/usr/bin/env node
/**
 * deep-research CLI — local-only research. No API keys, no external AI.
 *
 *   node bin/research.js "your question"
 *   node bin/research.js --doctor
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

import { resolveConfig } from '../src/config.js';
import { createLogger } from '../src/log.js';
import { Ollama } from '../src/ollama.js';
import { runResearch } from '../src/pipeline.js';
import { renderMarkdown, slugify } from '../src/report.js';

const USAGE = `
deep-research — local-only deep research (no external AI)

USAGE
  node bin/research.js "<question>" [options]
  node bin/research.js --doctor

OPTIONS
  --model <name>        generation model            (default: llama3.1:8b)
  --embed-model <name>  embedding model             (default: nomic-embed-text)
  --search <backend>    auto | searxng | duckduckgo (default: auto)
  --sub-questions <n>   how many to decompose into  (default: 6)
  --max-sources <n>     page budget for the run     (default: 24)
  --rounds <n>          gap-filling rounds          (default: 2)
  --concurrency <n>     parallel fetches            (default: 6)
  --offline <dir>       research a local folder instead of the web
  --out <dir>           report output dir           (default: ./reports)
  --no-cache            ignore and skip the page cache
  --no-robots           do not honour robots.txt (use only on your own sites)
  --json                also write the raw result as JSON
  -v, --verbose         per-source progress
  -h, --help            this text

EXAMPLES
  node bin/research.js "what changed in EU AI Act enforcement in 2026"
  node bin/research.js "how does my hub app do search" --offline "C:/Users/boris/Documents/Command Center"
`.trim();

/* ------------------------------------------------------------------ args */

export function parseArgs(argv) {
  const opts = { _: [] };
  const takesValue = new Set([
    '--model', '--embed-model', '--search', '--sub-questions', '--max-sources',
    '--rounds', '--concurrency', '--offline', '--out', '--ollama-host',
  ]);

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (takesValue.has(a)) {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${a} requires a value`);
      opts[a.replace(/^--/, '')] = value;
    } else if (a === '-v' || a === '--verbose') opts.verbose = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else if (a === '--doctor') opts.doctor = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--no-cache') opts.noCache = true;
    else if (a === '--no-robots') opts.noRobots = true;
    else if (a.startsWith('-')) throw new Error(`unknown option: ${a}`);
    else opts._.push(a);
  }
  return opts;
}

function buildConfig(opts) {
  const num = (v, name) => {
    if (v === undefined) return undefined;
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} must be a positive number`);
    return Math.floor(n);
  };

  const outDir = path.resolve(opts.out || process.cwd() + '/reports');

  return resolveConfig({
    model: opts.model,
    embedModel: opts['embed-model'],
    ollamaHost: opts['ollama-host'],
    searchBackend: opts.search,
    subQuestions: num(opts['sub-questions'], 'sub-questions'),
    maxSources: num(opts['max-sources'], 'max-sources'),
    maxRounds: num(opts.rounds, 'rounds'),
    concurrency: num(opts.concurrency, 'concurrency'),
    offline: Boolean(opts.offline),
    corpusDir: opts.offline || null,
    respectRobots: opts.noRobots ? false : undefined,
    verbose: opts.verbose,
    outDir,
    cacheDir: opts.noCache ? null : path.join(outDir, '.cache'),
  });
}

/* ---------------------------------------------------------------- doctor */

async function doctor(cfg, logger) {
  let failures = 0;
  const check = async (label, fn) => {
    try {
      const detail = await fn();
      logger.ok(`${label}${detail ? ' — ' + detail : ''}`);
    } catch (err) {
      logger.error(`${label} — ${err.message}`);
      failures++;
    }
  };

  const ollama = new Ollama({ ...cfg, logger });
  let models = [];

  await check('ollama reachable', async () => {
    models = await ollama.listModels();
    return `${models.length} model(s) at ${cfg.ollamaHost}`;
  });

  await check(`generation model "${cfg.model}"`, async () => {
    if (!models.some((m) => m === cfg.model || m.startsWith(cfg.model + ':')))
      throw new Error(`not installed — run: ollama pull ${cfg.model}`);
    const reply = await ollama.chat(
      [{ role: 'user', content: 'Reply with the single word: ok' }],
      { numPredict: 10 },
    );
    return `responds (${reply.slice(0, 20).replace(/\s+/g, ' ')})`;
  });

  await check(`embedding model "${cfg.embedModel}"`, async () => {
    const [vec] = await ollama.embed(['hello']);
    if (!Array.isArray(vec) || !vec.length) throw new Error('no vector returned');
    return `${vec.length} dimensions`;
  });

  await check('search backend', async () => {
    const { createSearcher } = await import('../src/search.js');
    const searcher = await createSearcher(cfg, logger);
    const results = await searcher.search('site reliability engineering', { limit: 5 });
    if (!results.length) throw new Error(`${searcher.name} returned no results`);
    return `${searcher.name}, ${results.length} result(s)`;
  });

  // A content-heavy real page, not example.com: it exercises the readability
  // extractor properly, and example.com does not resolve on every network.
  await check('page fetch + extract', async () => {
    const { createFetcher } = await import('../src/fetch.js');
    const url = 'https://en.wikipedia.org/wiki/Site_reliability_engineering';
    const page = await createFetcher({ ...cfg, cacheDir: null }, logger)(url);
    if (!page.ok) throw new Error(page.reason);
    if (page.chars < 500) throw new Error(`extracted only ${page.chars} chars`);
    return `${page.chars.toLocaleString()} chars from wikipedia.org`;
  });

  return failures;
}

/* ------------------------------------------------------------------ main */

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(err.message + '\n\n' + USAGE);
    process.exit(2);
  }

  if (opts.help) {
    console.log(USAGE);
    return;
  }

  const cfg = buildConfig(opts);
  const logger = createLogger({ verbose: cfg.verbose || opts.doctor });

  if (opts.doctor) {
    const failures = await doctor(cfg, logger);
    if (failures) {
      logger.error(`${failures} check(s) failed`);
      process.exit(1);
    }
    logger.ok('all checks passed');
    return;
  }

  const query = opts._.join(' ').trim();
  if (!query) {
    console.error('No question given.\n\n' + USAGE);
    process.exit(2);
  }

  const ollama = new Ollama({ ...cfg, logger });

  // Fail fast with an actionable message rather than deep inside the pipeline.
  try {
    const models = await ollama.listModels();
    const missing = [cfg.model, cfg.embedModel].filter(
      (want) => !models.some((m) => m === want || m.startsWith(want + ':')),
    );
    if (missing.length) {
      logger.error(`model(s) not installed: ${missing.join(', ')}`);
      logger.info(`fix: ${missing.map((m) => `ollama pull ${m}`).join(' && ')}`);
      process.exit(1);
    }
  } catch (err) {
    logger.error(`cannot reach ollama at ${cfg.ollamaHost}: ${err.message}`);
    logger.info('fix: start ollama, or pass --ollama-host');
    process.exit(1);
  }

  const result = await runResearch({ query, cfg, ollama, logger });

  await mkdir(cfg.outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const base = path.join(cfg.outDir, `${stamp}_${slugify(query)}`);

  const mdPath = base + '.md';
  await writeFile(mdPath, renderMarkdown(result), 'utf8');
  if (opts.json) await writeFile(base + '.json', JSON.stringify(result, null, 2), 'utf8');

  const s = result.stats;
  logger.stage('done', `${s.claimsGrounded} grounded claims from ${s.fetched} sources`);
  if (s.claimsRejected) {
    logger.warn(
      `${s.claimsRejected}/${s.claimsProposed} proposed claims rejected as ungrounded`,
    );
  }
  // The report path is the only thing on stdout, so it can be piped.
  console.log(mdPath);
}

// Only run when invoked as a program — tests import parseArgs from this file.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('\nfatal: ' + (err?.stack || err));
    process.exit(1);
  });
}
