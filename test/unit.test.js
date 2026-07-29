import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { extractJSON, asStringArray } from '../src/json.js';
import { verifyQuote, normalize, bestWindowOverlap, looksLikeEvidence } from '../src/verify.js';
import { parseRobots, isPathAllowed, extractReadable, chunkText } from '../src/fetch.js';
import { parseDuckDuckGoHTML, dedupeAndFilter } from '../src/search.js';
import { cosine, diversifyByDomain, pool } from '../src/rank.js';
import { slugify, renderMarkdown } from '../src/report.js';
import { roundBudget } from '../src/pipeline.js';
import { parseArgs } from '../bin/research.js';

const CHUNK_OPTS = { chunkChars: 200, chunkOverlap: 40, minChunkChars: 30 };

describe('extractJSON', () => {
  test('parses clean JSON', () => {
    assert.deepEqual(extractJSON('{"a":1}'), { a: 1 });
  });

  test('strips markdown fences', () => {
    assert.deepEqual(extractJSON('```json\n{"a":1}\n```'), { a: 1 });
  });

  test('ignores prose around the object', () => {
    assert.deepEqual(extractJSON('Sure! Here you go:\n{"a":1}\nHope that helps.'), { a: 1 });
  });

  test('repairs trailing commas', () => {
    assert.deepEqual(extractJSON('{"a":1,"b":[1,2,],}'), { a: 1, b: [1, 2] });
  });

  test('closes truncated output', () => {
    const v = extractJSON('{"claims":[{"claim":"x","quote":"y"}');
    assert.equal(v.claims[0].claim, 'x');
  });

  test('does not trip over braces inside strings', () => {
    assert.deepEqual(extractJSON('{"a":"} not the end {"}'), { a: '} not the end {' });
  });

  test('throws on genuinely unparseable text', () => {
    assert.throws(() => extractJSON('there is no json here'));
  });
});

describe('asStringArray', () => {
  test('coerces and trims', () => {
    assert.deepEqual(asStringArray([' a ', '', 'b', null]), ['a', 'b']);
  });
  test('wraps a bare string', () => {
    assert.deepEqual(asStringArray('x'), ['x']);
  });
  test('respects max', () => {
    assert.deepEqual(asStringArray(['a', 'b', 'c'], { max: 2 }), ['a', 'b']);
  });
});

