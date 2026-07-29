/**
 * Markdown report rendering.
 *
 * Citations are numbered per section, because that is how the model was asked
 * to cite. A global numbering would silently reindex the model's [1] into
 * something else — a quiet way to produce a wrong citation.
 */

export function renderMarkdown(result) {
  const L = [];
  const date = new Date(result.startedAt);

  L.push(`# ${result.query}`);
  L.push('');
  L.push(
    `> Generated ${date.toISOString().replace('T', ' ').slice(0, 16)} UTC ` +
      `by deep-research (local-only) in ${(result.durationMs / 1000).toFixed(0)}s.`,
  );
  L.push('>');
  L.push(
    `> Model \`${result.config.model}\` · embeddings \`${result.config.embedModel}\` · ` +
      `search \`${result.config.searchBackend}\``,
  );
  L.push('');

  L.push('## Summary');
  L.push('');
  L.push(result.summary);
  L.push('');

  if (result.openQuestions?.length) {
    L.push('## Open questions and contradictions');
    L.push('');
    for (const q of result.openQuestions) L.push(`- ${q}`);
    L.push('');
  }

  L.push('## Findings');
  L.push('');
  for (const section of result.sections) {
    L.push(`### ${section.question}`);
    L.push('');
    L.push(`*Confidence: ${section.confidence}*`);
    L.push('');
    L.push(section.answer);
    L.push('');

    if (section.claims.length) {
      L.push('<details>');
      L.push(`<summary>Evidence (${section.claims.length})</summary>`);
      L.push('');
      section.claims.forEach((c, i) => {
        L.push(`${i + 1}. **${c.claim}**`);
        L.push(`   > ${c.quote.replace(/\n+/g, ' ')}`);
        L.push(`   — [${c.sourceTitle}](${c.url}) *(grounded: ${c.groundedBy})*`);
        L.push('');
      });
      L.push('</details>');
      L.push('');
    }
  }

  L.push('## Sources');
  L.push('');
  if (result.sources.length === 0) {
    L.push('*No sources were successfully read.*');
  } else {
    result.sources.forEach((s, i) => {
      L.push(`${i + 1}. [${s.title}](${s.url}) — ${s.chars.toLocaleString()} chars`);
    });
  }
  L.push('');

  L.push('## Run statistics');
  L.push('');
  const s = result.stats;
  const rejectRate = s.claimsProposed
    ? ((s.claimsRejected / s.claimsProposed) * 100).toFixed(0) + '%'
    : 'n/a';
  L.push('| Metric | Value |');
  L.push('| :--- | ---: |');
  L.push(`| Rounds | ${s.rounds} |`);
  L.push(`| Searches run | ${s.searches} |`);
  L.push(`| Pages fetched | ${s.fetched} |`);
  L.push(`| Pages failed | ${s.fetchFailed} |`);
  L.push(`| Chunks indexed | ${s.chunks} |`);
  L.push(`| Claims proposed | ${s.claimsProposed} |`);
  L.push(`| Claims grounded | ${s.claimsGrounded} |`);
  L.push(`| Claims rejected (ungrounded quote) | ${s.claimsRejected} (${rejectRate}) |`);
  L.push('');
  L.push(
    '> Every claim above was checked: its quote must actually appear in the fetched page ' +
      'text. Rejected claims are counted here but never shown — a high rejection rate means ' +
      'the model was straining, and the report should be read with more suspicion.',
  );
  L.push('');

  return L.join('\n');
}

/** Filesystem-safe slug for the report filename. */
export function slugify(text, max = 60) {
  const slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/, '');
  return slug || 'report';
}
