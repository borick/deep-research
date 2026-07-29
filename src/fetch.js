/**
 * Page fetching + readability-style text extraction + chunking. Zero deps.
 *
 * The extractor is a heuristic port of what Readability does: strip the
 * non-content elements outright, score block candidates by text density and
 * tag/class signals, then take the winner. It is not as good as Readability
 * proper, but it has no dependency and it degrades to whole-body text.
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

/* ------------------------------------------------------------------ robots */

class RobotsCache {
  #cache = new Map();

  constructor(cfg, logger) {
    this.cfg = cfg;
    this.log = logger;
  }

  async allowed(url) {
    if (!this.cfg.respectRobots) return true;
    const u = new URL(url);
    const origin = u.origin;

    if (!this.#cache.has(origin)) {
      this.#cache.set(origin, this.#load(origin));
    }
    const rules = await this.#cache.get(origin);
    return isPathAllowed(rules, u.pathname + u.search);
  }

  async #load(origin) {
    try {
      const res = await fetch(origin + '/robots.txt', {
        headers: { 'user-agent': this.cfg.userAgent },
        signal: AbortSignal.timeout(8000),
      });
      // No robots.txt (or an error page) means no restrictions.
      if (!res.ok) return [];
      return parseRobots(await res.text());
    } catch {
      return [];
    }
  }
}

/** Collect Disallow/Allow rules that apply to `*` (we never claim a named UA). */
export function parseRobots(text) {
  const rules = [];
  let applies = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const [rawKey, ...rest] = line.split(':');
    const key = rawKey.trim().toLowerCase();
    const value = rest.join(':').trim();

    if (key === 'user-agent') {
      applies = value === '*';
    } else if (applies && (key === 'disallow' || key === 'allow')) {
      if (key === 'disallow' && value === '') continue; // "allow everything"
      rules.push({ type: key, path: value });
    }
  }
  return rules;
}

/** Longest-match wins; Allow beats Disallow at equal length (robots.txt spec). */
export function isPathAllowed(rules, pathname) {
  let best = null;
  for (const rule of rules) {
    if (!rule.path) continue;
    const pattern = rule.path;
    if (!matchesRobotsPattern(pattern, pathname)) continue;
    const weight = pattern.replace(/\*/g, '').length;
    if (!best || weight > best.weight || (weight === best.weight && rule.type === 'allow')) {
      best = { weight, type: rule.type };
    }
  }
  return !best || best.type === 'allow';
}

function matchesRobotsPattern(pattern, pathname) {
  const anchored = pattern.endsWith('$');
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const rx = new RegExp(
    '^' + body.split('*').map(escapeRegExp).join('.*') + (anchored ? '$' : ''),
  );
  return rx.test(pathname);
}

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/* ------------------------------------------------------------------ fetching */

export function createFetcher(cfg, logger) {
  const robots = new RobotsCache(cfg, logger);
  const cacheDir = cfg.cacheDir;

  return async function fetchPage(url) {
    const cacheKey = createHash('sha1').update(url).digest('hex');
    const cacheFile = cacheDir ? path.join(cacheDir, cacheKey + '.json') : null;

    if (cacheFile) {
      try {
        const cached = JSON.parse(await readFile(cacheFile, 'utf8'));
        logger.debug(`cache hit ${url}`);
        return cached;
      } catch {
        /* cache miss */
      }
    }

    if (!(await robots.allowed(url))) {
      logger.debug(`robots.txt disallows ${url}`);
      return { url, ok: false, reason: 'robots-disallowed' };
    }

    let result;
    try {
      const res = await fetch(url, {
        headers: {
          'user-agent': cfg.userAgent,
          accept: 'text/html,application/xhtml+xml',
          'accept-language': 'en-US,en;q=0.9',
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(cfg.fetchTimeoutMs),
      });

      if (!res.ok) {
        result = { url, ok: false, reason: `http-${res.status}` };
      } else {
        const type = res.headers.get('content-type') || '';
        if (!/text\/html|text\/plain|application\/xhtml/i.test(type)) {
          result = { url, ok: false, reason: `content-type:${type.split(';')[0]}` };
        } else {
          const html = await readCapped(res, cfg.maxBytesPerPage);
          const { title, text } = extractReadable(html);
          result =
            text.length < cfg.minChunkChars
              ? { url, ok: false, reason: 'too-little-text' }
              : {
                  url: res.url || url,
                  ok: true,
                  title: title || new URL(url).hostname,
                  text,
                  chars: text.length,
                };
        }
      }
    } catch (err) {
      const reason = err.name === 'TimeoutError' || err.name === 'AbortError' ? 'timeout' : err.message;
      result = { url, ok: false, reason: String(reason).slice(0, 120) };
    }

    if (cacheFile) {
      await mkdir(cacheDir, { recursive: true }).catch(() => {});
      await writeFile(cacheFile, JSON.stringify(result), 'utf8').catch(() => {});
    }
    return result;
  };
}

/** Read a response body but stop early if it exceeds `maxBytes`. */
async function readCapped(res, maxBytes) {
  if (!res.body) return await res.text();
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (total < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.length;
  }
  reader.cancel().catch(() => {});
  return new TextDecoder('utf-8', { fatal: false }).decode(concat(chunks, total));
}

function concat(chunks, total) {
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    const take = Math.min(c.length, total - off);
    out.set(c.subarray(0, take), off);
    off += take;
    if (off >= total) break;
  }
  return out;
}

