// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// How a tool call of another harness is shown: kind, one-line title, diffs and todo lists.
// Claude Code names go through the live Claude mapper and Codex commands through the live Codex
// mapper, so imported rows look exactly like rows produced by those engines.

import path from 'node:path';
import { structuredPatch } from 'diff';
import type { FileDiff, TodoEntry, ToolKind, ToolStatus } from '../../shared/types.ts';
import { describeTool as describeClaudeTool } from '../engines/claude/mapper.ts';
import { displayCommand, legacyFileDiffs, patchTitle } from '../engines/codex/mapper.ts';
import { makeDiff } from '../engines/native/tools/core.ts';
import { parsePatch } from '../engines/native/tools/patch.ts';
import { oneLine, toPosix } from '../util.ts';

export { displayCommand, patchTitle };

export interface Described {
  kind: ToolKind;
  title: string;
  source?: string;
  diffs?: FileDiff[];
  todos?: TodoEntry[];
  explanation?: string;
}

export function relPath(cwd: string | undefined, p: unknown): string {
  if (typeof p !== 'string' || !p) return '';
  if (!cwd) return toPosix(p);
  try {
    const abs = path.resolve(cwd, p);
    const r = path.relative(cwd, abs);
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? toPosix(r) : toPosix(abs);
  } catch {
    return p;
  }
}

const text = (v: unknown, max = 400): string => (typeof v === 'string' ? oneLine(v, max) : '');

/** `[shell, -lc, script]` → script; other arrays are joined; strings lose their shell wrapper. */
export function commandText(v: unknown): string {
  if (typeof v === 'string') return displayCommand(v);
  if (Array.isArray(v)) {
    const parts = v.filter((x): x is string => typeof x === 'string');
    if (parts.length === 3 && /(^|[\\/])(ba|z|da|fi)?sh(\.exe)?$/i.test(parts[0]) && /^-l?c$/.test(parts[1])) return parts[2];
    if (parts.length >= 3 && /(powershell|pwsh)(\.exe)?$/i.test(parts[0])) {
      const i = parts.findIndex((p) => /^-Command$/i.test(p));
      if (i >= 0 && i + 1 < parts.length) return parts.slice(i + 1).join(' ');
    }
    if (parts.length === 3 && /cmd(\.exe)?$/i.test(parts[0]) && /^\/c$/i.test(parts[1])) return parts[2];
    return displayCommand(parts.map((p) => (/\s/.test(p) ? JSON.stringify(p) : p)).join(' '));
  }
  return '';
}

const TODO_STATUS: Record<string, TodoEntry['status']> = {
  pending: 'pending',
  todo: 'pending',
  not_started: 'pending',
  open: 'pending',
  in_progress: 'in_progress',
  inprogress: 'in_progress',
  'in-progress': 'in_progress',
  'in progress': 'in_progress',
  active: 'in_progress',
  doing: 'in_progress',
  running: 'in_progress',
  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  finished: 'completed',
  cancelled: 'completed',
  canceled: 'completed',
};

/** Todo / plan entries of any harness (`content`, `text`, `title`, `step`, `description`). */
export function parseTodos(list: unknown): TodoEntry[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((t: any) => {
      if (typeof t === 'string') return { text: t.trim(), status: 'pending' as const };
      const label = String(t?.content ?? t?.text ?? t?.title ?? t?.step ?? t?.description ?? t?.activeForm ?? '').trim();
      return { text: label, status: TODO_STATUS[String(t?.status ?? '').toLowerCase()] ?? 'pending' };
    })
    .filter((t) => t.text);
}

// ───────────── diffs ─────────────

