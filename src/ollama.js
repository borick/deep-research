/**
 * ollama client — chat + embeddings, zero deps.
 *
 * The one thing that matters here: small local models emit *almost* JSON.
 * `chatJSON` layers three defences — native JSON mode, a tolerant extractor,
 * and a repair round-trip — because a single malformed brace should never
 * kill a 20-minute research run.
 */

import { extractJSON } from './json.js';

export class Ollama {
  // Takes the config object directly, so the field names match config.js.
  constructor({ ollamaHost, model, embedModel, temperature, numCtx, logger }) {
    if (!ollamaHost) throw new Error('Ollama: ollamaHost is required');
    this.host = ollamaHost.replace(/\/$/, '');
    this.model = model;
    this.embedModel = embedModel;
    this.temperature = temperature;
    this.numCtx = numCtx;
    this.log = logger;
  }

  async #post(path, body, { timeoutMs = 600000 } = {}) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(this.host + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`ollama ${path} ${res.status}: ${text.slice(0, 300)}`);
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  /** List locally available models. Also doubles as the health check. */
  async listModels() {
    const res = await fetch(this.host + '/api/tags', {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`ollama /api/tags ${res.status}`);
    const data = await res.json();
    return (data.models || []).map((m) => m.name);
  }

  /** Plain text completion. */
  async chat(messages, { model, temperature, format, numPredict } = {}) {
    const body = {
      model: model || this.model,
      messages,
      stream: false,
      options: {
        temperature: temperature ?? this.temperature,
        num_ctx: this.numCtx,
        ...(numPredict ? { num_predict: numPredict } : {}),
      },
    };
    if (format) body.format = format;
    const data = await this.#post('/api/chat', body);
    return (data.message?.content || '').trim();
  }

  /**
   * Completion that must parse as JSON.
   * `validate` returns the coerced value or throws to trigger a retry.
   */
  async chatJSON(messages, { validate, attempts = 3, ...opts } = {}) {
    let lastErr;
    let lastRaw = '';

    for (let i = 0; i < attempts; i++) {
      const msgs =
        i === 0
          ? messages
          : [
              ...messages,
              { role: 'assistant', content: lastRaw.slice(0, 2000) },
              {
                role: 'user',
                content:
                  `That was not valid JSON matching the schema (${lastErr?.message || 'parse error'}). ` +
                  `Reply with ONLY the corrected JSON object. No prose, no markdown fences.`,
              },
            ];

      try {
        // Nudge temperature down on retries — sampling noise is a common cause.
        const raw = await this.chat(msgs, {
          format: 'json',
          temperature: i === 0 ? opts.temperature : 0,
          ...opts,
        });
        lastRaw = raw;
        const parsed = extractJSON(raw);
        return validate ? validate(parsed) : parsed;
      } catch (err) {
        lastErr = err;
        this.log?.debug(`chatJSON attempt ${i + 1}/${attempts} failed: ${err.message}`);
      }
    }
    throw new Error(`chatJSON failed after ${attempts} attempts: ${lastErr?.message}`);
  }

  /**
   * Embed a batch of strings.
   * Newer ollama exposes /api/embed (batched); older only /api/embeddings (one
   * at a time). Probe once, then stick with whatever worked.
   */
  async embed(texts) {
    if (texts.length === 0) return [];

    if (this.#embedMode !== 'legacy') {
      try {
        const data = await this.#post('/api/embed', {
          model: this.embedModel,
          input: texts,
        });
        if (Array.isArray(data.embeddings) && data.embeddings.length === texts.length) {
          this.#embedMode = 'batch';
          return data.embeddings;
        }
        throw new Error('unexpected /api/embed response shape');
      } catch (err) {
        if (this.#embedMode === 'batch') throw err;
        this.log?.debug(`/api/embed unavailable (${err.message}), using /api/embeddings`);
        this.#embedMode = 'legacy';
      }
    }

    const out = [];
    for (const text of texts) {
      const data = await this.#post('/api/embeddings', {
        model: this.embedModel,
        prompt: text,
      });
      out.push(data.embedding);
    }
    return out;
  }

  #embedMode = null;
}
