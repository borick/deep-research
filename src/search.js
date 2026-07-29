/**
 * Pluggable search backends.
 *
 * searxng    — self-hosted meta-search (best: no key, no rate limit, real coverage)
 * duckduckgo — HTML endpoint scrape (no infra needed, thinner results)
 * auto       — probe searxng, fall back to duckduckgo
 *
 * Every backend returns the same shape: { title, url, snippet, engine }.
 */

import { DOMAIN_DENYLIST } from './config.js';

const SEARCH_TIMEOUT_MS = 15000;

export async function createSearcher(cfg, logger) {
  let backend = cfg.searchBackend;

  if (backend === 'auto') {
    backend = (await probeSearxng(cfg.searxngHost)) ? 'searxng' : 'duckduckgo';
    logger.debug(`search backend auto-selected: ${backend}`);
    if (backend === 'duckduckgo') {
      logger.warn(
        'SearXNG not reachable — using DuckDuckGo fallback (thinner results). ' +
          'See README "Search backends" to start SearXNG.',
      );
    }
  }

  const impl = { searxng: searchSearxng, duckduckgo: searchDuckDuckGo }[backend];
  if (!impl) throw new Error(`unknown search backend: ${backend}`);

  // Self-hosted SearXNG has no rate limit worth respecting; DuckDuckGo's HTML
  // endpoint starts returning empty 202s after ~3 rapid queries, so it gets
  // serialised with a gap between calls.
  const profile =
    backend === 'duckduckgo'
      ? { concurrency: 1, minIntervalMs: 1500, retries: 2, retryDelayMs: 4000 }
      : { concurrency: 3, minIntervalMs: 0, retries: 1, retryDelayMs: 500 };

  const throttle = createThrottle(profile.minIntervalMs);

  return {
    name: backend,
    concurrency: profile.concurrency,

    async search(query, { limit }) {
      for (let attempt = 0; attempt <= profile.retries; attempt++) {
        try {
          await throttle();
          const raw = await impl(query, { cfg, limit });
          return dedupeAndFilter(raw, limit);
        } catch (err) {
          const last = attempt === profile.retries;
          if (last) {
            logger.warn(`search failed for "${query.slice(0, 50)}": ${err.message}`);
            return [];
          }
          const wait = profile.retryDelayMs * (attempt + 1);
          logger.debug(`  retrying "${query.slice(0, 40)}" in ${wait}ms (${err.message.slice(0, 60)})`);
          await sleep(wait);
        }
      }
      return [];
    },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Serialises callers and guarantees a minimum gap between them. */
function createThrottle(minIntervalMs) {
  let chain = Promise.resolve();
  let lastAt = 0;
  return () => {
    chain = chain.then(async () => {
      if (!minIntervalMs) return;
      const wait = lastAt + minIntervalMs - Date.now();
      if (wait > 0) await sleep(wait);
      lastAt = Date.now();
    });
    return chain;
  };
}

async function probeSearxng(host) {
  try {
    const res = await fetch(`${host.replace(/\/$/, '')}/healthz`, {
      signal: AbortSignal.timeout(2500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function searchSearxng(query, { cfg, limit }) {
  const url = new URL('/search', cfg.searxngHost);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  url.searchParams.set('safesearch', '0');

  const res = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': cfg.userAgent },
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    if (res.status === 403) {
      throw new Error(
        'SearXNG returned 403 — the JSON format is disabled. ' +
          'Add "json" to search.formats in settings.yml (see README).',
      );
    }
    throw new Error(`searxng ${res.status}`);
  }
  const data = await res.json();
  return (data.results || []).slice(0, limit * 2).map((r) => ({
    title: r.title || '',
    url: r.url,
    snippet: r.content || '',
    engine: r.engine || 'searxng',
  }));
}

/**
 * DuckDuckGo's no-JS HTML endpoint. Not an API — it can change shape, so the
 * parse is deliberately loose and failures degrade to "no results" rather than
 * throwing the run away.
 */
async function searchDuckDuckGo(query, { cfg, limit }) {
  const res = await fetch('https://html.duckduckgo.com/html/', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      'user-agent': cfg.userAgent,
      accept: 'text/html',
    },
    body: new URLSearchParams({ q: query, kl: 'us-en' }),
    signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`duckduckgo ${res.status}`);

  const html = await res.text();
  const parsed = parseDuckDuckGoHTML(html, limit * 2);

  // A 202, or a 200 whose body has no result markup at all, is a soft block —
  // not an honest "no matches". Surfacing it beats silently reporting zero
  // results and letting the run conclude the topic has no sources.
  if (parsed.length === 0 && !/result__a|no results/i.test(html)) {
    throw new Error(
      `duckduckgo returned no result markup (HTTP ${res.status}) — likely rate-limited or ` +
        `blocking this user-agent. Retry later, set DR_USER_AGENT, or run SearXNG.`,
    );
  }
  return parsed;
}

/** Exported for tests — parsing is the fragile part, so it is covered directly. */
export function parseDuckDuckGoHTML(html, limit = Infinity) {
  const out = [];
  const linkRe = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(html)) && out.length < limit) {
    const url = normalizeDuckDuckGoURL(decodeHTMLEntities(m[1]));
    if (!url) continue;
    out.push({
      title: stripTags(m[2]),
      url,
      snippet: '',
      engine: 'duckduckgo',
    });
  }

  // Snippets live in sibling blocks; attach positionally when counts line up.
  const snippets = [];
  const snipRe = /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi;
  while ((m = snipRe.exec(html))) snippets.push(stripTags(m[1]));
  if (snippets.length >= out.length) {
    out.forEach((r, i) => (r.snippet = snippets[i] || ''));
  }

  return out;
}

/** DDG wraps results as /l/?uddg=<encoded>. Unwrap to the real target. */
function normalizeDuckDuckGoURL(href) {
  try {
    const u = href.startsWith('//') ? new URL('https:' + href) : new URL(href, 'https://duckduckgo.com');
    const wrapped = u.searchParams.get('uddg');
    const real = wrapped ? new URL(wrapped) : u;
    if (real.hostname.endsWith('duckduckgo.com')) return null;
    if (!/^https?:$/.test(real.protocol)) return null;
    return real.toString();
  } catch {
    return null;
  }
}

function stripTags(html) {
  return decodeHTMLEntities(html.replace(/<[^>]*>/g, '')).replace(/\s+/g, ' ').trim();
}

function decodeHTMLEntities(s) {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)));
}

/** Drop denylisted hosts, non-http, obvious binaries, and same-URL repeats. */
export function dedupeAndFilter(results, limit) {
  const seen = new Set();
  const out = [];
  for (const r of results) {
    if (!r?.url) continue;
    let u;
    try {
      u = new URL(r.url);
    } catch {
      continue;
    }
    if (!/^https?:$/.test(u.protocol)) continue;
    if (DOMAIN_DENYLIST.has(u.hostname)) continue;
    if (/\.(pdf|zip|exe|dmg|mp4|mp3|jpg|jpeg|png|gif|svg)$/i.test(u.pathname)) continue;

    // Ignore fragments and tracking params when deduping.
    u.hash = '';
    for (const p of [...u.searchParams.keys()]) {
      if (/^utm_|^fbclid$|^gclid$/i.test(p)) u.searchParams.delete(p);
    }
    const key = u.toString().replace(/\/$/, '');
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({ ...r, url: u.toString() });
    if (out.length >= limit) break;
  }
  return out;
}
