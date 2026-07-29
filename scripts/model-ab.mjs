/**
 * Phase-0 experiment: compare candidate generation models on the two jobs that
 * actually matter here — emitting valid JSON, and quoting verbatim.
 *
 *   node scripts/model-ab.mjs [model ...]
 */
import { Ollama } from '../src/ollama.js';
import { silentLogger } from '../src/log.js';
import { extractPrompt } from '../src/prompts.js';
import { verifyQuote } from '../src/verify.js';

const CHUNK = `Site reliability engineers generally follow the fifty-fifty rule: they dedicate
half their time to solving customer problems such as managing escalations and responding to
incidents, and the other half to automating IT operations. The discipline began at Google in
2003 when Ben Treynor Sloss formed the first SRE team. Google recommends an error budget of
0.1 percent for most consumer services.`;

const QUESTIONS = [
  'What is the fifty-fifty rule?',
  'When and where did SRE originate?',
  'What error budget does Google recommend?',
  'What is the capital of France?', // control: must return zero claims
];

const models = process.argv.slice(2).length ? process.argv.slice(2) : ['llama3.1:8b', 'qwen3:14b'];

for (const model of models) {
  const o = new Ollama({
    ollamaHost: 'http://127.0.0.1:11434', model, embedModel: 'nomic-embed-text',
    temperature: 0.2, numCtx: 8192, logger: silentLogger,
  });

  let jsonOk = 0, claims = 0, grounded = 0, falsePositives = 0;
  const t0 = Date.now();

  for (const q of QUESTIONS) {
    try {
      const parsed = await o.chatJSON(extractPrompt(q, { title: 'Test', url: 'test' }, CHUNK), {
        attempts: 2,
        validate: (v) => (Array.isArray(v?.claims) ? v.claims : []),
      });
      jsonOk++;
      for (const c of parsed) {
        claims++;
        if (verifyQuote(String(c?.quote || ''), CHUNK).grounded) grounded++;
      }
      // The control question has no answer in the chunk; any claim is a miss.
      if (q.includes('capital of France')) falsePositives += parsed.length;
    } catch {
      /* counted as a JSON failure */
    }
  }

  const secs = ((Date.now() - t0) / 1000).toFixed(1);
  console.log(
    `${model.padEnd(14)} json ${jsonOk}/${QUESTIONS.length}  claims ${claims}  ` +
      `grounded ${grounded}/${claims}  false-positives ${falsePositives}  ${secs}s`,
  );
}