/** Unified diff of an apply_patch body, per file, from the patch alone (the files are not read). */
export function patchDiffs(patch: string): FileDiff[] {
  let ops;
  try {
    ops = parsePatch(patch);
  } catch {
    return [];
  }
  const out: FileDiff[] = [];
  for (const op of ops) {
    if (op.type === 'add') out.push(makeDiff(op.path, null, op.content, 'add'));
    else if (op.type === 'delete') out.push({ path: op.path, kind: 'delete', diff: `--- ${op.path}\n+++ /dev/null\n`, added: 0, removed: 0 });
    else {
      const target = op.moveTo ?? op.path;
      const lines = [`--- ${op.path}`, `+++ ${target}`];
      let added = 0;
      let removed = 0;
      let offset = 1;
      for (const c of op.chunks) {
        const before = c.oldLines.length ? `${c.oldLines.join('\n')}\n` : '';
        const after = c.newLines.length ? `${c.newLines.join('\n')}\n` : '';
        const sp = structuredPatch(op.path, target, before, after, '', '', { context: 3 });
        for (const h of sp.hunks) {
          const os = h.oldStart + offset - 1;
          const ns = h.newStart + offset - 1;
          lines.push(`@@ -${os},${h.oldLines} +${ns},${h.newLines} @@${c.anchor ? ` ${c.anchor}` : ''}`);
          for (const l of h.lines) {
            if (l.startsWith('\\')) continue;
            lines.push(l);
            if (l.startsWith('+')) added++;
            else if (l.startsWith('-')) removed++;
          }
        }
        offset += Math.max(c.oldLines.length, 1) + 1;
      }
      let diff = lines.join('\n') + '\n';
      if (diff.length > 120_000) diff = diff.slice(0, 120_000) + '\n…(diff truncated)';
      out.push({ path: target, kind: op.moveTo ? 'move' : 'update', movedFrom: op.moveTo ? op.path : undefined, diff, added, removed });
    }
  }
  return out;
}

/** Codex `FileChange.changes` (path → add / delete / update) as file diffs. */
export function changeDiffs(changes: unknown): FileDiff[] {
  if (!changes || typeof changes !== 'object') return [];
  const norm: Record<string, any> = {};
  for (const [file, c] of Object.entries(changes as Record<string, any>)) {
    if (!c || typeof c !== 'object') continue;
    const type = c.type === 'add' || c.type === 'delete' ? c.type : 'update';
    if (type === 'update') norm[file] = { type, unified_diff: String(c.unified_diff ?? c.diff ?? ''), move_path: c.move_path || null };
    else norm[file] = { type, content: String(c.content ?? '') };
  }
  try {
    return legacyFileDiffs(norm);
  } catch {
    return [];
  }
}

const withNl = (s: string): string => (s.endsWith('\n') ? s : `${s}\n`);

/** Diff of one or several search/replace edits (only the edited snippets are known). */
export function editDiff(file: string, edits: { old: string; new: string }[]): FileDiff | undefined {
  const usable = edits.filter((e) => typeof e.old === 'string' && typeof e.new === 'string');
  if (!usable.length) return undefined;
  if (usable.length === 1) return makeDiff(file, withNl(usable[0].old), withNl(usable[0].new), 'update');
  const parts = usable.map((e) => makeDiff(file, withNl(e.old), withNl(e.new), 'update'));
  const body = parts.map((p) => p.diff.split('\n').filter((l) => !l.startsWith('--- ') && !l.startsWith('+++ ')).join('\n')).join('\n');
  return { path: file, kind: 'update', diff: `--- ${file}\n+++ ${file}\n${body.replace(/\n+$/, '')}\n`, added: parts.reduce((n, p) => n + p.added, 0), removed: parts.reduce((n, p) => n + p.removed, 0) };
}

/** Unified diff text as a FileDiff (Gemini `resultDisplay.fileDiff`). */
export function unifiedToDiff(file: string, diff: string, kind: FileDiff['kind'] = 'update'): FileDiff {
  let added = 0;
  let removed = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  let d = /^(---|Index:|===)/m.test(diff) ? diff.replace(/^Index:.*\n=+\n/, '') : `--- ${file}\n+++ ${file}\n${diff}`;
  if (!d.endsWith('\n')) d += '\n';
  if (d.length > 120_000) d = d.slice(0, 120_000) + '\n…(diff truncated)';
  return { path: file, kind, diff: d, added, removed };
}

// ───────────── generic tool vocabulary ─────────────

