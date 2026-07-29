/**
 * Quote grounding.
 *
 * The pipeline's core promise is that every claim carries a quote that really
 * appears in the source. A model asked for verbatim text will still normalise
 * whitespace, swap curly quotes for straight ones, or trim a trailing clause —
 * so exact string matching rejects too much, while trusting the model rejects
 * nothing. This module sits in between: normalise aggressively, then require a
 * real substring match, and fall back to a token-overlap check only for quotes
 * long enough that high overlap cannot be coincidence.
 */

const MIN_QUOTE_CHARS = 25;
const FUZZY_MIN_TOKENS = 12;
const FUZZY_THRESHOLD = 0.85;

// Written as escapes on purpose: these characters are invisible or
// indistinguishable in an editor, and a stray literal is unreviewable.
const SMART_SINGLE = /[\u2018\u2019\u201a\u201b]/g;
const SMART_DOUBLE = /[\u201c\u201d\u201e\u201f]/g;
const DASHES = /[\u2010-\u2015]/g;
const SPACES = /[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000\ufeff]/g;
const ELLIPSIS = /\u2026/g;

/** Aggressive normalisation: case, whitespace, punctuation variants. */
export function normalize(s) {
  return String(s)
    .toLowerCase()
    .replace(SMART_SINGLE, "'")
    .replace(SMART_DOUBLE, '"')
    .replace(DASHES, '-')
    .replace(SPACES, ' ')
    .replace(ELLIPSIS, '...')
    .replace(/\s+/g, ' ')
    .trim();
}

const tokens = (s) => normalize(s).split(/[^a-z0-9]+/).filter(Boolean);

/**
 * Is this text capable of being evidence at all?
 *
 * Small models like to quote navigation and section headings — "What Is an
 * SRE? What Does an SRE Do?" is genuinely present in the page, so grounding
 * passes, but it asserts nothing. Evidence has to state something.
 */
export function looksLikeEvidence(quote) {
  const text = quote.trim();

  // All questions, no assertion.
  const sentences = text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
  const declarative = sentences.filter((s) => !s.endsWith('?'));
  if (declarative.length === 0) {
    return { ok: false, reason: 'quote is only questions (likely a heading)' };
  }

  // Heading-ish: short Title Case fragment with no sentence punctuation.
  const words = text.split(/\s+/);
  const hasSentencePunctuation = /[.;:,]/.test(text);
  const titleCaseWords = words.filter((w) => /^[A-Z][a-z]/.test(w)).length;
  if (!hasSentencePunctuation && words.length < 14 && titleCaseWords / words.length > 0.5) {
    return { ok: false, reason: 'quote looks like a title, not a statement' };
  }

  if (declarative.join(' ').split(/\s+/).filter(Boolean).length < 6) {
    return { ok: false, reason: 'quote has too little declarative content' };
  }

  return { ok: true };
}

/**
 * @returns {{grounded: boolean, method: string, reason?: string}}
 */
export function verifyQuote(quote, sourceText) {
  if (typeof quote !== 'string' || !quote.trim()) {
    return { grounded: false, method: 'none', reason: 'empty quote' };
  }
  if (quote.trim().length < MIN_QUOTE_CHARS) {
    return { grounded: false, method: 'none', reason: 'quote too short to verify' };
  }

  const shape = looksLikeEvidence(quote);
  if (!shape.ok) {
    return { grounded: false, method: 'none', reason: shape.reason };
  }

  const nQuote = normalize(quote);
  const nSource = normalize(sourceText);

  if (nSource.includes(nQuote)) {
    return { grounded: true, method: 'exact' };
  }

  // Models often stitch two passages with an ellipsis. Accept if every
  // segment is individually present and each is substantial.
  const segments = nQuote.split(/\s*\.\.\.\s*/).filter((s) => s.length >= MIN_QUOTE_CHARS);
  if (segments.length > 1 && segments.every((seg) => nSource.includes(seg))) {
    return { grounded: true, method: 'segmented' };
  }

  // Fuzzy: only for long quotes, and only on contiguous token overlap.
  const qTokens = tokens(quote);
  if (qTokens.length >= FUZZY_MIN_TOKENS) {
    const ratio = bestWindowOverlap(qTokens, tokens(sourceText));
    if (ratio >= FUZZY_THRESHOLD) {
      return { grounded: true, method: `fuzzy:${ratio.toFixed(2)}` };
    }
    return { grounded: false, method: 'none', reason: `best overlap ${ratio.toFixed(2)}` };
  }

  return { grounded: false, method: 'none', reason: 'not found in source' };
}

/**
 * Highest fraction of quote tokens found in any same-length window of the
 * source. Windowing (rather than a global set intersection) is what stops a
 * long document from matching any quote by sheer vocabulary coverage.
 */
export function bestWindowOverlap(qTokens, sTokens) {
  if (qTokens.length === 0 || sTokens.length === 0) return 0;
  const width = qTokens.length;
  if (sTokens.length < width) {
    return countOverlap(qTokens, sTokens) / width;
  }

  let best = 0;
  // Step by a fraction of the window so long documents stay cheap while
  // still sampling every region.
  const step = Math.max(1, Math.floor(width / 4));
  for (let i = 0; i + width <= sTokens.length; i += step) {
    const overlap = countOverlap(qTokens, sTokens.slice(i, i + width));
    if (overlap / width > best) best = overlap / width;
    if (best === 1) break;
  }
  return best;
}

/** Multiset intersection size — repeated words must be present repeatedly. */
function countOverlap(a, b) {
  const counts = new Map();
  for (const t of b) counts.set(t, (counts.get(t) || 0) + 1);
  let hits = 0;
  for (const t of a) {
    const n = counts.get(t);
    if (n > 0) {
      hits++;
      counts.set(t, n - 1);
    }
  }
  return hits;
}
