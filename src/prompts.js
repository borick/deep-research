/**
 * Every prompt in one place.
 *
 * House rule for this pipeline: an 8B model is a reliable *extractor* and an
 * unreliable *judge*. So each prompt asks for small, bounded, mechanical work,
 * and every factual claim must carry a verbatim quote from the supplied text.
 * That constraint is what makes hallucination visible instead of fluent.
 */

export const SYSTEM_EXTRACT =
  'You are a precise research assistant. You only report what the supplied text ' +
  'actually says. You never use outside knowledge. You never guess. ' +
  'If the text does not answer the question, you say so. ' +
  'You always reply with valid JSON and nothing else.';

export function planPrompt(query, { subQuestions }) {
  return [
    { role: 'system', content: SYSTEM_EXTRACT },
    {
      role: 'user',
      content: `Research topic: "${query}"

Break this into ${subQuestions} specific sub-questions that together would answer it well.
For each sub-question, give 2 web search queries that would find sources answering it.

Search queries must be keyword-style (what someone would type into a search box),
not full sentences. Avoid quotation marks and boolean operators.

Reply with JSON exactly in this shape:
{"sub_questions":[{"question":"...","queries":["...","..."]}]}`,
    },
  ];
}

export function extractPrompt(question, source, chunkText) {
  return [
    { role: 'system', content: SYSTEM_EXTRACT },
    {
      role: 'user',
      content: `Sub-question: "${question}"

Below is an excerpt from "${source.title}" (${source.url}).
Extract only claims from this excerpt that help answer the sub-question.

RULES:
- "quote" MUST be copied word-for-word from the excerpt. Do not paraphrase inside quote.
- If the excerpt does not address the sub-question, return {"claims":[]}.
- Maximum 4 claims. Prefer specific facts, numbers and dates over generalities.
- "claim" is your one-sentence summary of what the quote establishes.

Reply with JSON exactly in this shape:
{"claims":[{"claim":"...","quote":"..."}]}

--- EXCERPT ---
${chunkText}
--- END EXCERPT ---`,
    },
  ];
}

export function gapPrompt(question, claims) {
  const evidence = claims.map((c, i) => `${i + 1}. ${c.claim}`).join('\n') || '(no evidence found)';
  return [
    { role: 'system', content: SYSTEM_EXTRACT },
    {
      role: 'user',
      content: `Sub-question: "${question}"

Evidence gathered so far:
${evidence}

Judge whether this evidence is sufficient to answer the sub-question.
If it is not, give up to 2 new keyword search queries that would fill the gap.

Reply with JSON exactly in this shape:
{"sufficient":true|false,"missing":"one sentence on what is missing, or empty string","queries":["..."]}`,
    },
  ];
}

export function synthQuestionPrompt(question, claims) {
  const evidence = claims
    .map((c, i) => `[${i + 1}] ${c.claim}\n    Source: ${c.sourceTitle} — ${c.url}\n    Quote: "${c.quote}"`)
    .join('\n\n');

  return [
    { role: 'system', content: SYSTEM_EXTRACT },
    {
      role: 'user',
      content: `Sub-question: "${question}"

Numbered evidence:

${evidence}

Write a 2-4 sentence answer to the sub-question using ONLY this evidence.
Cite the evidence numbers inline like [1] or [2][3] after each statement.
If the evidence conflicts, say so explicitly and cite both sides.
If the evidence does not answer the sub-question, say exactly that.

Reply with JSON exactly in this shape:
{"answer":"...","confidence":"high"|"medium"|"low"}`,
    },
  ];
}

export function synthOverviewPrompt(query, sections) {
  const body = sections
    .map((s) => `### ${s.question}\n${s.answer}`)
    .join('\n\n');

  return [
    { role: 'system', content: SYSTEM_EXTRACT },
    {
      role: 'user',
      content: `Research topic: "${query}"

Findings per sub-question (citation numbers are LOCAL to each section — do not reuse them):

${body}

Write an executive summary of 4-6 sentences answering the overall topic.
Do NOT use citation numbers in the summary — they would be ambiguous across sections.
Then list the most important open questions or contradictions you noticed.

Reply with JSON exactly in this shape:
{"summary":"...","open_questions":["...","..."]}`,
    },
  ];
}