describe('verifyQuote — the anti-hallucination gate', () => {
  const source =
    'The committee reported that emissions fell by 12 percent in 2024, ' +
    'the largest single-year decline recorded since monitoring began in 1990.';

  test('accepts an exact quote', () => {
    const r = verifyQuote('emissions fell by 12 percent in 2024', source);
    assert.equal(r.grounded, true);
    assert.equal(r.method, 'exact');
  });

  test('accepts across smart-quote and whitespace differences', () => {
    const src = 'He said “the deal is off” and left the room immediately.';
    const r = verifyQuote('He said "the deal   is off" and left', src);
    assert.equal(r.grounded, true);
  });

  test('accepts an ellipsis-joined quote when both halves are present', () => {
    const r = verifyQuote(
      'The committee reported that emissions fell ... since monitoring began in 1990',
      source,
    );
    assert.equal(r.grounded, true);
    assert.equal(r.method, 'segmented');
  });

  test('REJECTS a fabricated quote', () => {
    const r = verifyQuote('emissions rose by 40 percent and the chair resigned in protest', source);
    assert.equal(r.grounded, false);
  });

  test('REJECTS a plausible paraphrase that was never written', () => {
    const r = verifyQuote(
      'The committee stated that greenhouse gas output declined substantially last year',
      source,
    );
    assert.equal(r.grounded, false);
  });

  test('rejects a quote too short to be evidence', () => {
    const r = verifyQuote('emissions fell', source);
    assert.equal(r.grounded, false);
    assert.match(r.reason, /too short/);
  });

  test('rejects empty and non-string quotes', () => {
    assert.equal(verifyQuote('', source).grounded, false);
    assert.equal(verifyQuote(null, source).grounded, false);
  });

  test('a long document does not match an arbitrary long quote', () => {
    // The failure mode windowing exists to prevent: vocabulary coverage
    // making any quote "found" in a big enough document.
    const big = Array.from({ length: 300 }, (_, i) => `Sentence ${i} about climate policy and emissions data.`).join(' ');
    const r = verifyQuote(
      'the committee voted unanimously to suspend all monitoring activity for the remainder of the fiscal year',
      big,
    );
    assert.equal(r.grounded, false);
  });

  test('REJECTS a heading that is present but asserts nothing', () => {
    // Observed in a real run: grounded, but not evidence.
    const page = 'What Is a Site Reliability Engineer? What Does an SRE Do? An SRE keeps services running.';
    const r = verifyQuote('What Is a Site Reliability Engineer? What Does an SRE Do?', page);
    assert.equal(r.grounded, false);
    assert.match(r.reason, /heading|questions/);
  });

  test('looksLikeEvidence accepts a real declarative sentence', () => {
    assert.equal(
      looksLikeEvidence('SRE teams dedicate half their time to automating IT operations.').ok,
      true,
    );
  });

  test('looksLikeEvidence rejects a title-case fragment', () => {
    assert.equal(looksLikeEvidence('Site Reliability Engineering Best Practices Guide').ok, false);
  });

  test('looksLikeEvidence keeps a sentence that merely ends in a question', () => {
    const q = 'The report asked whether uptime targets were realistic. The committee concluded they were not.';
    assert.equal(looksLikeEvidence(q).ok, true);
  });

  test('normalize collapses unicode spaces without eating real text', () => {
    assert.equal(normalize('a\u00a0b\u200bc'), 'a b c');
    assert.equal(normalize('Hello   World'), 'hello world');
  });

  test('bestWindowOverlap is 1 for a contained phrase, low for unrelated', () => {
    const s = 'alpha beta gamma delta epsilon zeta eta theta'.split(' ');
    assert.equal(bestWindowOverlap(['beta', 'gamma', 'delta'], s), 1);
    assert.ok(bestWindowOverlap(['xxx', 'yyy', 'zzz'], s) < 0.4);
  });
});

describe('robots.txt', () => {
  const txt = `
User-agent: BadBot
Disallow: /

User-agent: *
Disallow: /private
Allow: /private/public
Disallow: /*.json$
`;

  test('only applies wildcard rules', () => {
    const rules = parseRobots(txt);
    assert.equal(isPathAllowed(rules, '/anything'), true);
  });

  test('honours Disallow', () => {
    assert.equal(isPathAllowed(parseRobots(txt), '/private/secret'), false);
  });

  test('longest match wins, so Allow can carve out an exception', () => {
    assert.equal(isPathAllowed(parseRobots(txt), '/private/public/page'), true);
  });

  test('supports wildcard and end-anchor patterns', () => {
    const rules = parseRobots(txt);
    assert.equal(isPathAllowed(rules, '/data/file.json'), false);
    assert.equal(isPathAllowed(rules, '/data/file.json.html'), true);
  });

  test('empty Disallow means allow all', () => {
    assert.equal(isPathAllowed(parseRobots('User-agent: *\nDisallow:'), '/x'), true);
  });

  test('no rules means allow', () => {
    assert.equal(isPathAllowed([], '/x'), true);
  });
});

describe('extractReadable', () => {
  test('prefers the article body over nav and footer', () => {
    const html = `
      <html><head><title>Test Page</title></head><body>
        <nav><a href="/a">Home</a><a href="/b">About</a><a href="/c">Contact</a></nav>
        <div class="sidebar"><a href="/x">Related</a><a href="/y">More</a></div>
        <article>
          <p>${'The substantive finding is that local models extract well. '.repeat(8)}</p>
          <p>${'A second paragraph continues the argument at length. '.repeat(8)}</p>
        </article>
        <footer>Copyright 2026</footer>
      </body></html>`;
    const { title, text } = extractReadable(html);
    assert.equal(title, 'Test Page');
    assert.match(text, /substantive finding/);
    assert.doesNotMatch(text, /Copyright 2026/);
  });

  test('strips script and style content', () => {
    const html = `<body><script>var x = "SECRET";</script><style>.a{color:red}</style>
      <p>${'Visible prose here. '.repeat(30)}</p></body>`;
    const { text } = extractReadable(html);
    assert.doesNotMatch(text, /SECRET/);
    assert.doesNotMatch(text, /color:red/);
    assert.match(text, /Visible prose/);
  });

  test('decodes entities', () => {
    const html = `<body><p>${'Fish &amp; chips cost &lt;5 today. '.repeat(20)}</p></body>`;
    assert.match(extractReadable(html).text, /Fish & chips cost <5/);
  });

  test('falls back to body text when there is no clear article', () => {
    const html = `<body>${'Just some loose text on a page. '.repeat(30)}</body>`;
    assert.match(extractReadable(html).text, /loose text/);
  });

  test('survives malformed html without throwing', () => {
    assert.doesNotThrow(() => extractReadable('<div><p>unclosed <div> nested'));
  });
});