/* ------------------------------------------------------------------ extraction */

const STRIP_TAGS = [
  'script', 'style', 'noscript', 'svg', 'canvas', 'iframe', 'form',
  'nav', 'header', 'footer', 'aside', 'template', 'button', 'select',
];

const BOILERPLATE_RE =
  /(^|[\s"'_-])(nav|menu|sidebar|footer|header|comment|share|social|promo|advert|ad-|cookie|banner|subscribe|newsletter|related|breadcrumb|pagination|modal|popup|skip-link)([\s"'_-]|$)/i;

const CONTENT_RE = /(^|[\s"'_-])(article|content|post|entry|main|story|body-text|markdown|prose)([\s"'_-]|$)/i;

/**
 * Returns { title, text }. Exported for tests.
 */
export function extractReadable(html) {
  const title = decodeEntities(
    (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').replace(/<[^>]*>/g, ''),
  )
    .replace(/\s+/g, ' ')
    .trim();

  let doc = html;
  // Comments first — they can contain unbalanced tags.
  doc = doc.replace(/<!--[\s\S]*?-->/g, ' ');
  for (const tag of STRIP_TAGS) {
    doc = doc.replace(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, 'gi'), ' ');
    doc = doc.replace(new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi'), ' ');
  }

  const candidates = collectCandidates(doc);
  let best = null;
  for (const c of candidates) {
    const score = scoreCandidate(c);
    if (!best || score > best.score) best = { ...c, score };
  }

  // Only trust the winner if it holds a real share of the page's text.
  const fullText = htmlToText(doc);
  const chosen = best && best.text.length > Math.max(400, fullText.length * 0.15) ? best.text : fullText;

  return { title, text: tidy(chosen) };
}

/** Pull out <article>/<main>/<div>/<section> blocks as scoring candidates. */
function collectCandidates(doc) {
  const out = [];
  const re = /<(article|main|section|div)\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(doc))) {
    const [, tag, attrs] = m;
    const inner = sliceElement(doc, m.index, tag);
    if (inner == null) continue;
    const text = htmlToText(inner);
    if (text.length < 200) continue;
    out.push({ tag, attrs, html: inner, text });
    if (out.length > 400) break; // pathological pages
  }
  return out;
}

/** Find the matching close tag for the element starting at `start`. */
function sliceElement(doc, start, tag) {
  const openRe = new RegExp(`<${tag}\\b[^>]*>`, 'gi');
  const closeRe = new RegExp(`<\\/${tag}\\s*>`, 'gi');
  let depth = 0;
  let i = start;
  const limit = doc.length;

  while (i < limit) {
    openRe.lastIndex = i;
    closeRe.lastIndex = i;
    const nextOpen = openRe.exec(doc);
    const nextClose = closeRe.exec(doc);
    if (!nextClose) return null;

    if (nextOpen && nextOpen.index < nextClose.index) {
      depth++;
      i = nextOpen.index + nextOpen[0].length;
    } else {
      depth--;
      i = nextClose.index + nextClose[0].length;
      if (depth === 0) return doc.slice(start, i);
    }
  }
  return null;
}

function scoreCandidate({ tag, attrs, html, text }) {
  let score = text.length;

  if (tag === 'article' || tag === 'main') score *= 2.0;
  if (CONTENT_RE.test(attrs)) score *= 1.6;
  if (BOILERPLATE_RE.test(attrs)) score *= 0.15;

  // Paragraph density: real prose lives in <p>.
  const paragraphs = (html.match(/<p\b/gi) || []).length;
  score *= 1 + Math.min(paragraphs, 30) / 30;

  // Link density: a block that is mostly anchor text is navigation.
  const linkText = (html.match(/<a\b[^>]*>([\s\S]*?)<\/a>/gi) || [])
    .map((a) => htmlToText(a).length)
    .reduce((a, b) => a + b, 0);
  const linkDensity = text.length ? linkText / text.length : 1;
  if (linkDensity > 0.5) score *= 0.2;
  else if (linkDensity > 0.3) score *= 0.6;

  return score;
}

function htmlToText(html) {
  return decodeEntities(
    html
      // Preserve block boundaries so sentences don't fuse together.
      .replace(/<\/(p|div|section|article|h[1-6]|li|tr|blockquote|pre)\s*>/gi, '\n\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li\b[^>]*>/gi, '\n- ')
      .replace(/<[^>]+>/g, ' '),
  );
}

function tidy(text) {
  return text
    .replace(/\r/g, '')
    .replace(/[ \t ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .split('\n')
    .filter((line, i, arr) => {
      const t = line.trim();
      if (!t) return arr[i - 1]?.trim(); // collapse runs of blanks
      // Drop nav-ish one-word lines and cookie chatter.
      if (t.length < 3) return false;
      return true;
    })
    .join('\n')
    .trim();
}

function decodeEntities(s) {
  return s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&#x27;/gi, "'")
    .replace(/&mdash;/g, '—')
    .replace(/&ndash;/g, '–')
    .replace(/&hellip;/g, '…')
    .replace(/&rsquo;/g, '’')
    .replace(/&lsquo;/g, '‘')
    .replace(/&ldquo;/g, '“')
    .replace(/&rdquo;/g, '”')
    .replace(/&#(\d+);/g, (_, d) => safeCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeCodePoint(parseInt(h, 16)));
}

function safeCodePoint(n) {
  try {
    return String.fromCodePoint(n);
  } catch {
    return '';
  }
}

/* ------------------------------------------------------------------ chunking */

/**
 * Split text into overlapping chunks on paragraph boundaries where possible.
 * Overlap keeps a claim from being cut in half across the seam.
 */
export function chunkText(text, { chunkChars, chunkOverlap, minChunkChars }) {
  const paragraphs = text.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const chunks = [];
  let buf = '';

  const flush = () => {
    const trimmed = buf.trim();
    if (trimmed.length >= minChunkChars) chunks.push(trimmed);
    buf = '';
  };

  for (const para of paragraphs) {
    // A single oversized paragraph gets hard-split on sentence boundaries.
    if (para.length > chunkChars) {
      flush();
      for (const piece of hardSplit(para, chunkChars)) chunks.push(piece);
      continue;
    }
    if (buf.length + para.length + 2 > chunkChars) {
      const tail = buf.slice(-chunkOverlap);
      flush();
      buf = tail ? tail + '\n\n' : '';
    }
    buf += (buf ? '\n\n' : '') + para;
  }
  flush();

  return chunks.filter((c) => c.length >= minChunkChars);
}

function hardSplit(text, size) {
  const sentences = text.split(/(?<=[.!?])\s+/);
  const out = [];
  let buf = '';
  for (const s of sentences) {
    if (buf.length + s.length > size && buf) {
      out.push(buf.trim());
      buf = '';
    }
    // A single sentence longer than the chunk size: slice it.
    if (s.length > size) {
      for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
      continue;
    }
    buf += (buf ? ' ' : '') + s;
  }
  if (buf.trim()) out.push(buf.trim());
  return out;
}
