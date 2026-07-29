/**
 * Tolerant JSON extraction for small-model output.
 *
 * 8B models wrap JSON in prose, fence it as markdown, add trailing commas, or
 * emit a bare array where an object was asked for. Each of those is recoverable
 * without a retry, and every retry we avoid is ~3 seconds of GPU time saved.
 */

export function extractJSON(raw) {
  if (typeof raw !== 'string') throw new Error('expected string');
  let text = raw.trim();
  if (!text) throw new Error('empty response');

  // Strip ```json fences.
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) text = fence[1].trim();

  // Fast path.
  try {
    return JSON.parse(text);
  } catch {
    /* fall through */
  }

  // Slice out the outermost balanced {...} or [...] and try again, repairing
  // the two malformations that account for nearly all real failures.
  const sliced = sliceBalanced(text);
  if (sliced) {
    for (const candidate of [sliced, repair(sliced)]) {
      try {
        return JSON.parse(candidate);
      } catch {
        /* keep trying */
      }
    }
  }

  throw new Error(`no parseable JSON in: ${raw.slice(0, 160).replace(/\s+/g, ' ')}`);
}

/** Find the first balanced object/array, ignoring braces inside strings. */
function sliceBalanced(text) {
  const startObj = text.indexOf('{');
  const startArr = text.indexOf('[');
  let start;
  if (startObj === -1 && startArr === -1) return null;
  if (startObj === -1) start = startArr;
  else if (startArr === -1) start = startObj;
  else start = Math.min(startObj, startArr);

  const open = text[start];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === open) depth++;
    else if (ch === close) {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  // Unterminated — take what we have and let repair() close it.
  return text.slice(start);
}

function repair(text) {
  let out = text;
  // Trailing commas before a closer.
  out = out.replace(/,(\s*[}\]])/g, '$1');
  // Close any structures the model left open.
  let depth = 0;
  let inString = false;
  let escaped = false;
  const stack = [];
  for (const ch of out) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  if (inString) out += '"';
  while (stack.length) out += stack.pop();
  return out;
}

/** Coerce a value to an array of trimmed non-empty strings. */
export function asStringArray(value, { max = Infinity } = {}) {
  if (value == null) return [];
  const arr = Array.isArray(value) ? value : [value];
  const out = [];
  for (const v of arr) {
    const s = typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim();
    if (s) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}