describe('chunkText', () => {
  test('splits on paragraph boundaries', () => {
    const text = ['A'.repeat(150), 'B'.repeat(150), 'C'.repeat(150)].join('\n\n');
    const chunks = chunkText(text, CHUNK_OPTS);
    assert.ok(chunks.length >= 2);
    assert.ok(chunks.every((c) => c.length >= CHUNK_OPTS.minChunkChars));
  });

  test('hard-splits an oversized paragraph', () => {
    const chunks = chunkText('X'.repeat(1000), CHUNK_OPTS);
    assert.ok(chunks.length > 1);
    assert.ok(chunks.every((c) => c.length <= CHUNK_OPTS.chunkChars));
  });

  test('drops fragments below the minimum', () => {
    assert.deepEqual(chunkText('tiny', CHUNK_OPTS), []);
  });

  test('preserves all content across chunks', () => {
    const text = 'The quick brown fox. '.repeat(40);
    const joined = chunkText(text, CHUNK_OPTS).join(' ');
    assert.match(joined, /quick brown fox/);
  });
});

describe('search result handling', () => {
  test('parses DuckDuckGo html and unwraps redirects', () => {
    const html = `
      <div><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fpage">Example &amp; Co</a>
      <a class="result__snippet">A snippet here</a></div>`;
    const [r] = parseDuckDuckGoHTML(html);
    assert.equal(r.url, 'https://example.com/page');
    assert.equal(r.title, 'Example & Co');
    assert.equal(r.snippet, 'A snippet here');
  });

  test('drops duplicate urls, tracking params and denylisted hosts', () => {
    const out = dedupeAndFilter(
      [
        { url: 'https://a.com/x?utm_source=news' },
        { url: 'https://a.com/x' },
        { url: 'https://www.pinterest.com/y' },
        { url: 'ftp://a.com/z' },
        { url: 'https://b.com/report.pdf' },
        { url: 'https://c.com/ok' },
      ],
      10,
    );
    assert.deepEqual(out.map((r) => new URL(r.url).hostname), ['a.com', 'c.com']);
  });

  test('respects the limit', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ url: `https://s${i}.com/` }));
    assert.equal(dedupeAndFilter(many, 5).length, 5);
  });
});