const SHELL = new Set(['bash', 'shell', 'run_shell_command', 'pwsh', 'powsh', 'powershell', 'execute_command', 'exec_command', 'run_command', 'run_terminal_cmd', 'terminal', 'command', 'local_shell', 'bashexecution', 'shell_command', 'cmd']);
const READ = new Set(['read', 'readfile', 'read_file', 'view', 'read_many_files', 'readmediafile', 'read_image', 'view_file', 'cat']);
const EDIT = new Set(['edit', 'multiedit', 'strreplacefile', 'replace', 'str_replace_editor', 'str_replace', 'str_replace_based_edit_tool', 'apply_diff', 'edit_file', 'notebookedit', 'search_replace', 'multi_edit']);
const WRITE = new Set(['write', 'writefile', 'write_file', 'create', 'create_file', 'write_to_file']);
const PATCH = new Set(['apply_patch', 'patch', 'applypatch']);
const GLOB = new Set(['glob', 'find', 'find_files', 'file_search']);
const SEARCH = new Set(['grep', 'grep_search', 'search_file_content', 'search', 'codesearch', 'ast_grep_search', 'rg', 'ripgrep', 'search_files', 'codebase_search']);
const LIST = new Set(['ls', 'list', 'list_directory', 'list_dir', 'list_files']);
const FETCH = new Set(['webfetch', 'web_fetch', 'fetch', 'fetchurl', 'fetch_url', 'read_url', 'open_url']);
const WEB = new Set(['websearch', 'web_search', 'google_web_search', 'searchweb', 'search_web']);
const TODO = new Set(['todowrite', 'todo_write', 'write_todos', 'settodolist', 'todolist', 'update_plan', 'todoread', 'todo', 'update_todos']);
const TASK = new Set(['task', 'agent', 'subagent', 'spawn_agent', 'delegate', 'dispatch_agent', 'new_task', 'send_message', 'followup_task', 'wait_agent']);
const QUESTION = new Set(['question', 'askuserquestion', 'ask_user', 'ask_user_question', 'request_user_input', 'request_user_input_async', 'ask_followup_question']);

const pathArg = (a: Record<string, any>): unknown => a.file_path ?? a.filePath ?? a.path ?? a.absolute_path ?? a.notebook_path ?? a.target_file ?? a.filename ?? (Array.isArray(a.paths) ? a.paths[0] : undefined);

/** Edits of an edit-style call, whatever the harness calls the fields. */
function editsOf(a: Record<string, any>): { old: string; new: string }[] {
  const one = (e: any) => ({ old: e?.old_string ?? e?.oldString ?? e?.old_str ?? e?.oldText ?? e?.old ?? e?.search, new: e?.new_string ?? e?.newString ?? e?.new_str ?? e?.newText ?? e?.new ?? e?.replace });
  if (Array.isArray(a.edits)) return a.edits.map(one);
  if (Array.isArray(a.edit)) return a.edit.map(one);
  if (a.edit && typeof a.edit === 'object') return [one(a.edit)];
  const e = one(a);
  return e.old !== undefined || e.new !== undefined ? [e] : [];
}

function firstString(a: Record<string, any>): string {
  const first = a.command ?? a.cmd ?? a.file_path ?? a.filePath ?? a.path ?? a.pattern ?? a.url ?? a.query ?? a.description ?? a.prompt ?? a.message;
  if (typeof first === 'string') return oneLine(first, 400);
  const keys = Object.keys(a);
  return keys.length ? oneLine(JSON.stringify(a), 300) : '';
}

