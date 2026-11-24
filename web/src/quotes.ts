// Replying to a passage of the conversation, as in Claude: the passage goes into the composer as a
// quote card (with, if one was written in the reply box, a reply of its own); sending writes each
// quote as a Markdown block quote with its reply under it, then what was typed in the field. The
// model reads plain Markdown, and the transcript draws those block quotes back as quote cards.

export interface Quote {
  id: string;
  /** The passage, as selected. */
  text: string;
  /** What was written about this passage in the reply box. */
  reply?: string;
}

export type QuoteDraft = Omit<Quote, 'id'>;

export interface Segment {
  kind: 'quote' | 'text';
  text: string;
}

const QUOTE_LINE = /^ {0,3}>/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;
/** A closing fence: the opening one's character, at least as many, nothing after them (no info string). */
const closesFence = (line: string, open: string) => {
  const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && m[1][0] === open[0] && m[1].length >= open.length;
};

const unquote = (line: string) => line.replace(/^ {0,3}> ?/, '');
const blank = (line: string) => !line.trim();

/** Without the blank lines at either end (the lines themselves are left as they are). */
function trimLines(lines: string[]): string {
  let a = 0;
  let b = lines.length;
  while (a < b && blank(lines[a])) a++;
  while (b > a && blank(lines[b - 1])) b--;
  return lines.slice(a, b).join('\n');
}

/** A passage as a Markdown block quote (its blank lines stay inside the quote). */
export function quoteBlock(text: string): string {
  const lines = trimLines(text.replace(/\r\n?/g, '\n').split('\n'));
  if (!lines) return '';
  return lines
    .split('\n')
    .map((l) => (blank(l) ? '>' : `> ${l}`))
    .join('\n');
}

/** The message for these quotes and the typed text: each quote with its reply under it, then the text. */
export function quotedMessage(quotes: readonly QuoteDraft[], text: string): string {
  const parts: string[] = [];
  for (const q of quotes) {
    const block = quoteBlock(q.text);
    if (block) parts.push(block);
    const reply = q.reply?.trim();
    if (reply) parts.push(reply);
  }
  const typed = text.trim();
  if (typed) parts.push(typed);
  return parts.join('\n\n');
}

/**
 * A sent message cut into its quotes and the text around them, in order. A quote is a run of `>`
 * lines that starts a paragraph (outside code fences); a message without one is a single text
 * segment, unchanged.
 */
export function messageSegments(body: string): Segment[] {
  if (!body) return [];
  const lines = body.replace(/\r\n?/g, '\n').split('\n');
  const out: Segment[] = [];
  let text: string[] = [];
  let quote: string[] | null = null;
  let fence: string | null = null;
  let afterBlank = true;
  let quoted = false;
  const flushText = () => {
    const s = trimLines(text);
    if (s.trim()) out.push({ kind: 'text', text: s });
    text = [];
  };
  // Only a quote with something in it counts: a message of bare `>` lines is shown as typed.
  const flushQuote = (q: string[]) => {
    const s = trimLines(q);
    if (!s.trim()) return;
    out.push({ kind: 'quote', text: s });
    quoted = true;
  };
  for (const line of lines) {
    if (quote) {
      if (QUOTE_LINE.test(line)) {
        quote.push(unquote(line));
        continue;
      }
      flushQuote(quote);
      quote = null;
    }
    if (fence) {
      text.push(line);
      if (closesFence(line, fence)) fence = null;
      afterBlank = false;
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      fence = f[1][0].repeat(f[1].length);
      text.push(line);
      afterBlank = false;
      continue;
    }
    if (afterBlank && QUOTE_LINE.test(line)) {
      flushText();
      quote = [unquote(line)];
      continue;
    }
    text.push(line);
    afterBlank = blank(line);
  }
  if (quote) flushQuote(quote);
  flushText();
  return quoted ? out : [{ kind: 'text', text: body }];
}

/**
 * The other way, for a message going back into the composer (rewind, a queued message taken back
 * to edit): its leading quotes become quote cards again — the text between two quotes is the first
 * one's reply — and what follows the last quote is the field's text. (A reply to the last quote
 * with nothing typed after it comes back as the text: the words are kept, only their place moves.)
 */
export function splitQuoted(body: string): { quotes: QuoteDraft[]; text: string } {
  const segs = messageSegments(body);
  if (segs[0]?.kind !== 'quote') return { quotes: [], text: body };
  const quotes: QuoteDraft[] = [];
  let i = 0;
  while (i < segs.length && segs[i].kind === 'quote') {
    const next = segs[i + 1];
    if (next?.kind === 'text' && segs[i + 2]?.kind === 'quote') {
      quotes.push({ text: segs[i].text, reply: next.text });
      i += 2;
    } else {
      quotes.push({ text: segs[i].text });
      i += 1;
    }
  }
  return { quotes, text: segs.slice(i).map((s) => (s.kind === 'quote' ? quoteBlock(s.text) : s.text)).join('\n\n') };
}

/** One line for a list (queued messages): each quote as “its first line”, then the text. */
export function quotePreview(body: string, max = 60): string {
  return messageSegments(body)
    .map((s) => {
      if (s.kind === 'text') return s.text.replace(/\s+/g, ' ').trim();
      const first = s.text.split('\n').find((l) => l.trim()) ?? '';
      const one = first.trim();
      return `“${one.length > max ? `${one.slice(0, max - 1)}…` : one}”`;
    })
    .join(' ');
}