describe('ranking helpers', () => {
  test('cosine: identical vectors score 1, orthogonal score 0', () => {
    assert.ok(Math.abs(cosine([1, 2, 3], [1, 2, 3]) - 1) < 1e-9);
    assert.equal(cosine([1, 0], [0, 1]), 0);
  });

  test('cosine handles zero vectors without NaN', () => {
    assert.equal(cosine([0, 0], [1, 1]), 0);
  });

  test('diversifyByDomain round-robins hosts', () => {
    const items = [
      { url: 'https://a.com/1' },
      { url: 'https://a.com/2' },
      { url: 'https://a.com/3' },
      { url: 'https://b.com/1' },
      { url: 'https://c.com/1' },
    ];
    const hosts = diversifyByDomain(items, 3).map((i) => new URL(i.url).hostname);
    assert.deepEqual(hosts, ['a.com', 'b.com', 'c.com']);
  });

  test('diversifyByDomain still fills up from one host when that is all there is', () => {
    const items = [{ url: 'https://a.com/1' }, { url: 'https://a.com/2' }];
    assert.equal(diversifyByDomain(items, 5).length, 2);
  });

  test('pool respects concurrency and returns null for failures', async () => {
    let inFlight = 0;
    let peak = 0;
    const out = await pool([1, 2, 3, 4, 5, 6], 2, async (n) => {
      peak = Math.max(peak, ++inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      if (n === 3) throw new Error('boom');
      return n * 2;
    });
    assert.ok(peak <= 2, `peak concurrency was ${peak}`);
    assert.deepEqual(out, [2, 4, null, 8, 10, 12]);
  });
});

describe('roundBudget — keeps the gap-filling round from starving', () => {
  const cfg = { maxSources: 24, maxRounds: 2 };

  test('round 1 does not spend the whole budget', () => {
    const first = roundBudget(cfg, 1, 0);
    assert.ok(first < cfg.maxSources, `round 1 took ${first} of ${cfg.maxSources}`);
    assert.equal(first, 17);
  });

  test('the final round may use everything left', () => {
    assert.equal(roundBudget(cfg, 2, 17), 7);
  });

  test('a single-round run gets the full budget', () => {
    assert.equal(roundBudget({ maxSources: 10, maxRounds: 1 }, 1, 0), 10);
  });

  test('never returns a negative budget when already over', () => {
    assert.equal(roundBudget(cfg, 2, 30), 0);
  });

  test('three rounds split the remainder rather than front-loading', () => {
    const c = { maxSources: 30, maxRounds: 3 };
    assert.equal(roundBudget(c, 1, 0), 21);
    assert.ok(roundBudget(c, 2, 21) >= 1);
  });
});

describe('report', () => {
  const result = {
    query: 'Test query',
    startedAt: '2026-07-28T10:00:00.000Z',
    durationMs: 12000,
    config: { model: 'm', embedModel: 'e', searchBackend: 'duckduckgo' },
    stats: {
      rounds: 1, searches: 2, fetched: 3, fetchFailed: 1,
      chunks: 10, claimsProposed: 10, claimsGrounded: 8, claimsRejected: 2,
    },
    summary: 'A summary.',
    openQuestions: ['What about X?'],
    sections: [
      {
        question: 'Sub one?',
        answer: 'Because [1].',
        confidence: 'medium',
        claims: [
          { claim: 'A fact', quote: 'the quote', url: 'https://a.com', sourceTitle: 'A', groundedBy: 'exact' },
        ],
      },
    ],
    sources: [{ url: 'https://a.com', title: 'A', chars: 1234 }],
  };

  test('renders every section of the report', () => {
    const md = renderMarkdown(result);
    assert.match(md, /^# Test query/);
    assert.match(md, /## Summary/);
    assert.match(md, /A summary\./);
    assert.match(md, /Sub one\?/);
    assert.match(md, /> the quote/);
    assert.match(md, /## Sources/);
    assert.match(md, /Claims rejected \(ungrounded quote\) \| 2 \(20%\)/);
  });

  test('handles a run that found nothing', () => {
    const empty = { ...result, sections: [], sources: [], openQuestions: [],
      stats: { ...result.stats, claimsProposed: 0, claimsRejected: 0 } };
    const md = renderMarkdown(empty);
    assert.match(md, /No sources were successfully read/);
    assert.match(md, /n\/a/);
  });

  test('slugify produces safe filenames', () => {
    assert.equal(slugify('What is the EU AI Act?'), 'what-is-the-eu-ai-act');
    assert.equal(slugify('!!!'), 'report');
    assert.ok(slugify('x'.repeat(200)).length <= 60);
  });
});

describe('CLI argument parsing', () => {
  test('collects the query and flags', () => {
    const o = parseArgs(['what', 'is', 'x', '--model', 'qwen3:14b', '-v']);
    assert.deepEqual(o._, ['what', 'is', 'x']);
    assert.equal(o.model, 'qwen3:14b');
    assert.equal(o.verbose, true);
  });

  test('rejects unknown options', () => {
    assert.throws(() => parseArgs(['--nope']), /unknown option/);
  });

  test('rejects a value-taking option with no value', () => {
    assert.throws(() => parseArgs(['--model']), /requires a value/);
  });

  test('parses offline mode', () => {
    const o = parseArgs(['q', '--offline', 'C:/some/dir']);
    assert.equal(o.offline, 'C:/some/dir');
  });
});
