# deep-research

Local-only deep research. Give it a question, it plans sub-questions, searches the
web, reads the pages, extracts claims, and writes a cited markdown report.

**No external AI. No API keys. Nothing leaves this machine except ordinary web
requests** — the same ones a browser makes. All reasoning runs on the local
ollama instance.

Zero npm dependencies. Node 20+.

```bash
node bin/research.js "how do error budgets work in site reliability engineering"
```

The only thing printed on stdout is the path to the report, so it pipes cleanly.
Progress goes to stderr.

---

## Setup

**1. Check the environment.** This is the first thing to run, and the first thing
to run again when something breaks:

```bash
node bin/research.js --doctor
```

It verifies ollama, both models, the search backend and page extraction, and tells
you the exact fix for whatever fails.

**2. Models.** Defaults are `llama3.1:8b` for generation and `nomic-embed-text`
for embeddings:

```bash
ollama pull llama3.1:8b
```

**3. Search backend.** See below — this is the part that actually decides whether
the tool works well.

---

## Search backends

| Backend | Setup | Reality |
| :--- | :--- | :--- |
| **searxng** | self-hosted, see below | **The real answer.** No key, no rate limit, aggregates Google/Bing/etc. |
| **duckduckgo** | none | Emergency fallback. Rate-limits hard after a handful of queries. |
| **auto** *(default)* | — | Probes SearXNG, falls back to DuckDuckGo. |

### Why DuckDuckGo is not good enough

The HTML endpoint answers a self-identifying agent with `HTTP 202` and an empty
results page, and IP-throttles after roughly 3–6 queries — which a single research
run exceeds immediately. The client already serialises requests with a 1.5s gap and
retries, and it still gets cut off. When that happens every query returns nothing and
the run honestly reports zero sources rather than inventing any.

**A real run needs SearXNG.**

### Running SearXNG

With Docker:

```bash
docker run -d --name searxng -p 8888:8080 -v searxng-config:/etc/searxng searxng/searxng:latest
```

**Without Docker (this machine's setup — WSL, no root needed).** This is what is
actually installed here, because Docker Desktop's engine would not start:

```bash
wsl -d Ubuntu-24.04 -- bash /mnt/d/dev-ai/deep-research/scripts/searxng-wsl.sh install
wsl -d Ubuntu-24.04 -- bash /mnt/d/dev-ai/deep-research/scripts/searxng-wsl.sh start
```

`install` is a one-time step. `start` runs in the foreground — leave the window
open, or launch it detached:

```bash
wsl -d Ubuntu-24.04 -- bash -lc "nohup bash /mnt/d/dev-ai/deep-research/scripts/searxng-wsl.sh start > /tmp/searxng.log 2>&1 &"
```

WSL forwards the port, so Windows reaches it at `http://127.0.0.1:8888`.
Check it any time with `... searxng-wsl.sh status`.

Two things the script works around, both of which will bite anyone repeating it
by hand: Ubuntu 24.04's `python3` has no `ensurepip` (and installing
`python3.12-venv` needs sudo), so the venv is built with `--without-pip` and pip
is bootstrapped into it; and `pip install -e .` cannot work because SearXNG's
`setup.py` imports the package before its dependencies exist, so it installs
`requirements.txt` and runs from source via `PYTHONPATH`.

Startup logs a few engine errors — wikidata rate-limiting, a Startpage CAPTCHA.
Those are individual engines being suspended, not a broken instance; the other
engines carry the query.

Either way, **the JSON API must be enabled** or the client gets a 403. In
`settings.yml`:

```yaml
search:
  formats:
    - html
    - json
```

Point the client at it if it is not on the default port:

```bash
set DR_SEARXNG_HOST=http://127.0.0.1:8888
```

---

## Offline mode

Research a local folder instead of the web. Same pipeline — plan, rank, extract,
verify, synthesise — with the fetch stage swapped for a directory walk:

```bash
node bin/research.js "what is my launch plan" --offline "C:/Users/boris/Documents/Command Center"
```

Reads `.md .txt .html .json .csv .rst .org .log`, skipping `node_modules`, `.git`,
`dist` and friends. This is the seam where CORTEX plugs in later: replace the
loader in `src/corpus.js` with a query against the shared index and nothing else
changes.

---

## How it works

```
query
  → PLAN     model writes N sub-questions + search queries
  → SEARCH   SearXNG or DuckDuckGo
  → FETCH    concurrent, robots-respecting, readability extraction
  → RANK     nomic-embed each chunk, cosine vs sub-question, keep top-k
  → EXTRACT  per-chunk: claims + a VERBATIM quote + url
  → VERIFY   every quote must actually appear in the page  ← the important one
  → GAP      thin evidence → new queries → loop (up to --rounds)
  → SYNTH    map-reduce into a cited report
```

### The verification gate

This is the part that makes an 8B model's output usable.

An 8B is a reliable *extractor* and an unreliable *judge*. So it is never asked to
judge — it is asked to copy. Every claim must carry a quote, and every quote is
then checked against the page text it came from:

