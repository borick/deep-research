/** Embedding-based relevance ranking + a small concurrency pool. */

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/**
 * Rank chunks against a question.
 * Embeds in batches so a 500-chunk corpus doesn't become 500 HTTP round-trips.
 */
export async function rankChunks(ollama, question, chunks, { topK, batchSize = 32 }) {
  if (chunks.length === 0) return [];

  const [qVec] = await ollama.embed([question]);

  const vectors = [];
  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize).map((c) => c.text);
    vectors.push(...(await ollama.embed(batch)));
  }

  return chunks
    .map((chunk, i) => ({ ...chunk, score: cosine(qVec, vectors[i] || []) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);
}

/**
 * Run `worker` over `items` with at most `limit` in flight.
 * Rejections resolve to null rather than killing the batch — one dead page
 * must not end the run.
 */
export async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;

  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      try {
        results[i] = await worker(items[i], i);
      } catch {
        results[i] = null;
      }
    }
  });

  await Promise.all(runners);
  return results;
}

/**
 * Spread selection across domains so one chatty site can't own the evidence.
 * Round-robins by hostname, preserving score order within each host.
 */
export function diversifyByDomain(items, max) {
  const byHost = new Map();
  for (const item of items) {
    let host;
    try {
      host = new URL(item.url).hostname.replace(/^www\./, '');
    } catch {
      host = item.url;
    }
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(item);
  }

  const out = [];
  const queues = [...byHost.values()];
  let added = true;
  while (out.length < max && added) {
    added = false;
    for (const q of queues) {
      if (!q.length) continue;
      out.push(q.shift());
      added = true;
      if (out.length >= max) break;
    }
  }
  return out;
}
