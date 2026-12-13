// Parser and applier for the `apply_patch` envelope that OpenAI's coding models are trained on:
//
//   *** Begin Patch
//   *** Add File: path          (followed by `+` lines)
//   *** Delete File: path
//   *** Update File: path
//   *** Move to: new/path       (optional)
//   @@ optional anchor line
//    context / -removed / +added lines
//   *** End of File             (optional: the hunk sits at the end of the file)
//   *** End Patch

export interface PatchChunk {
  /** Consecutive `@@` lines narrow the search in order. */
  parents?: string[];
  anchor?: string;
  oldLines: string[];
  newLines: string[];
  /** Matching context is not a request to replace its indentation, punctuation or line ending. */
  context?: [oldIndex: number, newIndex: number][];
  atEof: boolean;
}

export type PatchOp =
  | { type: 'add'; path: string; content: string }
  | { type: 'delete'; path: string }
  | { type: 'update'; path: string; moveTo?: string; chunks: PatchChunk[] };

export class PatchError extends Error {}

/** The grammar offered to models that support grammar-constrained (free-form) tools. */
export const APPLY_PATCH_LARK = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

/** Models sometimes wrap the patch in a heredoc or a code fence; peel that off. */
function unwrap(text: string): string {
  let t = text.replace(/\r\n/g, '\n').trim();
  const fence = t.match(/^```[a-z]*\n([\s\S]*?)\n```$/);
  if (fence) t = fence[1];
  const heredoc = t.match(/^(?:apply_patch\s+)?<<\s*['"]?(\w+)['"]?\n([\s\S]*?)\n\1$/);
  if (heredoc) t = heredoc[2];
  const start = t.indexOf('*** Begin Patch');
  if (start > 0) t = t.slice(start);
  return t;
}

export function parsePatch(text: string): PatchOp[] {
  const lines = unwrap(text).split('\n');
  if (lines[0]?.trim() !== '*** Begin Patch') throw new PatchError("The patch must start with '*** Begin Patch'.");
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === '') end--;
  if (lines[end - 1]?.trim() === '*** End Patch') end--;
  const ops: PatchOp[] = [];
  let i = 1;
  const isHeader = (l: string) => /^\*\*\* (Add File|Delete File|Update File|End Patch)/.test(l);

  while (i < end) {
    const line = lines[i];
    if (line.trim() === '') {
      i++;
      continue;
    }
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^\*\*\* Add File: (.+)$/))) {
      i++;
      const body: string[] = [];
      let blanks = 0;
      while (i < end && !isHeader(lines[i])) {
        const l = lines[i++];
        if (!l.trim()) {
          blanks++;
          continue;
        }
        if (!l.startsWith('+')) throw new PatchError(`Add File '${m[1].trim()}': every content line must start with '+' (line ${i}).`);
        // Bare blank lines between sections are separators. A literal `+` always adds a line.
        for (let j = 0; j < blanks; j++) body.push('');
        blanks = 0;
        body.push(l.slice(1));
      }
      ops.push({ type: 'add', path: m[1].trim(), content: body.length ? body.join('\n') + '\n' : '' });
    } else if ((m = line.match(/^\*\*\* Delete File: (.+)$/))) {
      ops.push({ type: 'delete', path: m[1].trim() });
      i++;
    } else if ((m = line.match(/^\*\*\* Update File: (.+)$/))) {
      const op: Extract<PatchOp, { type: 'update' }> = { type: 'update', path: m[1].trim(), chunks: [] };
      i++;
      const mv = lines[i]?.match(/^\*\*\* Move to: (.+)$/);
      if (mv) {
        op.moveTo = mv[1].trim();
        i++;
      }
      let chunk: PatchChunk | undefined;
      const flush = () => {
        if (chunk && (chunk.oldLines.length || chunk.newLines.length)) op.chunks.push(chunk);
        else if (chunk?.anchor || chunk?.parents?.length) throw new PatchError(`Update File '${op.path}' ends with an anchor but no changes.`);
        chunk = undefined;
      };
      while (i < end && !isHeader(lines[i])) {
        const l = lines[i];
        if (l === '' && lines[i - 1] !== '') {
          let next = i + 1;
          while (next < end && !lines[next]) next++;
          if (next === end || isHeader(lines[next])) {
            i = next;
            break;
          }
        }
        if (l.startsWith('@@')) {
          if (chunk && (chunk.oldLines.length || chunk.newLines.length)) flush();
          chunk ??= { oldLines: [], newLines: [], atEof: false };
          if (chunk.anchor) (chunk.parents ??= []).push(chunk.anchor);
          chunk.anchor = l.slice(l.startsWith('@@ ') ? 3 : 2).trimEnd() || undefined;
        } else if (l.trim() === '*** End of File') {
          chunk ??= { oldLines: [], newLines: [], atEof: false };
          chunk.atEof = true;
          flush();
        } else {
          chunk ??= { oldLines: [], newLines: [], atEof: false };
          const tag = l[0];
          const rest = l.slice(1);
          if (tag === '+') chunk.newLines.push(rest);
          else if (tag === '-') chunk.oldLines.push(rest);
          else if (tag === ' ' || l === '') {
            // A blank context line may have lost its leading space.
            (chunk.context ??= []).push([chunk.oldLines.length, chunk.newLines.length]);
            chunk.oldLines.push(rest);
            chunk.newLines.push(rest);
          } else throw new PatchError(`Update File '${op.path}': unexpected line ${i + 1}: ${JSON.stringify(l.slice(0, 80))}. Lines must start with ' ', '+', '-' or '@@'.`);
        }
        i++;
      }
      flush();
      if (!op.chunks.length && !op.moveTo) throw new PatchError(`Update File '${op.path}' contains no changes.`);
      ops.push(op);
    } else {
      throw new PatchError(`Unexpected line ${i + 1} in patch: ${JSON.stringify(line.slice(0, 80))}. Expected '*** Add File:', '*** Delete File:' or '*** Update File:'.`);
    }
  }
  if (!ops.length) throw new PatchError('The patch contains no file operations.');
  return ops;
}