- **exact** after normalising case, whitespace and smart punctuation
- **segmented** for `...`-joined quotes, if every segment appears
- **fuzzy** only for quotes over 12 tokens, needing 85% overlap inside a sliding
  window (windowed, so a long document cannot match a quote by vocabulary alone)

Claims that fail are **dropped and counted**. The rejection rate is printed in
every report — a high one means the model was straining and the report deserves
more suspicion. Quotes that are merely page headings are rejected too: they are
genuinely present but assert nothing.

**What this catches:** fabricated quotes, plausible paraphrases presented as
quotes, and citations attached to the wrong source.

**What it does not catch:** a real quote that is accurately reproduced but
irrelevant to the claim, or a source that is simply wrong. Grounding is not truth.
It guarantees the report reflects what the sources said — not that the sources
were right.

---

## Options

```
--model <name>        generation model            (default: llama3.1:8b)
--embed-model <name>  embedding model             (default: nomic-embed-text)
--search <backend>    auto | searxng | duckduckgo (default: auto)
--sub-questions <n>   how many to decompose into  (default: 6)
--max-sources <n>     page budget for the run     (default: 24)
                      Split across rounds — round 1 takes ~70%, the rest is
                      held back so gap-filling rounds can actually fetch.
--rounds <n>          gap-filling rounds          (default: 2)
--concurrency <n>     parallel fetches            (default: 6)
--offline <dir>       research a local folder instead of the web
--out <dir>           report output dir           (default: ./reports)
--no-cache            ignore and skip the page cache
--no-robots           do not honour robots.txt (only for your own sites)
--json                also write the raw result as JSON
-v, --verbose         per-source progress
```

Env equivalents: `DR_OLLAMA_HOST`, `DR_MODEL`, `DR_EMBED_MODEL`, `DR_SEARCH`,
`DR_SEARXNG_HOST`, `DR_USER_AGENT`, `DR_OUT`, `DR_CACHE`.

Fetched pages are cached under `<out>/.cache`, so re-running a question — or
A/B-ing two models over the same sources — costs no extra requests.

---

## Model choice

`scripts/model-ab.mjs` compares candidates on the two things that matter here:
emitting valid JSON, and quoting verbatim.

```bash
node scripts/model-ab.mjs llama3.1:8b qwen3:14b
```

Measured on this machine (3090):

| Model | JSON | Grounded | False positives | Time |
| :--- | :--- | :--- | :--- | ---: |
| llama3.1:8b | 4/4 | 5/5 | 0 | 9.1s |
| qwen3:14b | 4/4 | 3/3 | 0 | 31.3s |

Both were clean; qwen3 was 3.4× slower with no accuracy gain on this test, so
**llama3.1:8b stays the default.** The test is small — if you care, extend
`QUESTIONS` in that script before trusting the result.

---

## Known limits

- **Search is the bottleneck**, not the model. Without SearXNG, runs get throttled
  and return little.
- **Grounded ≠ true.** See above.
- **No cross-source contradiction detection.** Conflicts are only noticed if they
  land in the same section's evidence. A stronger judge model would help; that is
  the intended `--judge` hook (not built).
- **Readability extraction is heuristic.** JS-rendered pages yield little or
  nothing; there is no browser in the loop.
- **English-centric** prompts and heuristics.

---

## Measured runs

On this machine (3090, `llama3.1:8b`, SearXNG):

| Run | Settings | Result | Time |
| :--- | :--- | :--- | ---: |
| Web, deep | defaults (6 questions, 24 sources, 2 rounds) | 159 grounded claims, 24 sources, 2/161 rejected | 24 min |
| Web, quick | 3 questions, 8 sources, 1 round | 58 grounded claims, 8 sources, 2/60 rejected | 110s |
| Offline | Command Center folder, 2 questions | 29 grounded claims, 12 docs, 2/31 rejected | 66s |

Roughly **3 minutes per sub-question**. Extraction dominates; searching and
fetching are seconds. Use the quick settings unless you actually want depth.

## Testing

```bash
npm test
```

59 unit tests, no network and no model required. The verification gate, robots
parsing, HTML extraction, chunking and JSON repair are all covered directly —
those are the parts that fail silently and quietly corrupt a report.

---

## Layout

```
bin/research.js     CLI, arg parsing, --doctor
src/config.js       defaults + env overrides
src/pipeline.js     the research loop
src/ollama.js       chat + embeddings, JSON repair/retry
src/search.js       pluggable backends, throttling
src/fetch.js        robots, fetching, readability, chunking
src/corpus.js       offline mode (CORTEX seam)
src/rank.js         cosine, concurrency pool, domain diversity
src/verify.js       the quote-grounding gate
src/prompts.js      every prompt, in one place
src/report.js       markdown rendering
scripts/model-ab.mjs  model comparison harness
```

Status: standalone and working. Mission Control integration is **not** built —
that is deliberately the next phase, per
`Documents/Command Center/DEEP-RESEARCH.md`.
