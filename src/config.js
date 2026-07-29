/**
 * Central config. Everything is overridable by env var or CLI flag,
 * so nothing in the pipeline hardcodes a host, model or limit.
 */

export const DEFAULTS = {
  // --- local AI ---
  ollamaHost: process.env.DR_OLLAMA_HOST || 'http://127.0.0.1:11434',
  model: process.env.DR_MODEL || 'llama3.1:8b',
  embedModel: process.env.DR_EMBED_MODEL || 'nomic-embed-text',
  temperature: 0.2,
  numCtx: Number(process.env.DR_NUM_CTX || 8192),

  // --- search ---
  // 'auto' probes searxng first, falls back to duckduckgo.
  searchBackend: process.env.DR_SEARCH || 'auto',
  searxngHost: process.env.DR_SEARXNG_HOST || 'http://127.0.0.1:8888',

  // --- shape of the run ---
  subQuestions: 6,
  resultsPerQuery: 8,
  maxSources: 24,
  chunksPerQuestion: 6,
  maxRounds: 2,

  // --- fetching ---
  concurrency: 6,
  fetchTimeoutMs: 20000,
  maxBytesPerPage: 3_000_000,
  // A browser UA is required, not cosmetic: DuckDuckGo's HTML endpoint answers
  // a self-identifying agent with HTTP 202 and an empty result page, and many
  // sites serve a challenge instead of content. Politeness is enforced where it
  // actually counts — robots.txt below, plus the concurrency cap above.
  userAgent:
    process.env.DR_USER_AGENT ||
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  respectRobots: true,

  // --- chunking ---
  chunkChars: 1400,
  chunkOverlap: 200,
  minChunkChars: 220,

  // --- offline / corpus mode ---
  offline: false,
  corpusDir: null,

  // --- output ---
  outDir: process.env.DR_OUT || null, // defaults to <cwd>/reports
  cacheDir: process.env.DR_CACHE || null, // defaults to <outDir>/../.cache
  verbose: false,
};

/** Domains that are never worth fetching — paywalls, aggregators, junk. */
export const DOMAIN_DENYLIST = new Set([
  'pinterest.com',
  'www.pinterest.com',
  'facebook.com',
  'www.facebook.com',
  'instagram.com',
  'www.instagram.com',
  'twitter.com',
  'x.com',
  'tiktok.com',
  'www.tiktok.com',
]);

export function resolveConfig(overrides = {}) {
  const cfg = { ...DEFAULTS };
  for (const [k, v] of Object.entries(overrides)) {
    if (v !== undefined && v !== null) cfg[k] = v;
  }
  return cfg;
}