/** Fold typographic dashes, quotes and exotic spaces to ASCII for the most lenient comparison. */
const normalize = (s: string) =>
  s
    .trim()
    .replace(/[‐-―−]/g, '-')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[  -   　]/g, ' ');

/** Find `pattern` in `lines` at or after `from`, trying progressively more lenient comparisons. */
function seek(lines: string[], pattern: string[], from: number, atEof: boolean): number {
  if (!pattern.length) return atEof ? lines.length : from;
  const last = lines.length - pattern.length;
  if (from > last) return -1;
  const passes: ((a: string, b: string) => boolean)[] = [
    (a, b) => a === b,
    (a, b) => a.trimEnd() === b.trimEnd(),
    (a, b) => a.trim() === b.trim(),
    (a, b) => normalize(a) === normalize(b),
  ];
  for (const eq of passes) {
    for (let s = atEof ? last : from; s <= last; s++) {
      let ok = true;
      for (let k = 0; k < pattern.length; k++) {
        if (!eq(lines[s + k], pattern[k])) {
          ok = false;
          break;
        }
      }
      if (ok) return s;
    }
  }
  return -1;
}

/** Apply the chunks of an Update File operation to the original text. */
export function applyUpdate(original: string, chunks: PatchChunk[], file: string): string {
  if (!chunks.length) return original; // A pure move, including an empty or BOM-only file.
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
  original = original.slice(bom.length);
  const endings = original.match(/\r?\n/g) ?? [];
  const eol = endings[0] ?? '\n';
  const hadFinalNewline = original.endsWith('\n');
  const lines = original.replace(/\r\n/g, '\n').split('\n');
  // `''.split('\n')` is `['']`: an empty file has no lines, so inserting into it must not leave a leading blank line.
  if (hadFinalNewline || !original.length) lines.pop();
  const replacements: { start: number; count: number; lines: string[]; context?: PatchChunk['context'] }[] = [];
  let cursor = 0;
  let floor = 0;

  for (const chunk of chunks) {
    for (const anchor of [...(chunk.parents ?? []), ...(chunk.anchor ? [chunk.anchor] : [])]) {
      const at = seek(lines, [anchor], cursor, false);
      if (at < 0) throw new PatchError(`Could not find the anchor '${anchor}' in ${file}.`);
      cursor = at + 1;
      floor = cursor;
    }
    if (!chunk.oldLines.length) {
      // Pure insertion: at the anchor, or at the end of the file.
      const at = chunk.anchor || chunk.parents?.length ? cursor : lines.length;
      replacements.push({ start: at, count: 0, lines: chunk.newLines });
      continue;
    }
    let pattern = chunk.oldLines;
    let replacement = chunk.newLines;
    let at = seek(lines, pattern, cursor, chunk.atEof);
    const tail = chunk.context?.at(-1);
    if (at < 0 && pattern.length > 1 && pattern.at(-1) === '' && tail?.[0] === pattern.length - 1 && tail[1] === replacement.length - 1) {
      // A trailing blank line in the hunk may stand for the end of the file.
      pattern = pattern.slice(0, -1);
      replacement = replacement.slice(0, -1);
      at = seek(lines, pattern, cursor, chunk.atEof);
    }
    // Tolerate out-of-order hunks, but never backtrack across an explicit anchor.
    if (at < 0 && cursor > floor) at = seek(lines, pattern, floor, chunk.atEof);
    if (at < 0) {
      throw new PatchError(`Could not find the following lines in ${file}:\n${chunk.oldLines.slice(0, 12).join('\n')}${chunk.oldLines.length > 12 ? '\n…' : ''}\nRe-read the file and build the hunk from its current content.`);
    }
    replacements.push({ start: at, count: pattern.length, lines: replacement, context: chunk.context });
    cursor = at + pattern.length;
  }

  replacements.sort((a, b) => a.start - b.start);
  for (let k = 1; k < replacements.length; k++) {
    if (replacements[k].start < replacements[k - 1].start + replacements[k - 1].count) throw new PatchError(`Overlapping hunks in ${file}.`);
  }
  // Build in source order. A context line keeps its own bytes even when insertions or
  // deletions before it shifted its index. New lines inherit the local line ending.
  const out: string[] = [];
  let prevEol = '';
  const emit = (line: string, source: number) => {
    out.push(prevEol, line);
    prevEol = endings[source] || endings[source - 1] || eol;
  };
  cursor = 0;
  for (const r of replacements) {
    for (; cursor < r.start; cursor++) emit(lines[cursor], cursor);
    let added = 0;
    const changesUntil = (newEnd: number, oldEnd: number) => {
      for (; added < newEnd; added++, cursor++) emit(r.lines[added], Math.min(cursor, oldEnd - 1));
      cursor = oldEnd;
    };
    for (const [oldIndex, newIndex] of r.context ?? []) {
      if (oldIndex >= r.count) break; // The optional trailing blank matched EOF.
      changesUntil(newIndex, r.start + oldIndex);
      emit(lines[cursor], cursor);
      added++;
      cursor++;
    }
    changesUntil(r.lines.length, r.start + r.count);
  }
  for (; cursor < lines.length; cursor++) emit(lines[cursor], cursor);
  return bom + out.join('') + (hadFinalNewline || !original ? prevEol : '');
}