/** Kind, title, diffs and todos of a tool call of a harness without a dedicated vocabulary mapping. */
export function describeGeneric(name: string, args: Record<string, unknown> | undefined, cwd: string | undefined): Described {
  const a = (args ?? {}) as Record<string, any>;
  // MCP: `mcp__server__tool`, or Gemini's `server/tool`.
  const mcp = name.match(/^mcp__([^_].*?)__(.+)$/);
  if (mcp) return { kind: 'mcp', title: `${mcp[2]}${Object.keys(a).length ? ` ${oneLine(JSON.stringify(a), 240)}` : ''}`, source: mcp[1] };
  const key = name.toLowerCase();
  if (SHELL.has(key)) {
    const cmd = commandText(a.command ?? a.cmd ?? a.script ?? a.input);
    return { kind: 'shell', title: oneLine(cmd, 400) };
  }
  if (PATCH.has(key)) {
    const body = String(a.input ?? a.patchText ?? a.patch ?? a.diff ?? '');
    const diffs = patchDiffs(body);
    return { kind: 'patch', title: patchTitle(diffs, cwd ?? '') || 'apply_patch', diffs: diffs.length ? diffs : undefined };
  }
  if (READ.has(key)) return { kind: 'read', title: relPath(cwd, pathArg(a)) };
  if (WRITE.has(key)) {
    const file = pathArg(a);
    const content = a.content ?? a.contents ?? a.text ?? a.file_text;
    const diffs = typeof file === 'string' && typeof content === 'string' ? [makeDiff(file, null, content, 'update')] : undefined;
    return { kind: 'write', title: relPath(cwd, file), diffs };
  }
  if (EDIT.has(key)) {
    const file = pathArg(a);
    const d = typeof file === 'string' ? editDiff(file, editsOf(a)) : undefined;
    return { kind: 'edit', title: relPath(cwd, file), diffs: d ? [d] : undefined };
  }
  if (GLOB.has(key)) return { kind: 'glob', title: text(a.pattern ?? a.glob ?? a.query) };
  if (SEARCH.has(key)) return { kind: 'search', title: text(a.pattern ?? a.query ?? a.regex) };
  if (LIST.has(key)) return { kind: 'list', title: relPath(cwd, a.path ?? a.dir_path ?? a.directory) || '.' };
  if (FETCH.has(key)) return { kind: 'fetch', title: text(a.url) || (String(a.prompt ?? '').match(/https?:\/\/\S+/)?.[0] ?? text(a.prompt)) };
  if (WEB.has(key)) return { kind: 'web_search', title: text(a.query) || (Array.isArray(a.queries) ? oneLine(a.queries.join(' · '), 400) : '') };
  if (TODO.has(key)) {
    const todos = parseTodos(a.todos ?? a.plan ?? a.items ?? a.tasks);
    return { kind: 'todo', title: todos.find((t) => t.status === 'in_progress')?.text ?? (todos.length ? `${todos.length} tasks` : ''), todos: todos.length ? todos : undefined, explanation: typeof a.explanation === 'string' ? a.explanation : undefined };
  }
  if (TASK.has(key)) return { kind: 'task', title: text(a.description ?? a.task_name ?? a.prompt ?? a.message ?? a.name), source: typeof a.subagent_type === 'string' ? a.subagent_type : typeof a.agent === 'string' ? a.agent : undefined };
  if (QUESTION.has(key)) {
    const q = Array.isArray(a.questions) ? a.questions[0] : undefined;
    return { kind: 'question', title: text(q?.question ?? q?.header ?? q ?? a.question) };
  }
  if (name.includes('/') && !name.startsWith('/')) {
    const [server, ...rest] = name.split('/');
    return { kind: 'mcp', title: rest.join('/') || name, source: server };
  }
  return { kind: 'other', title: firstString(a) };
}

/** Claude Code calls: exactly what the live Claude Code mapper shows. */
export function describeClaude(name: string, input: unknown, cwd: string | undefined): Described {
  const d = describeClaudeTool(name, input, cwd ?? process.cwd());
  return { kind: d.kind, title: d.title, source: d.source };
}

/** Status of a finished tool row from an error flag and an exit code. */
export function statusOf(isError: boolean | undefined, exitCode?: number | null): ToolStatus {
  if (isError) return 'failed';
  if (typeof exitCode === 'number' && exitCode !== 0) return 'failed';
  return 'completed';
}

/** Strip the header Codex puts on tool output (`Exit code`, `Wall time`, `Output:`). */
export function stripOutputHeader(text: string): { body: string; exitCode?: number; durationMs?: number; failed?: boolean } {
  const legacy = text.trimStart().startsWith('{"output"') ? (() => {
    try {
      return JSON.parse(text) as { output?: string; metadata?: { exit_code?: number; duration_seconds?: number } };
    } catch {
      return undefined;
    }
  })() : undefined;
  if (legacy && typeof legacy.output === 'string') {
    return { body: legacy.output, exitCode: legacy.metadata?.exit_code, durationMs: typeof legacy.metadata?.duration_seconds === 'number' ? Math.round(legacy.metadata.duration_seconds * 1000) : undefined };
  }
  const lines = text.split('\n');
  let exitCode: number | undefined;
  let durationMs: number | undefined;
  let failed = false;
  for (let i = 0; i < Math.min(lines.length, 10); i++) {
    const line = lines[i].replace(/\r$/, '');
    if (line === 'Output:') return { body: lines.slice(i + 1).join('\n'), exitCode, durationMs, failed };
    let m: RegExpMatchArray | null;
    if ((m = line.match(/^Script (\w+)/))) {
      if (/fail|error/i.test(m[1])) failed = true;
    } else if ((m = line.match(/^Wall time:?\s*([\d.]+)\s*seconds?/))) durationMs = Math.round(Number(m[1]) * 1000);
    else if ((m = line.match(/^(?:Process exited with code|Exit code:)\s*(-?\d+)/))) exitCode = Number(m[1]);
    else if (!/^(Chunk ID:|Original token count:|Process running with session ID|Total output lines:)/.test(line)) break;
  }
  return { body: text };
}
