/** Native question output has one arrow per answer. A question (or reply) may itself
 * contain blank lines. Use the original prompts as delimiters whenever available. */
export function questionAnswers(output: string, questions: { question: string }[]): { question: string; answer: string }[] {
  const marker = '\n→ ';
  const answers: { question: string; answer: string }[] = [];
  let cursor = 0;
  for (const [i, { question }] of questions.entries()) {
    if (!output.startsWith(question + marker, cursor)) break;
    const start = cursor + question.length + marker.length;
    const next = questions[i + 1];
    const end = next ? output.indexOf('\n\n' + next.question + marker, start) : output.length;
    if (end < 0) break;
    answers.push({ question, answer: output.slice(start, end) });
    cursor = end + 2;
  }
  if (answers.length && answers.length === questions.length) return answers;
  // Imported transcripts may have no structured prompts. Only look for a boundary after an answer.
  const parts = output.split(marker);
  let question = parts[0];
  return parts.slice(1).map((part, i) => {
    const at = i < parts.length - 2 ? part.indexOf('\n\n') : -1;
    const pair = { question, answer: at < 0 ? part : part.slice(0, at) };
    question = part.slice(at + 2);
    return pair;
  });
}
