import path from 'node:path';
import type { TodoEntry, ToolKind, ToolProfile } from '../../../../shared/types.ts';
import { commandTitle, oneLine, toPosix } from '../../../util.ts';
import type { ToolSpec } from '../protocols/types.ts';
import * as core from './core.ts';
import type { BackgroundInfo, EditSpec, GrepArgs, ToolEnv, ToolResult } from './core.ts';
import { APPLY_PATCH_LARK } from './patch.ts';
import type { ShellInfo } from './shell.ts';

/** How the permission layer classifies a call. */
export type Access = 'read' | 'write' | 'shell' | 'network' | 'meta' | 'ask';

export interface AskQuestion {
  id: string;
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** A tool as one model family knows it, bound to the shared implementation. */
export interface ToolBinding {
  spec: ToolSpec;
  kind: ToolKind;
  access: Access;
  /** One-line summary for the transcript row. */
  title(args: any, env: Pick<ToolEnv, 'cwd'>): string;
  run?(env: ToolEnv, args: any): Promise<ToolResult> | ToolResult;
  /** Safe to execute concurrently with other parallel-safe calls. */
  parallel?: boolean;
  /** Files the call will modify (for permission checks). */
  writes?(args: any, env: Pick<ToolEnv, 'cwd'>): string[];
  /** Shell command line (for permission checks). */
  command?(args: any): string;
  /** Present on question tools: extracts what to ask the user. */
  questions?(args: any): AskQuestion[];
}

/*
 * Each vocabulary below reproduces the tool names and argument shapes of one vendor's own coding
 * agent (see `ToolProfile`), because models are tuned against exactly those. The descriptions are
 * our own. Required lists follow the vendor, except that purely advisory fields (a description of
 * a command, a prompt for a fetched page, an edit instruction) are accepted but never demanded.
 */

type Obj = Record<string, unknown>;
const S = (description: string, extra: Obj = {}) => ({ type: 'string', description, ...extra });
const N = (description: string) => ({ type: 'number', description });
const I = (description: string, extra: Obj = {}) => ({ type: 'integer', description, ...extra });
const B = (description: string) => ({ type: 'boolean', description });
const A = (description: string, items: Obj, extra: Obj = {}) => ({ type: 'array', description, items, ...extra });
const obj = (properties: Obj, required: string[]) => ({ type: 'object', properties, required, additionalProperties: false });
const item = (properties: Obj, required: string[]) => ({ type: 'object', properties, required });
const num = (v: unknown): number | undefined => (v === undefined || v === null || v === '' || Number.isNaN(Number(v)) ? undefined : Number(v));

function relTitle(env: Pick<ToolEnv, 'cwd'>, p: unknown): string {
  if (typeof p !== 'string' || !p) return '';
  try {
    const abs = core.resolvePath(env, p);
    const r = path.relative(env.cwd, abs);
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? toPosix(r) : toPosix(abs);
  } catch {
    return String(p);
  }
}

function safeResolve(env: Pick<ToolEnv, 'cwd'>, p: unknown): string[] {
  try {
    return [core.resolvePath(env, p)];
  } catch {
    return [];
  }
}

function patchPaths(patch: unknown): string[] {
  if (typeof patch !== 'string') return [];
  const out: string[] = [];
  for (const m of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) out.push(m[1].trim());
  return out;
}

const STATUS_MAP: Record<string, TodoEntry['status']> = {
  pending: 'pending',
  todo: 'pending',
  blocked: 'pending',
  in_progress: 'in_progress',
  'in progress': 'in_progress',
  inprogress: 'in_progress',
  active: 'in_progress',
  completed: 'completed',
  complete: 'completed',
  done: 'completed',
  cancelled: 'completed',
  canceled: 'completed',
};
const todoStatus = (s: unknown): TodoEntry['status'] => STATUS_MAP[String(s ?? '').toLowerCase()] ?? 'pending';

function osNote(sh: ShellInfo): string {
  const os = process.platform === 'win32' ? 'Windows' : process.platform === 'darwin' ? 'macOS' : 'Linux';
  const syntax = sh.kind === 'powershell' ? 'Use PowerShell syntax.' : sh.kind === 'cmd' ? 'Use cmd.exe syntax.' : process.platform === 'win32' ? 'Use POSIX shell syntax; Windows paths such as C:\\dir work when quoted, and /c/dir style paths are also accepted.' : 'Use POSIX shell syntax.';
  return `Commands run in ${sh.label} on ${os}. ${syntax}`;
}

const SHELL_GUIDE =
  'Each call starts a fresh, non-interactive shell in the working directory; `cd` does not persist between calls and stdin is closed, so programs that prompt will fail. Prefer the dedicated file and search tools over shell equivalents such as cat, sed or grep. Output longer than about 30,000 characters is truncated in the middle.';

/** Normalise the many question shapes (Claude, Kimi, dsh, Gemini, opencode, MiniMax…) for the UI. */
function askQuestions(raw: unknown): AskQuestion[] {
  const list = Array.isArray(raw) ? raw : [];
  return list
    .map((q: any, i: number) => {
      let options: AskQuestion['options'] = Array.isArray(q?.options)
        ? q.options.map((o: any) => (typeof o === 'string' ? { label: o } : { label: String(o?.label ?? ''), description: o?.description ? String(o.description) : undefined })).filter((o: any) => o.label)
        : undefined;
      if (!options?.length && q?.type === 'yesno') options = [{ label: 'Yes' }, { label: 'No' }];
      return {
        id: String(q?.id ?? `q${i + 1}`),
        question: String(q?.question ?? ''),
        header: q?.header ? String(q.header) : undefined,
        options: options?.length ? options : undefined,
        multiSelect: !!(q?.multiSelect ?? q?.multi_select ?? q?.multiple ?? q?.selectionMode === 'multiple'),
      };
    })
    .filter((q) => q.question);
}

const OPTION = (descRequired = false) => item({ label: S('Short answer text.'), description: S('What choosing this answer means.') }, descRequired ? ['label', 'description'] : ['label']);

/** Claude Code style `questions` array (also ZCode, CodeBuddy, Qoder, Grok Build, Qwen Code). */
function questionList(multiKey: string, opts: { id?: boolean; headerRequired?: boolean; optionsRequired?: boolean; extra?: Obj } = {}) {
  const props: Obj = {
    ...(opts.id ? { id: S('A short stable id for the question; answers refer to it.') } : {}),
    question: S('The full question, ending with a question mark.'),
    header: S('A very short label for the question (a few words).'),
    options: A('Two to four suggested answers. The user can always type their own instead.', OPTION()),
    [multiKey]: B('Allow choosing several options.'),
    ...(opts.extra ?? {}),
  };
  const req = [...(opts.id ? ['id'] : []), 'question', ...(opts.headerRequired ? ['header'] : []), ...(opts.optionsRequired ? ['options'] : [])];
  return A('One to four questions to put to the user.', item(props, req), { minItems: 1, maxItems: 4 });
}

const QUESTION_SCHEMA = questionList('multiSelect');

const ASK_DESC =
  'Asks the user one or more questions and waits for the answers. Use it only when you are blocked on a decision that is really the user’s to make and cannot be settled from the request, the code or a sensible default.';

// ───────────────────────────── building blocks ─────────────────────────────

interface ShellCall {
  command: unknown;
  cwd?: unknown;
  timeoutMs?: number;
  background?: boolean;
}

/** Replace the generic "started in the background" text with the vendor's own wording. */
function bgNote(res: ToolResult, note: (bg: BackgroundInfo) => string): ToolResult {
  if (!res.background) return res;
  const bg = res.background;
  return { ...res, output: note(bg) + (bg.initial ? `\nInitial output:\n${bg.initial}` : '') };
}

function shellTool(name: string, description: string, props: Obj, required: string[], map: (a: any) => ShellCall, note?: (bg: BackgroundInfo) => string): ToolBinding {
  return {
    kind: 'shell',
    access: 'shell',
    spec: { name, description, parameters: obj(props, required) },
    title: (a) => commandTitle(String(a.command ?? '')),
    command: (a) => String(a.command ?? ''),
    run: async (env, a) => {
      const c = map(a);
      const res = await core.shell(env, { command: c.command as string, cwd: typeof c.cwd === 'string' && c.cwd ? c.cwd : undefined, timeoutMs: c.timeoutMs, background: !!c.background });
      return note ? bgNote(res, note) : res;
    },
  };
}

interface ReadCall {
  offset?: number;
  limit?: number;
  endLine?: number;
  tail?: number;
  maxChars?: number;
}

function readTool(name: string, description: string, props: Obj, required: string[], pathKey: string, map: (a: any) => ReadCall = () => ({})): ToolBinding {
  return {
    kind: 'read',
    access: 'read',
    parallel: true,
    spec: { name, description, parameters: obj(props, required) },
    title: (a, env) => relTitle(env, a[pathKey]),
    run: async (env, a) => {
      const r = map(a);
      const res = await core.readFile(env, { path: a[pathKey], offset: r.offset, limit: r.limit, endLine: r.endLine, tail: r.tail });
      if (r.maxChars && res.output.length > r.maxChars) return { ...res, output: `${res.output.slice(0, r.maxChars)}\n[Output cut at ${r.maxChars} characters. Read a narrower range to see more.]` };
      return res;
    },
  };
}

function writeTool(name: string, description: string, props: Obj, required: string[], pathKey: string, contentKey: string, append?: (a: any) => boolean): ToolBinding {
  return {
    kind: 'write',
    access: 'write',
    spec: { name, description, parameters: obj(props, required) },
    title: (a, env) => relTitle(env, a[pathKey]),
    writes: (a, env) => safeResolve(env, a[pathKey]),
    run: (env, a) => core.writeFile(env, { path: a[pathKey], content: a[contentKey], append: append?.(a) }),
  };
}

function editTool(name: string, description: string, props: Obj, required: string[], pathKey: string, edits: (a: any) => EditSpec[], lenient = false): ToolBinding {
  return {
    kind: 'edit',
    access: 'write',
    spec: { name, description, parameters: obj(props, required) },
    title: (a, env) => relTitle(env, a[pathKey]),
    writes: (a, env) => safeResolve(env, a[pathKey]),
    run: (env, a) => core.editFile(env, { path: a[pathKey], edits: edits(a), lenient }),
  };
}

/** One literal replacement from the usual old/new/replace-all triple. */
const oneEdit =
  (oldKey: string, newKey: string, allKey: string) =>
  (a: any): EditSpec[] => [{ old: a[oldKey], new: a[newKey], all: !!a[allKey] }];

/** Apply an offset/limit window to a newline-separated result list. */
function page(res: ToolResult, offset?: unknown, limit?: unknown): ToolResult {
  const off = Math.max(0, Math.floor(num(offset) ?? 0));
  const lim = Math.max(0, Math.floor(num(limit) ?? 0));
  if ((!off && !lim) || /^No (files|matches) found/.test(res.output)) return res;
  const rows = res.output.split('\n').filter((l) => l && !l.startsWith('… '));
  const slice = rows.slice(off, lim ? off + lim : undefined);
  const more = rows.length - off - slice.length;
  return { ...res, output: (slice.join('\n') || 'No more results.') + (more > 0 ? `\n… ${more} more (raise the offset to see them)` : '') };
}

function globTool(name: string, description: string, props: Obj, required: string[], map: (a: any) => { pattern: unknown; path?: unknown; offset?: unknown; limit?: unknown }): ToolBinding {
  return {
    kind: 'glob',
    access: 'read',
    parallel: true,
    spec: { name, description, parameters: obj(props, required) },
    title: (a) => String(map(a).pattern ?? ''),
    run: async (env, a) => {
      const g = map(a);
      return page(await core.glob(env, { pattern: g.pattern as string, path: typeof g.path === 'string' && g.path ? g.path : undefined }), g.offset, g.limit);
    },
  };
}

function grepTool(name: string, description: string, props: Obj, required: string[], map: (a: any) => GrepArgs & { offset?: unknown }): ToolBinding {
  return {
    kind: 'search',
    access: 'read',
    parallel: true,
    spec: { name, description, parameters: obj(props, required) },
    title: (a) => String(a.pattern ?? ''),
    run: async (env, a) => {
      const { offset, ...g } = map(a);
      const off = Math.max(0, Math.floor(num(offset) ?? 0));
      const lim = Number(g.headLimit) > 0 ? Number(g.headLimit) : undefined;
      if (!off) return core.grep(env, { ...g, headLimit: lim });
      // Page after the search: fetch enough rows to cover the window, then cut it out.
      const res = await core.grep(env, { ...g, headLimit: Math.min(2000, off + (lim ?? (g.mode === 'content' ? 200 : 300))) });
      return page(res, off, lim);
    },
  };
}

function listTool(name: string, description: string, props: Obj, required: string[], pathKey: string, map: (a: any) => { limit?: unknown; ignore?: unknown } = () => ({})): ToolBinding {
  return {
    kind: 'list',
    access: 'read',
    parallel: true,
    spec: { name, description, parameters: obj(props, required) },
    title: (a, env) => relTitle(env, a[pathKey]) || '.',
    run: async (env, a) => {
      const res = await core.listDir(env, { path: typeof a[pathKey] === 'string' && a[pathKey] ? a[pathKey] : undefined });
      const { limit, ignore } = map(a);
      const pats = (Array.isArray(ignore) ? ignore : typeof ignore === 'string' && ignore ? [ignore] : []).map((p) => core.globToRegExp(String(p)));
      const lim = Math.floor(num(limit) ?? 0);
      if (!pats.length && !lim) return res;
      const [head, ...rows] = res.output.split('\n');
      let kept = rows.filter((r) => !r.startsWith('… ') && !pats.some((re) => re.test(r.replace(/\/$/, ''))));
      const more = lim && kept.length > lim ? kept.length - lim : 0;
      if (lim) kept = kept.slice(0, lim);
      return { output: `${head}\n${kept.join('\n') || '(empty)'}${more ? `\n… ${more} more entries` : ''}` };
    },
  };
}

/** The last list each thread wrote, for vocabularies whose todo tool can also read it back. */
const todoLists = new Map<string, TodoEntry[]>();

function todoTool(name: string, description: string, props: Obj, required: string[], entries: (a: any, prev: TodoEntry[], env: ToolEnv) => TodoEntry[] | undefined, explanation?: (a: any) => string | undefined): ToolBinding {
  return {
    kind: 'todo',
    access: 'meta',
    spec: { name, description, parameters: obj(props, required) },
    title: () => '',
    run: (env, a) => {
      const prev = todoLists.get(env.threadId) ?? [];
      const list = entries(a, prev, env);
      if (!list) {
        if (!prev.length) return { output: 'The todo list is empty.' };
        return { output: prev.map((t) => `- [${t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '~' : ' '}] ${t.text}`).join('\n') };
      }
      const res = core.todoWrite(env, { todos: list, explanation: explanation?.(a) });
      if (res.todos) todoLists.set(env.threadId, res.todos);
      return res;
    },
  };
}

function fetchBinding(name: string, description: string, props: Obj, required: string[], url: (a: any) => unknown): ToolBinding {
  return {
    kind: 'fetch',
    access: 'network',
    parallel: true,
    spec: { name, description, parameters: obj(props, required) },
    title: (a) => String(url(a) ?? ''),
    run: (env, a) => core.webFetch(env, { url: url(a) as string }),
  };
}

const FETCH_DESC = 'Fetches a web page or text resource and returns its readable content (HTML is converted to text). Use it for documentation and other pages whose URL you know.';

function fetchTool(name: string, withPrompt = false): ToolBinding {
  const props: Obj = { url: S('The URL to fetch (http or https).') };
  if (withPrompt) props.prompt = S('What you want to find out from the page.');
  return fetchBinding(name, FETCH_DESC, props, ['url'], (a) => a.url);
}

function askBinding(name: string, description: string, props: Obj, required: string[], extract: (a: any) => AskQuestion[]): ToolBinding {
  return {
    kind: 'question',
    access: 'ask',
    spec: { name, description, parameters: obj(props, required) },
    title: (a) => oneLine(String(extract(a)[0]?.question ?? '')),
    questions: extract,
  };
}

function askTool(name: string, schema: Obj = QUESTION_SCHEMA): ToolBinding {
  return askBinding(name, ASK_DESC, { questions: schema }, ['questions'], (a) => askQuestions(a.questions));
}

function jobOutputTool(name: string, description: string, props: Obj, required: string[], map: (a: any) => { ids: unknown[]; waitMs?: number; tail?: number }): ToolBinding {
  return {
    kind: 'shell',
    access: 'meta',
    parallel: true,
    spec: { name, description, parameters: obj(props, required) },
    title: (a) => map(a).ids.map(String).join(', '),
    run: async (env, a) => {
      const { ids, waitMs, tail } = map(a);
      const list = ids.filter((x) => x !== undefined && x !== null && String(x).trim());
      if (!list.length) throw new core.ToolError('Give the id of a background command.');
      const parts = await Promise.all(list.map((id) => core.jobOutput(env, { id: String(id), waitMs, tailLines: tail })));
      if (parts.length === 1) return parts[0];
      return { output: parts.map((p) => p.output).join('\n\n') };
    },
  };
}

function jobStopTool(name: string, description: string, props: Obj, required: string[], id: (a: any) => unknown): ToolBinding {
  return {
    kind: 'shell',
    access: 'meta',
    spec: { name, description, parameters: obj(props, required) },
    title: (a) => String(id(a) ?? ''),
    run: (env, a) => {
      const v = id(a);
      if (v === undefined || v === null || !String(v).trim()) throw new core.ToolError('Give the id of the background command to stop.');
      return core.jobStop(env, { id: String(v) });
    },
  };
}

function jobListTool(name: string, props: Obj = {}, filter?: (a: any) => { activeOnly?: boolean; limit?: number }): ToolBinding {
  return {
    kind: 'shell',
    access: 'meta',
    parallel: true,
    spec: { name, description: 'Lists the background commands started in this conversation with their ids and whether they are still running.', parameters: obj(props, []) },
    title: () => '',
    run: (env, a) => {
      const res = core.jobList(env);
      const f = filter?.(a ?? {});
      if (!f || res.output.startsWith('(')) return res;
      let rows = res.output.split('\n');
      if (f.activeOnly) rows = rows.filter((r) => /: running — /.test(r));
      if (f.limit && f.limit > 0) rows = rows.slice(0, f.limit);
      return { output: rows.join('\n') || '(no running background tasks)' };
    },
  };
}

/** Generic output/stop pair used by the vocabularies that never had one of their own. */
function jobTools(outName: string, stopName: string, outParam: string, stopParam = outParam): ToolBinding[] {
  return [
    jobOutputTool(outName, 'Returns the output a background command has produced since the last check, and whether it is still running.', { [outParam]: S('The id returned when the background command was started.') }, [outParam], (a) => ({ ids: [a[outParam]] })),
    jobStopTool(stopName, 'Stops a background command.', { [stopParam]: S('The id of the background command to stop.') }, [stopParam], (a) => a[stopParam]),
  ];
}

function patchTool(name: string, param: string, freeform: boolean): ToolBinding {
  return {
    kind: 'patch',
    access: 'write',
    spec: {
      name,
      description:
        'Edits files with a patch. The input is a patch envelope, not JSON:\n*** Begin Patch\n*** Add File: <path>      — every following line starts with +\n*** Delete File: <path>\n*** Update File: <path>   — optionally followed by *** Move to: <new path>\n@@ <optional anchor line such as a function signature>\n context lines start with a space, removed lines with -, added lines with +\n*** End Patch\nKeep about three lines of context around each change so the hunk can be located, and use relative paths. Several files can be changed in one patch.',
      parameters: obj({ [param]: S('The complete patch text, from `*** Begin Patch` to `*** End Patch`.') }, [param]),
      freeform: freeform ? { syntax: 'lark', definition: APPLY_PATCH_LARK } : undefined,
    },
    title: (a, env) => patchPaths(a[param]).map((p) => relTitle(env, p)).join(', ') || name,
    writes: (a, env) => patchPaths(a[param]).flatMap((p) => safeResolve(env, p)),
    run: (env, a) => core.applyPatch(env, { patch: a[param] }),
  };
}

const READ_DESC = 'Reads a text file and returns its content with line numbers. Up to 2000 lines are returned per call; read further with an offset. Image files are attached so you can view them.';
const WRITE_DESC = 'Writes a file, creating it (and missing parent directories) or replacing its entire content. Prefer the edit tool for changing part of an existing file.';
const EDIT_DESC = 'Replaces text in an existing file. The old text must match the file exactly, including indentation, and must occur once unless every occurrence is to be replaced. Read the file first so the text you replace is current.';
const GLOB_DESC = 'Finds files whose paths match a glob pattern such as "**/*.ts" or "src/**/*.test.js", most recently modified first. A pattern without "/" matches file names at any depth.';
const GREP_DESC = 'Searches file contents with a regular expression (ripgrep syntax) and returns matching lines as path:line:text.';
const LIST_DESC = 'Lists the files and subdirectories directly inside a directory; directories end with "/".';
const TODO_DESC = 'Records the task list for multi-step work and shows the user your progress. Send the whole list each time, keep one item in progress, and mark items done as soon as they are finished. Skip it for simple tasks.';

// ───────────────────────────── Codex ─────────────────────────────

function codexTools(sh: ShellInfo, freeform: boolean): ToolBinding[] {
  return [
    shellTool(
      'shell_command',
      `Runs a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE} Set \`workdir\` instead of using \`cd\`.`,
      {
        command: S('The command line to run.'),
        workdir: S('Directory to run in. Defaults to the session working directory.'),
        timeout_ms: N('Maximum run time in milliseconds (default 120000).'),
        background: B('Start the command and return immediately; read its output later with `job_output`. Use for servers and watchers.'),
      },
      ['command'],
      (a) => ({ command: a.command, cwd: a.workdir, timeoutMs: num(a.timeout_ms), background: a.background }),
    ),
    patchTool('apply_patch', 'input', freeform),
    {
      kind: 'todo',
      access: 'meta',
      spec: {
        name: 'update_plan',
        description: 'Records or updates the step-by-step plan for the task. Keep exactly one step in_progress while working, and mark steps completed as soon as they are done. Skip it for simple one-step tasks.',
        parameters: obj(
          {
            explanation: S('Optional note about why the plan changed.'),
            plan: { type: 'array', description: 'The full list of steps.', items: { type: 'object', properties: { step: S('Short description of the step.'), status: S('pending, in_progress or completed', { enum: ['pending', 'in_progress', 'completed'] }) }, required: ['step', 'status'] } },
          },
          ['plan'],
        ),
      },
      title: () => '',
      run: (env, a) => core.todoWrite(env, { todos: (a.plan ?? []).map((p: any) => ({ text: p.step, status: todoStatus(p.status) })), explanation: a.explanation }),
    },
    {
      kind: 'image',
      access: 'read',
      parallel: true,
      spec: { name: 'view_image', description: 'Attaches a local image file (PNG, JPEG, GIF or WebP) so you can look at it.', parameters: obj({ path: S('Path of the image file.') }, ['path']) },
      title: (a, env) => relTitle(env, a.path),
      run: (env, a) => core.readFile(env, { path: a.path }),
    },
    ...jobTools('job_output', 'job_stop', 'id'),
    fetchTool('web_fetch'),
    askBinding(
      'request_user_input',
      `${ASK_DESC} Offer two or three concrete options per question; the user can also answer in their own words.`,
      {
        questions: A(
          'One to three questions.',
          item({ id: S('A short snake_case id for the question.'), header: S('A very short label (a few words).'), question: S('The question, in one sentence.'), options: A('Two or three suggested answers, the recommended one first.', OPTION(true)) }, ['id', 'header', 'question', 'options']),
          { minItems: 1, maxItems: 3 },
        ),
      },
      ['questions'],
      (a) => askQuestions(a.questions),
    ),
  ];
}

// ───────────────────── Claude Code and its relatives ─────────────────────

/**
 * Claude Code. ZCode (Zhipu, `glm`) and CodeBuddy Code (Tencent, `hunyuan`) present the same
 * vocabulary to their own models; the variants carry their measured differences: ZCode's todo
 * items have a priority and its Edit forgives whitespace slips, CodeBuddy keeps the `LS` tool.
 */
function claudeTools(sh: ShellInfo, variant: 'claude' | 'glm' | 'hunyuan' = 'claude'): ToolBinding[] {
  const todoItem: Obj = { content: S('What needs to be done, in the imperative.'), status: S('pending, in_progress or completed', { enum: ['pending', 'in_progress', 'completed'] }) };
  if (variant === 'glm') todoItem.priority = S('high, medium or low', { enum: ['high', 'medium', 'low'] });
  else todoItem.activeForm = S('Present-continuous form shown while the task is running.');
  const tools: ToolBinding[] = [
    shellTool(
      'Bash',
      `Executes a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE}`,
      {
        command: S('The command to execute.'),
        timeout: N('Optional timeout in milliseconds (default 120000, maximum 600000).'),
        description: S('A short, plain description of what the command does.'),
        run_in_background: B('Run the command in the background and return immediately; check on it with TaskOutput or by reading its output file.'),
      },
      ['command'],
      (a) => ({ command: a.command, timeoutMs: num(a.timeout), background: a.run_in_background }),
      (bg) => `Command running in background with ID: ${bg.jobId}.${bg.logFile ? ` Output is being written to: ${bg.logFile}.` : ''} Check on it with TaskOutput (or Read the output file) and stop it with TaskStop.`,
    ),
    readTool(
      'Read',
      'Reads a file from the local filesystem and returns its content with line numbers. Reads up to 2000 lines by default; use offset and limit for longer files. Image files are attached so you can view them.',
      { file_path: S('The absolute path of the file to read.'), offset: N('The line number to start reading from (1-based).'), limit: N('The number of lines to read.') },
      ['file_path'],
      'file_path',
      (a) => ({ offset: num(a.offset), limit: num(a.limit) }),
    ),
    editTool(
      'Edit',
      'Performs an exact string replacement in a file. `old_string` must match the file content exactly, including indentation, and must be unique unless `replace_all` is set. Read the file first so the text you replace is current.',
      { file_path: S('The absolute path of the file to modify.'), old_string: S('The text to replace.'), new_string: S('The text to replace it with.'), replace_all: B('Replace every occurrence (default false).') },
      ['file_path', 'old_string', 'new_string'],
      'file_path',
      oneEdit('old_string', 'new_string', 'replace_all'),
      variant === 'glm',
    ),
    writeTool(
      'Write',
      'Writes a file, creating it or replacing its entire content. Prefer Edit for changing part of an existing file.',
      { file_path: S('The absolute path of the file to write.'), content: S('The content to write.') },
      ['file_path', 'content'],
      'file_path',
      'content',
    ),
    globTool(
      'Glob',
      'Finds files by glob pattern (for example "**/*.ts" or "src/**/*.test.js"). Returns matching paths, most recently modified first.',
      { pattern: S('The glob pattern to match files against.'), path: S('The directory to search in. Defaults to the working directory.') },
      ['pattern'],
      (a) => ({ pattern: a.pattern, path: a.path }),
    ),
    grepTool(
      'Grep',
      'Searches file contents with a regular expression (ripgrep syntax). `output_mode` selects matching lines ("content"), file paths only ("files_with_matches", the default) or per-file counts ("count").',
      {
        pattern: S('The regular expression to search for.'),
        path: S('File or directory to search in. Defaults to the working directory.'),
        glob: S('Glob to filter files, e.g. "*.js" or "*.{ts,tsx}".'),
        output_mode: S('content, files_with_matches or count.', { enum: ['content', 'files_with_matches', 'count'] }),
        '-i': B('Case-insensitive search.'),
        '-n': B('Show line numbers (content mode).'),
        '-A': N('Lines of context after each match.'),
        '-B': N('Lines of context before each match.'),
        '-C': N('Lines of context around each match.'),
        head_limit: N('Limit the output to the first N lines or entries.'),
        offset: N('Skip the first N lines or entries (use with head_limit to page).'),
        type: S('File type to search, e.g. js, py, rust, go.'),
        multiline: B('Let patterns span lines.'),
      },
      ['pattern'],
      (a) => ({
        pattern: a.pattern,
        path: a.path,
        glob: a.glob,
        mode: a.output_mode === 'content' ? 'content' : a.output_mode === 'count' ? 'count' : 'files',
        ignoreCase: !!a['-i'],
        after: num(a['-A']),
        before: num(a['-B']),
        context: num(a['-C'] ?? a.context),
        headLimit: num(a.head_limit),
        offset: a.offset,
        type: a.type,
        multiline: !!a.multiline,
      }),
    ),
    todoTool(
      'TodoWrite',
      'Creates and maintains a structured task list for the current work. Use it for multi-step tasks; keep exactly one task in_progress and mark tasks completed as soon as they are finished.',
      { todos: A('The updated todo list.', item(todoItem, ['content', 'status'])) },
      ['todos'],
      (a) => (a.todos ?? []).map((t: any) => ({ text: t.content, status: todoStatus(t.status) })),
    ),
    fetchTool('WebFetch', true),
    jobOutputTool(
      'TaskOutput',
      'Returns the output of a background command started with Bash, and whether it is still running. By default it waits up to `timeout` milliseconds for the command to finish.',
      { task_id: S('The id of the background command.'), block: B('Wait for the command to finish before returning (default true).'), timeout: N('How long to wait, in milliseconds (default 30000).') },
      ['task_id'],
      (a) => ({ ids: [a.task_id], waitMs: a.block === false ? 0 : (num(a.timeout) ?? 30_000) }),
    ),
    jobStopTool('TaskStop', 'Stops a running background command.', { task_id: S('The id of the background command to stop.'), shell_id: S('Older name for task_id.') }, [], (a) => a.task_id ?? a.shell_id),
    askTool('AskUserQuestion'),
  ];
  if (variant === 'hunyuan') {
    tools.splice(
      5,
      0,
      listTool('LS', 'Lists the files and directories in a directory. Prefer Glob and Grep when you know what you are looking for.', { path: S('The absolute path of the directory to list.'), ignore: A('Glob patterns of names to leave out.', { type: 'string' }) }, ['path'], 'path', (a) => ({ ignore: a.ignore })),
    );
  }
  return tools;
}

// ───────────────────── Gemini CLI and Qwen Code ─────────────────────

/** Gemini CLI. Qwen Code is a fork of it; the `qwen` variant carries Qwen Code's own changes. */
function geminiTools(sh: ShellInfo, variant: 'gemini' | 'qwen' = 'gemini'): ToolBinding[] {
  const qwen = variant === 'qwen';
  const shell = qwen
    ? shellTool(
        'run_shell_command',
        `Executes a shell command and returns its output and exit code. ${osNote(sh)} ${SHELL_GUIDE} Set \`is_background\` for servers and watchers.`,
        {
          command: S('The exact command to execute.'),
          is_background: B('Run in the background and return immediately. Its output goes to a file you can read; stop it with task_stop.'),
          timeout: I('Optional timeout in milliseconds (maximum 600000).', { minimum: 1, maximum: 600_000 }),
          description: S('Brief description of the command for the user.'),
          directory: S('Directory to run the command in. Defaults to the project root.'),
        },
        ['command'],
        (a) => ({ command: a.command, cwd: a.directory, timeoutMs: num(a.timeout), background: a.is_background }),
        (bg) => `Command is running in the background (task ${bg.jobId}${bg.pid ? `, PID ${bg.pid}` : ''}).${bg.logFile ? ` Its output is written to ${bg.logFile}; read that file with read_file to check on it.` : ''} Stop it with task_stop.`,
      )
    : (() => {
        const t = shellTool(
          'run_shell_command',
          `Executes a shell command and returns its output and exit code. ${osNote(sh)} ${SHELL_GUIDE} Set \`is_background\` for servers and watchers rather than backgrounding with \`&\`.`,
          {
            command: S('The exact command to execute.'),
            description: S('Brief description of the command for the user.'),
            dir_path: S('Directory to run the command in. Defaults to the working directory.'),
            is_background: B('Run in the background: the command starts, is watched for a moment for immediate errors, and keeps running.'),
            delay_ms: I('With is_background: how long to wait for initial output before returning, in milliseconds.'),
          },
          ['command'],
          (a) => ({ command: a.command, cwd: a.dir_path, background: a.is_background }),
          (bg) => `Command is running in background. PID: ${bg.pid ?? bg.jobId}. Read its output with read_background_output.`,
        );
        const run = t.run!;
        t.run = async (env, a) => {
          const res = await run(env, a);
          const delay = Math.min(num(a.delay_ms) ?? 0, 10_000);
          if (!res.background || delay <= 400) return res;
          await new Promise((r) => setTimeout(r, delay - 400));
          const more = (await core.jobOutput(env, { id: res.background.jobId })).output.replace(/^\[[^\]]*\]\n/, '');
          return more && more !== '(no new output)' ? { ...res, output: `${res.output}\n${more}` } : res;
        };
        return t;
      })();

  const read = qwen
    ? readTool('read_file', READ_DESC, { file_path: S('The absolute path of the file to read.'), offset: I('The 1-based line to start from.'), limit: I('The number of lines to read.') }, ['file_path'], 'file_path', (a) => ({ offset: num(a.offset), limit: num(a.limit) }))
    : readTool(
        'read_file',
        'Reads and returns the content of a file with line numbers. For long files, read a range with start_line and end_line. Image files are attached for viewing.',
        { file_path: S('The path of the file to read.'), start_line: I('First line to read (1-based).'), end_line: I('Last line to read (inclusive).') },
        ['file_path'],
        'file_path',
        (a) => ({ offset: num(a.start_line), endLine: num(a.end_line) }),
      );

  const edit = qwen
    ? editTool('edit', EDIT_DESC, { file_path: S('The absolute path of the file to modify.'), old_string: S('The exact text to replace.'), new_string: S('The text to replace it with.'), replace_all: B('Replace every occurrence of old_string.') }, ['file_path', 'old_string', 'new_string'], 'file_path', oneEdit('old_string', 'new_string', 'replace_all'))
    : editTool(
        'replace',
        'Replaces text within a file. `old_string` must match the existing text exactly, including whitespace and indentation, with enough surrounding context (about three lines) to be unique unless `allow_multiple` is true.',
        { file_path: S('The path of the file to modify.'), instruction: S('A clear description of the change being made.'), old_string: S('The exact text to replace.'), new_string: S('The text to replace it with.'), allow_multiple: B('Replace every occurrence of old_string.') },
        ['file_path', 'old_string', 'new_string'],
        'file_path',
        oneEdit('old_string', 'new_string', 'allow_multiple'),
      );

  const grep = qwen
    ? grepTool(
        'grep_search',
        GREP_DESC,
        { pattern: S('The regular expression to search for.'), path: S('File or directory to search. Defaults to the working directory.'), glob: S('Glob limiting which files are searched, e.g. "*.{ts,tsx}".'), limit: I('Maximum number of result lines.') },
        ['pattern'],
        (a) => ({ pattern: a.pattern, path: a.path, glob: a.glob, mode: 'content', headLimit: num(a.limit) }),
      )
    : grepTool(
        'grep_search',
        'Searches file contents for a regular expression and returns matching lines with file paths and line numbers.',
        {
          pattern: S('The regular expression to search for.'),
          dir_path: S('File or directory to search. Defaults to the working directory.'),
          include_pattern: S('Glob limiting which files are searched, e.g. "*.{ts,tsx}".'),
          names_only: B('Return only the paths of matching files.'),
          case_sensitive: B('Match case exactly (default false).'),
          fixed_strings: B('Treat the pattern as literal text.'),
          context: I('Lines of context around each match.'),
          before: I('Lines of context before each match.'),
          after: I('Lines of context after each match.'),
          total_max_matches: I('Maximum number of result lines.'),
        },
        ['pattern'],
        (a) => ({ pattern: a.pattern, path: a.dir_path, glob: a.include_pattern, mode: a.names_only ? 'files' : 'content', ignoreCase: !a.case_sensitive, fixed: !!a.fixed_strings, context: num(a.context), before: num(a.before), after: num(a.after), headLimit: num(a.total_max_matches) }),
      );

  const tools: ToolBinding[] = [
    shell,
    read,
    writeTool('write_file', 'Writes content to a file, creating it or replacing it entirely.', { file_path: S('The path of the file to write.'), content: S('The content to write.') }, ['file_path', 'content'], 'file_path', 'content'),
    edit,
    globTool('glob', 'Finds files matching a glob pattern, most recently modified first.', { pattern: S('The glob pattern, e.g. "src/**/*.ts".'), [qwen ? 'path' : 'dir_path']: S('Directory to search within. Defaults to the working directory.') }, ['pattern'], (a) => ({ pattern: a.pattern, path: qwen ? a.path : a.dir_path })),
    grep,
    listTool(
      'list_directory',
      LIST_DESC,
      { [qwen ? 'path' : 'dir_path']: S('The directory to list.'), ignore: A('Glob patterns of entries to leave out.', { type: 'string' }) },
      [qwen ? 'path' : 'dir_path'],
      qwen ? 'path' : 'dir_path',
      (a) => ({ ignore: a.ignore }),
    ),
    qwen
      ? todoTool(
          'todo_write',
          TODO_DESC,
          { todos: A('The complete, updated list.', item({ id: S('A stable id for the item.'), content: S('The task.'), status: S('pending, in_progress or completed', { enum: ['pending', 'in_progress', 'completed'] }) }, ['id', 'content', 'status'])) },
          ['todos'],
          (a) => (a.todos ?? []).map((t: any) => ({ text: t.content, status: todoStatus(t.status) })),
        )
      : todoTool(
          'write_todos',
          'Records the list of subtasks for a complex request and tracks their progress. Only one subtask may be in_progress at a time.',
          { todos: A('The complete, updated list.', item({ description: S('The subtask.'), status: S('pending, in_progress, completed, cancelled or blocked', { enum: ['pending', 'in_progress', 'completed', 'cancelled', 'blocked'] }) }, ['description', 'status'])) },
          ['todos'],
          (a) => (a.todos ?? []).map((t: any) => ({ text: t.description, status: todoStatus(t.status) })),
        ),
    qwen
      ? fetchBinding('web_fetch', FETCH_DESC, { url: S('The URL to fetch.'), prompt: S('What you want to learn from the page.'), format: S('auto, markdown, html or text.', { enum: ['auto', 'markdown', 'html', 'text'] }) }, ['url'], (a) => a.url)
      : {
          kind: 'fetch',
          access: 'network',
          parallel: true,
          spec: { name: 'web_fetch', description: 'Fetches the content of a web page. Put the URL (starting with http:// or https://) in the prompt, together with what you want to learn from it.', parameters: obj({ prompt: S('A prompt containing the URL to fetch and what to extract from it.') }, ['prompt']) },
          title: (a) => String(a.prompt ?? '').match(/https?:\/\/\S+/)?.[0] ?? oneLine(String(a.prompt ?? '')),
          run: (env, a) => {
            const url = String(a.prompt ?? '').match(/https?:\/\/[^\s"'<>)\]]+/)?.[0];
            if (!url) throw new core.ToolError('The prompt must contain a URL starting with http:// or https://.');
            return core.webFetch(env, { url });
          },
        },
  ];
  if (qwen) {
    tools.push(jobStopTool('task_stop', 'Stops a running background command.', { task_id: S('The id of the background task.') }, ['task_id'], (a) => a.task_id));
    tools.push(askTool('ask_user_question', questionList('multiSelect', { headerRequired: true, optionsRequired: true })));
  } else {
    tools.push(
      jobOutputTool(
        'read_background_output',
        'Reads the most recent output of a background shell process.',
        { pid: I('The PID reported when the command went to the background.'), lines: I('How many lines to read from the end of the output (default 100).', { minimum: 1 }), delay_ms: I('Wait this many milliseconds before reading.') },
        ['pid'],
        (a) => ({ ids: [a.pid], waitMs: Math.min(num(a.delay_ms) ?? 0, 60_000), tail: num(a.lines) ?? 100 }),
      ),
      jobListTool('list_background_processes'),
      askTool(
        'ask_user',
        A(
          'One to four questions to put to the user.',
          item(
            {
              question: S('The full question, ending with a question mark.'),
              header: S('A very short label for the question.'),
              type: S('choice (pick from options), text (free answer) or yesno.', { enum: ['choice', 'text', 'yesno'] }),
              options: A('For choice questions: two to four answers.', OPTION(true)),
              multiSelect: B('Allow choosing several options.'),
              placeholder: S('Hint text for a free-text answer.'),
            },
            ['question', 'header', 'type'],
          ),
          { minItems: 1, maxItems: 4 },
        ),
      ),
    );
  }
  return tools;
}

// ───────────────────── Kimi CLI 1.x and Kimi Code 2.x ─────────────────────

/** The Python Kimi CLI (1.x). */
function kimiTools(sh: ShellInfo): ToolBinding[] {
  return [
    shellTool(
      'Shell',
      `Executes a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE}`,
      { command: S('The command to execute.'), timeout: N('Timeout in seconds (default 120, maximum 1800).'), run_in_background: B('Run the command in the background and return immediately.'), description: S('A short description of what the command does.') },
      ['command'],
      (a) => ({ command: a.command, timeoutMs: num(a.timeout) ? num(a.timeout)! * 1000 : undefined, background: a.run_in_background }),
    ),
    readTool(
      'ReadFile',
      'Reads a text file and returns its content with line numbers. Up to 2000 lines are returned per call; use line_offset and n_lines to page through longer files. Image files are attached for viewing.',
      { path: S('The path of the file to read.'), line_offset: N('The line number to start from (1-based, default 1).'), n_lines: N('The number of lines to read.') },
      ['path'],
      'path',
      (a) => ({ offset: num(a.line_offset), limit: num(a.n_lines) }),
    ),
    writeTool(
      'WriteFile',
      'Writes content to a file. `overwrite` replaces the whole file (creating it if needed); `append` adds to the end.',
      { path: S('The path of the file to write.'), content: S('The content to write to the file.'), mode: S('overwrite (default) or append.', { enum: ['overwrite', 'append'] }) },
      ['path', 'content'],
      'path',
      'content',
      (a) => a.mode === 'append',
    ),
    editTool(
      'StrReplaceFile',
      'Replaces exact strings in a file. `edit` is one edit or a list of edits applied in order; each `old` must match the file exactly and be unique unless `replace_all` is true.',
      {
        path: S('The path of the file to edit.'),
        edit: {
          description: 'A single edit or a list of edits.',
          anyOf: [
            { type: 'object', properties: { old: S('The old string to replace. Can be multi-line.'), new: S('The new string. Can be multi-line.'), replace_all: B('Replace all occurrences.') }, required: ['old', 'new'] },
            { type: 'array', items: { type: 'object', properties: { old: S('The old string to replace.'), new: S('The new string.'), replace_all: B('Replace all occurrences.') }, required: ['old', 'new'] } },
          ],
        },
      },
      ['path', 'edit'],
      'path',
      (a) => (Array.isArray(a.edit) ? a.edit : a.edit ? [a.edit] : []).map((e: any) => ({ old: e.old, new: e.new, all: !!e.replace_all })),
    ),
    globTool('Glob', 'Finds files matching a glob pattern, most recently modified first.', { pattern: S('Glob pattern to match files.'), directory: S('Absolute path of the directory to search in. Defaults to the working directory.') }, ['pattern'], (a) => ({ pattern: a.pattern, path: a.directory })),
    grepTool(
      'Grep',
      'Searches file contents with a regular expression (ripgrep syntax). `output_mode` is "content", "files_with_matches" (default) or "count_matches".',
      {
        pattern: S('The regular expression to search for.'),
        path: S('File or directory to search in. Defaults to the working directory.'),
        glob: S('Glob to filter files, e.g. "*.py".'),
        output_mode: S('content, files_with_matches or count_matches.', { enum: ['content', 'files_with_matches', 'count_matches'] }),
        '-B': N('Lines of context before each match.'),
        '-A': N('Lines of context after each match.'),
        '-C': N('Lines of context around each match.'),
        '-n': B('Show line numbers.'),
        '-i': B('Case-insensitive search.'),
        type: S('File type to search, e.g. py, js, rust.'),
        head_limit: N('Limit output to the first N lines or entries.'),
        multiline: B('Let patterns span lines.'),
      },
      ['pattern'],
      (a) => ({ pattern: a.pattern, path: a.path, glob: a.glob, mode: a.output_mode === 'content' ? 'content' : /count/.test(String(a.output_mode)) ? 'count' : 'files', ignoreCase: !!a['-i'], before: num(a['-B']), after: num(a['-A']), context: num(a['-C']), headLimit: num(a.head_limit), type: a.type, multiline: !!a.multiline }),
    ),
    todoTool(
      'SetTodoList',
      'Sets the todo list for the current task, replacing the previous one. Use it to plan multi-step work and to report progress.',
      { todos: A('The updated todo list.', item({ title: S('The title of the todo.'), status: S('pending, in_progress or done', { enum: ['pending', 'in_progress', 'done'] }) }, ['title', 'status'])) },
      ['todos'],
      (a) => (a.todos ?? []).map((t: any) => ({ text: t.title, status: todoStatus(t.status) })),
    ),
    fetchTool('FetchURL'),
    ...jobTools('ShellOutput', 'ShellStop', 'id'),
    askTool('AskUser'),
  ];
}

/** Kimi Code 2.x, Moonshot's current agent (its tools follow Claude Code's names, with Kimi's own arguments). */
function kimiCodeTools(sh: ShellInfo): ToolBinding[] {
  return [
    shellTool(
      'Bash',
      `Executes a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE} The timeout is in seconds.`,
      {
        command: S('The command to execute.', { minLength: 1 }),
        cwd: S('Directory to run in (absolute, or relative to the working directory).'),
        timeout: I('Timeout in seconds (default 60; at most 300 in the foreground).', { minimum: 1 }),
        description: S('A short description of what the command does.'),
        run_in_background: B('Run as a background task and return its id immediately; check it with TaskOutput, stop it with TaskStop.'),
        disable_timeout: B('Let a background task run without a time limit.'),
      },
      ['command'],
      (a) => ({ command: a.command, cwd: a.cwd, timeoutMs: a.disable_timeout ? 30 * 60_000 : (num(a.timeout) ?? 60) * 1000, background: a.run_in_background }),
      (bg) => `Started background task ${bg.jobId}.${bg.logFile ? ` Output file: ${bg.logFile}.` : ''} Check it with TaskOutput and cancel it with TaskStop; continue with other work meanwhile.`,
    ),
    readTool(
      'Read',
      'Reads a text file with line numbers. `line_offset` is the 1-based first line, or a negative number to read that many lines from the end; `n_lines` limits how many lines come back (at most 2000). Image files are attached for viewing.',
      { path: S('Path of the file (absolute, or relative to the working directory).'), line_offset: I('First line to read (1-based), or negative to read from the end.'), n_lines: I('Number of lines to read.', { minimum: 1 }), max_chars: I('Cut the returned text at this many characters.', { minimum: 1 }) },
      ['path'],
      'path',
      (a) => {
        const off = num(a.line_offset);
        return off !== undefined && off < 0 ? { tail: -off, limit: num(a.n_lines), maxChars: num(a.max_chars) } : { offset: off, limit: num(a.n_lines), maxChars: num(a.max_chars) };
      },
    ),
    writeTool(
      'Write',
      'Writes a file. `mode` overwrite (default) replaces the whole file, creating it if needed; append adds to the end.',
      { path: S('Path of the file to write.'), content: S('The content to write.'), mode: S('overwrite or append.', { enum: ['overwrite', 'append'] }) },
      ['path', 'content'],
      'path',
      'content',
      (a) => a.mode === 'append',
    ),
    editTool(
      'Edit',
      'Replaces an exact string in a file. `old_string` must match the file exactly and occur once unless `replace_all` is true. Read the file first.',
      { path: S('Path of the file to edit.'), old_string: S('The exact text to replace (non-empty).', { minLength: 1 }), new_string: S('The replacement text.'), replace_all: B('Replace every occurrence.') },
      ['path', 'old_string', 'new_string'],
      'path',
      oneEdit('old_string', 'new_string', 'replace_all'),
    ),
    globTool(
      'Glob',
      `${GLOB_DESC} Results are files only; page with offset and head_limit.`,
      { pattern: S('Glob pattern to match files.'), path: S('Directory to search. Defaults to the working directory.'), head_limit: I('Maximum number of paths to return (default 100, 0 for no limit).', { minimum: 0 }), offset: I('Number of paths to skip.', { minimum: 0 }) },
      ['pattern'],
      (a) => ({ pattern: a.pattern, path: a.path, offset: a.offset, limit: a.head_limit ?? 100 }),
    ),
    grepTool(
      'Grep',
      'Searches file contents with a regular expression (ripgrep syntax). `output_mode` is "content", "files_with_matches" (default) or "count_matches".',
      {
        pattern: S('The regular expression to search for.'),
        path: S('File or directory to search. Defaults to the working directory.'),
        glob: S('Glob to filter files, e.g. "*.py".'),
        type: S('File type to search, e.g. py, js, rust.'),
        output_mode: S('content, files_with_matches or count_matches.', { enum: ['content', 'files_with_matches', 'count_matches'] }),
        '-i': B('Case-insensitive search.'),
        '-n': B('Show line numbers.'),
        '-A': I('Lines of context after each match.', { minimum: 0 }),
        '-B': I('Lines of context before each match.', { minimum: 0 }),
        '-C': I('Lines of context around each match.', { minimum: 0 }),
        head_limit: I('Limit output to the first N lines or entries (0 for no limit).', { minimum: 0 }),
        offset: I('Skip the first N lines or entries.', { minimum: 0 }),
        multiline: B('Let patterns span lines.'),
      },
      ['pattern'],
      (a) => ({ pattern: a.pattern, path: a.path, glob: a.glob, type: a.type, mode: a.output_mode === 'content' ? 'content' : /count/.test(String(a.output_mode)) ? 'count' : 'files', ignoreCase: !!a['-i'], before: num(a['-B']), after: num(a['-A']), context: num(a['-C']), headLimit: num(a.head_limit), offset: a.offset, multiline: !!a.multiline }),
    ),
    todoTool(
      'TodoList',
      'Replaces the todo list for the current work and shows it to the user; call it without `todos` to read the current list. Use it for multi-step tasks and keep it current.',
      { todos: A('The complete, updated list. Omit to read the current list.', item({ title: S('The task.', { minLength: 1 }), status: S('pending, in_progress or done', { enum: ['pending', 'in_progress', 'done'] }) }, ['title', 'status'])) },
      [],
      (a) => (Array.isArray(a.todos) ? a.todos.map((t: any) => ({ text: t.title, status: todoStatus(t.status) })) : undefined),
    ),
    fetchTool('FetchURL'),
    jobListTool('TaskList', { active_only: B('Only list tasks that are still running (default true).'), limit: I('Maximum number of tasks to list (default 20).', { minimum: 1, maximum: 100 }) }, (a) => ({ activeOnly: a.active_only !== false, limit: num(a.limit) ?? 20 })),
    jobOutputTool('TaskOutput', 'Returns the output a background task has produced since the last check and whether it is still running. It does not wait.', { task_id: S('The id of the background task.') }, ['task_id'], (a) => ({ ids: [a.task_id] })),
    jobStopTool('TaskStop', 'Cancels a running background task.', { task_id: S('The id of the background task.'), reason: S('A short reason, for the record.') }, ['task_id'], (a) => a.task_id),
    askTool('AskUserQuestion', questionList('multi_select', { optionsRequired: true })),
  ];
}

// ───────────────────── DeepSeek Harness (dsh) ─────────────────────

/** dsh: `bash` (or `pwsh` on PowerShell), lower-case file tools, `job_*` background control. */
function deepseekTools(sh: ShellInfo): ToolBinding[] {
  const pwsh = sh.kind === 'powershell';
  return [
    shellTool(
      pwsh ? 'pwsh' : 'bash',
      `Runs a ${pwsh ? 'PowerShell' : 'shell'} command and returns its output; a non-zero exit is reported with an [Exit code: N] marker. ${osNote(sh)} ${SHELL_GUIDE} Use \`workdir\` instead of \`cd\`.`,
      {
        command: S(`The ${pwsh ? 'PowerShell' : 'bash'} command to execute.`),
        description: S('A clear, 5-10 word description of what the command does, in active voice.'),
        timeoutMs: N('Timeout in milliseconds (default 120000).'),
        workdir: S('Working directory for this command; a relative path is resolved against the workspace.'),
        run_in_background: B('Run in the background and return a job id immediately (read it with job_output, stop it with job_kill). No timeout applies.'),
      },
      ['command'],
      (a) => ({ command: a.command, cwd: a.workdir, timeoutMs: num(a.timeoutMs), background: a.run_in_background }),
      (bg) => `Started background job ${bg.jobId}. Read its output with job_output (wait: true blocks until it ends) and stop it with job_kill.`,
    ),
    readTool('read', 'Reads a UTF-8 text file and returns line-numbered content. `offset` is the 1-based first line; `limit` defaults to 2000 lines. Image files are attached for viewing.', { file_path: S('Path to read.'), offset: N('1-based first line to return.'), limit: N('Maximum number of lines to return.') }, ['file_path'], 'file_path', (a) => ({ offset: num(a.offset), limit: num(a.limit) })),
    writeTool('write', 'Creates or fully replaces a UTF-8 text file. Read an existing file first and prefer edit for targeted changes.', { file_path: S('Path to write.'), content: S('Full text content to write.') }, ['file_path', 'content'], 'file_path', 'content'),
    editTool(
      'edit',
      'Edits an existing text file by replacing literal text. `old_string` must appear exactly once unless `replace_all` is true; use an empty `new_string` to delete the match.',
      { file_path: S('Path to edit.'), old_string: S('Literal text to replace. Must match exactly.'), new_string: S('Literal replacement text.'), replace_all: B('Replace all matches (default false).') },
      ['file_path', 'old_string', 'new_string'],
      'file_path',
      oneEdit('old_string', 'new_string', 'replace_all'),
    ),
    globTool('glob', `${GLOB_DESC} Returns files only, never directories.`, { pattern: S('Glob pattern to match file paths against.'), path: S('Directory to search in. Defaults to the workspace.') }, ['pattern'], (a) => ({ pattern: a.pattern, path: a.path })),
    grepTool('grep', `${GREP_DESC} Use read on a matched file for surrounding context.`, { pattern: S('Regular expression to search for (ripgrep syntax).'), path: S('File or directory to search. Defaults to the workspace.'), include: S('One glob limiting which files are searched, e.g. "*.{js,jsx}".') }, ['pattern'], (a) => ({ pattern: a.pattern, path: a.path, glob: a.include, mode: 'content' })),
    todoTool(
      'todo_write',
      TODO_DESC,
      { todos: A('The complete task list, replacing any previous list.', item({ content: S('What the task is, as a short imperative line.'), status: S('pending, in_progress or completed', { enum: ['pending', 'in_progress', 'completed'] }) }, ['content', 'status'])) },
      ['todos'],
      (a) => (a.todos ?? []).map((t: any) => ({ text: t.content, status: todoStatus(t.status) })),
    ),
    fetchBinding('web_fetch', 'Fetches the content of a specific HTTP(S) URL and returns it decoded to text. Cite the URL when you use its content.', { url: S('The HTTP(S) URL to fetch.') }, ['url'], (a) => a.url),
    jobOutputTool(
      'job_output',
      'Reads a background job: the output since the previous read, and its status. Does not block unless `wait` is true.',
      { job_id: S('Job id returned when the background work was started.'), wait: B('Block until the job ends or the timeout expires.'), timeout_ms: N('Maximum wait in milliseconds (with wait: true; default 60000).') },
      ['job_id'],
      (a) => ({ ids: [a.job_id], waitMs: a.wait ? (num(a.timeout_ms) ?? 60_000) : 0 }),
    ),
    jobListTool('job_list'),
    jobStopTool('job_kill', 'Cancels a running background job.', { job_id: S('Job id returned when the background work was started.'), reason: S('Optional short reason, for the record.') }, ['job_id'], (a) => a.job_id),
    askTool('ask_user_question', questionList('multi_select', { id: true })),
  ];
}

// ───────────────────── Grok Build (xAI) ─────────────────────

/**
 * The names and parameters the official `grok` CLI (@xai-official/grok 1.0.89) shows its model:
 * `run_terminal_command`, `read_file`, `write`, `search_replace`, `list_dir`, `glob`, `grep`,
 * `todo_write`, `web_fetch`, `get_command_or_subagent_output`, `kill_command_or_subagent`,
 * `ask_user_question` (and `spawn_subagent`, bound with the other sub-agent tools). Checked
 * against the tool table and the documentation embedded in that release.
 */
function grokTools(sh: ShellInfo): ToolBinding[] {
  return [
    shellTool(
      'run_terminal_command',
      `Runs a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE} Set \`block_until_ms\` to 0 (or \`is_background\`) to start servers and watchers in the background; a positive value is the longest the call may run before it is stopped.`,
      {
        command: S('The command to run.'),
        description: S('A short description of what the command does.'),
        is_background: B('Start the command in the background and return its task id.'),
        block_until_ms: I('0 runs the command in the background; otherwise the maximum time to wait for it, in milliseconds (default 120000).', { minimum: 0 }),
      },
      ['command'],
      (a) => {
        const block = num(a.block_until_ms);
        return { command: a.command, background: !!a.is_background || block === 0, timeoutMs: block && block > 0 ? block : undefined };
      },
      (bg) => `Started in the background with task_id ${bg.jobId}. Check it with get_command_or_subagent_output and stop it with kill_command_or_subagent.`,
    ),
    readTool('read_file', READ_DESC, { file_path: S('Path of the file to read.'), offset: I('1-based line to start from.'), limit: I('Number of lines to read.') }, ['file_path'], 'file_path', (a) => ({ offset: num(a.offset), limit: num(a.limit) })),
    writeTool('write', WRITE_DESC.replace('the edit tool', 'search_replace'), { file_path: S('Path of the file to write.'), content: S('The full content of the file.') }, ['file_path', 'content'], 'file_path', 'content'),
    editTool(
      'search_replace',
      'Makes a precise edit to a file: replaces `old_string` with `new_string`. `old_string` must match exactly, including indentation, and be unique unless `replace_all` is true. Read the file before editing it.',
      { file_path: S('Path of the file to edit.'), old_string: S('The exact text to replace.'), new_string: S('The replacement text.'), replace_all: B('Replace every occurrence.') },
      ['file_path', 'old_string', 'new_string'],
      'file_path',
      oneEdit('old_string', 'new_string', 'replace_all'),
    ),
    listTool('list_dir', LIST_DESC, { target_directory: S('The directory to list, absolute or relative to the working directory.') }, ['target_directory'], 'target_directory'),
    globTool(
      'glob',
      GLOB_DESC,
      { glob_pattern: S('The glob pattern to match file paths against, e.g. "**/*.ts".'), target_directory: S('Directory to search in. Defaults to the working directory.') },
      ['glob_pattern'],
      (a) => ({ pattern: a.glob_pattern, path: a.target_directory }),
    ),
    grepTool(
      'grep',
      'Regex search across the codebase (ripgrep). `output_mode` selects matching lines ("content"), matching file paths ("files_with_matches", the default) or per-file counts ("count").',
      {
        pattern: S('The regular expression to search for.'),
        path: S('File or directory to search. Defaults to the working directory.'),
        glob: S('Glob to filter files, e.g. "*.ts".'),
        type: S('File type to search, e.g. ts, py, rust.'),
        output_mode: S('content, files_with_matches or count.', { enum: ['content', 'files_with_matches', 'count'] }),
        '-i': B('Case-insensitive search.'),
        '-A': I('Lines of context after each match.'),
        '-B': I('Lines of context before each match.'),
        '-C': I('Lines of context around each match.'),
        head_limit: I('Limit the output to the first N lines or entries.'),
        multiline: B('Let patterns span lines.'),
      },
      ['pattern'],
      (a) => ({ pattern: a.pattern, path: a.path, glob: a.glob, type: a.type, mode: a.output_mode === 'content' ? 'content' : a.output_mode === 'count' ? 'count' : 'files', ignoreCase: !!a['-i'], after: num(a['-A']), before: num(a['-B']), context: num(a['-C']), headLimit: num(a.head_limit), multiline: !!a.multiline }),
    ),
    todoTool(
      'todo_write',
      `${TODO_DESC} With \`merge\` true, items are matched by id and updated in place.`,
      {
        todos: A('The task items.', item({ id: S('A stable id for the item.'), content: S('The task.'), status: S('pending, in_progress, completed or cancelled', { enum: ['pending', 'in_progress', 'completed', 'cancelled'] }) }, ['content', 'status'])),
        merge: B('Merge these items into the existing list by id instead of replacing it.'),
      },
      ['todos'],
      (a, prev, env) => {
        type Row = { id?: string; text: string; status: TodoEntry['status'] };
        const next: Row[] = (a.todos ?? []).map((t: any) => ({ id: t.id !== undefined && t.id !== null ? String(t.id) : undefined, text: String(t.content ?? ''), status: todoStatus(t.status) }));
        let rows = next;
        if (a.merge) {
          const ids = grokTodoIds.get(env.threadId) ?? [];
          rows = prev.map((t, i) => ({ id: ids[i], text: t.text, status: t.status }));
          for (const n of next) {
            const at = n.id ? rows.findIndex((m) => m.id === n.id) : -1;
            if (at >= 0) rows[at] = { id: n.id, text: n.text || rows[at].text, status: n.status };
            else rows.push(n);
          }
        }
        rows = rows.filter((r) => r.text.trim());
        grokTodoIds.set(env.threadId, rows.map((r) => r.id));
        return rows.map(({ text, status }) => ({ text, status }));
      },
    ),
    fetchBinding('web_fetch', 'Fetches a specific URL and returns its content as text.', { url: S('The URL to fetch (http or https).') }, ['url'], (a) => a.url),
    jobOutputTool(
      'get_command_or_subagent_output',
      'Returns the output and status of background commands. Without a timeout it returns a snapshot at once; with `timeout_ms` it waits until every listed command has finished or the time is up.',
      { task_ids: A('Ids of the background commands (one to twenty).', { type: 'string' }, { minItems: 1, maxItems: 20 }), timeout_ms: I('How long to wait for completion, in milliseconds (0 for a snapshot).', { minimum: 0 }) },
      ['task_ids'],
      (a) => ({ ids: Array.isArray(a.task_ids) ? a.task_ids : [a.task_ids], waitMs: num(a.timeout_ms) ?? 0 }),
    ),
    jobStopTool('kill_command_or_subagent', 'Terminates a running background command.', { task_id: S('The id of the background command.') }, ['task_id'], (a) => a.task_id),
    askTool('ask_user_question', questionList('multiSelect', { optionsRequired: true })),
  ];
}
/** Todo ids are Grok-specific; kept per thread beside the shared list so `merge` can match items. */
const grokTodoIds = new Map<string, (string | undefined)[]>();

// ───────────────────── MiMo Code (Xiaomi) ─────────────────────

/** MiMo Code, an opencode fork with Claude-style argument names. Its edit forgives whitespace slips. */
function mimoTools(sh: ShellInfo): ToolBinding[] {
  return [
    shellTool(
      'bash',
      `Runs a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE} Use \`workdir\` instead of \`cd\`. There is no background mode, so do not start servers or watchers that never exit.`,
      { command: S('The command to run.'), description: S('What the command does, in 5-10 words.'), timeout: N('Optional timeout in milliseconds (default 120000).'), workdir: S('Working directory for the command.') },
      ['command'],
      (a) => ({ command: a.command, cwd: a.workdir, timeoutMs: num(a.timeout) }),
    ),
    readTool('read', READ_DESC, { file_path: S('Path of the file to read.'), offset: N('1-based line to start from.'), limit: N('Number of lines to read (default 2000).') }, ['file_path'], 'file_path', (a) => ({ offset: num(a.offset), limit: num(a.limit) })),
    writeTool('write', WRITE_DESC, { file_path: S('Path of the file to write.'), content: S('The full content of the file.') }, ['file_path', 'content'], 'file_path', 'content'),
    editTool(
      'edit',
      `${EDIT_DESC} Small differences in indentation or trailing whitespace are tolerated when the match is still unambiguous.`,
      { file_path: S('Path of the file to modify.'), old_string: S('The text to replace.'), new_string: S('The replacement text (must differ from old_string).'), replace_all: B('Replace every occurrence (default false).') },
      ['file_path', 'old_string', 'new_string'],
      'file_path',
      oneEdit('old_string', 'new_string', 'replace_all'),
      true,
    ),
    patchTool('apply_patch', 'patchText', false),
    globTool('glob', GLOB_DESC, { pattern: S('The glob pattern to match files against.'), path: S('Directory to search in. Defaults to the working directory.') }, ['pattern'], (a) => ({ pattern: a.pattern, path: a.path })),
    grepTool('grep', GREP_DESC, { pattern: S('The regular expression to search for.'), path: S('Directory to search in. Defaults to the working directory.'), include: S('File pattern to include, e.g. "*.js" or "*.{ts,tsx}".') }, ['pattern'], (a) => ({ pattern: a.pattern, path: a.path, glob: a.include, mode: 'content' })),
    todoTool(
      'todowrite',
      TODO_DESC,
      { todos: A('The updated todo list.', item({ content: S('The task.'), status: S('pending, in_progress, completed or cancelled', { enum: ['pending', 'in_progress', 'completed', 'cancelled'] }) }, ['content', 'status'])) },
      ['todos'],
      (a) => (a.todos ?? []).map((t: any) => ({ text: t.content, status: todoStatus(t.status) })),
    ),
    fetchBinding('webfetch', FETCH_DESC, { url: S('The URL to fetch.'), format: S('text, markdown or html (default markdown).', { enum: ['text', 'markdown', 'html'] }), timeout: N('Optional timeout in seconds (max 120).') }, ['url'], (a) => a.url),
    askTool('question', questionList('multiple', { headerRequired: true, optionsRequired: true })),
  ];
}

// ───────────────────── MiniMax Code ─────────────────────

/** MiniMax Code: `path` for read/write, Claude-style `file_path` for edit, `task_*` background control. */
function minimaxTools(sh: ShellInfo): ToolBinding[] {
  return [
    shellTool(
      'bash',
      `Runs a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE} The timeout is in seconds.`,
      { command: S('The command to run.'), description: S('A short description of what the command does.'), timeout: N('Timeout in seconds (default 120).'), run_in_background: B('Start in the background and return a task id immediately; read it with task_output, stop it with task_stop.') },
      ['command'],
      (a) => ({ command: a.command, timeoutMs: num(a.timeout) ? num(a.timeout)! * 1000 : undefined, background: a.run_in_background }),
      (bg) => `Started background task ${bg.jobId}. Read its output with task_output (wait_ms to wait for it) and stop it with task_stop.`,
    ),
    readTool('read', READ_DESC, { path: S('Path of the file to read.'), offset: N('1-based line to start from.'), limit: N('Maximum number of lines to read.') }, ['path'], 'path', (a) => ({ offset: num(a.offset), limit: num(a.limit) })),
    writeTool('write', WRITE_DESC, { path: S('Path of the file to write.'), content: S('The content to write.') }, ['path', 'content'], 'path', 'content'),
    editTool(
      'edit',
      EDIT_DESC,
      { file_path: S('Path of the file to edit.'), old_string: S('The exact text to replace.'), new_string: S('The replacement text.'), replace_all: B('Replace every occurrence (default false).') },
      ['file_path', 'old_string', 'new_string'],
      'file_path',
      oneEdit('old_string', 'new_string', 'replace_all'),
    ),
    globTool('glob', GLOB_DESC, { pattern: S('The glob pattern.'), path: S('Directory to search. Defaults to the working directory.'), limit: N('Maximum number of results.') }, ['pattern'], (a) => ({ pattern: a.pattern, path: a.path, limit: a.limit })),
    grepTool(
      'grep',
      `${GREP_DESC} Always use it instead of running grep or rg in bash.`,
      { pattern: S('Regular expression, or literal text with literal: true.'), path: S('File or directory to search.'), glob: S('Glob limiting which files are searched.'), ignoreCase: B('Case-insensitive search.'), literal: B('Treat the pattern as literal text.'), context: N('Lines of context around each match.'), limit: N('Maximum number of matches.') },
      ['pattern'],
      (a) => ({ pattern: a.pattern, path: a.path, glob: a.glob, mode: 'content', ignoreCase: !!a.ignoreCase, fixed: !!a.literal, context: num(a.context), headLimit: num(a.limit) }),
    ),
    listTool('ls', LIST_DESC, { path: S('Directory to list. Defaults to the working directory.'), limit: N('Maximum number of entries.') }, [], 'path', (a) => ({ limit: a.limit })),
    todoTool(
      'todowrite',
      TODO_DESC,
      { todos: A('The updated todo list.', item({ content: S('The task.'), status: S('pending, in_progress or completed', { enum: ['pending', 'in_progress', 'completed'] }), priority: S('high, medium or low', { enum: ['high', 'medium', 'low'] }) }, ['content', 'status'])) },
      ['todos'],
      (a) => (a.todos ?? []).map((t: any) => ({ text: t.content, status: todoStatus(t.status) })),
    ),
    fetchBinding('web_fetch', FETCH_DESC, { url: S('The URL to fetch.'), prompt: S('What you want to learn from the page.') }, ['url'], (a) => a.url),
    jobOutputTool('task_output', 'Returns the new output of a background task and whether it is still running; `wait_ms` first waits that long for it to finish.', { task_id: S('The id of the background task.'), wait_ms: I('How long to wait for the task to finish, in milliseconds.', { minimum: 0 }) }, ['task_id'], (a) => ({ ids: [a.task_id], waitMs: num(a.wait_ms) ?? 0 })),
    jobStopTool('task_stop', 'Stops a running background task.', { task_id: S('The id of the background task.'), reason: S('A short reason, for the record.') }, ['task_id'], (a) => a.task_id),
    askBinding(
      'ask_user',
      `${ASK_DESC} Each step is one question with two to four options; the user can also answer in their own words.`,
      {
        title: S('Optional heading for the questionnaire.'),
        steps: A(
          'One to four questions.',
          item(
            {
              id: S('A short id for the question.'),
              header: S('A very short label.'),
              question: S('A specific, directly answerable question.'),
              description: S('Context the user needs to decide.'),
              options: A('Two to four answers.', item({ id: S('A short id for the option.'), label: S('Short answer text.'), description: S('What choosing it means.'), recommended: B('Mark the recommended answer.') }, ['label']), { minItems: 2, maxItems: 4 }),
              selectionMode: S('single or multiple.', { enum: ['single', 'multiple'] }),
            },
            ['question', 'options'],
          ),
          { minItems: 1, maxItems: 4 },
        ),
      },
      ['steps'],
      (a) => askQuestions(a.steps),
    ),
  ];
}

// ───────────────────── neutral default ─────────────────────

/** Plain lower-case snake_case vocabulary for families without a harness of their own. */
function plainTools(sh: ShellInfo): ToolBinding[] {
  const shellName = sh.kind === 'powershell' ? 'pwsh' : 'bash';
  return [
    shellTool(
      shellName,
      `Runs a shell command and returns its output. ${osNote(sh)} ${SHELL_GUIDE}`,
      { command: S('The command to run.'), timeout_ms: N('Maximum run time in milliseconds (default 120000).'), run_in_background: B('Start the command and return immediately; read its output later with job_output.'), description: S('A short description of what the command does.') },
      ['command'],
      (a) => ({ command: a.command, timeoutMs: num(a.timeout_ms), background: a.run_in_background }),
    ),
    readTool(
      'read',
      'Reads a text file and returns line-numbered content. `offset` is the 1-based first line; `limit` defaults to 2000 lines. Image files are attached for viewing.',
      { file_path: S('Path of the file to read.'), offset: N('1-based line number to start from.'), limit: N('Number of lines to read.') },
      ['file_path'],
      'file_path',
      (a) => ({ offset: num(a.offset), limit: num(a.limit) }),
    ),
    writeTool('write', 'Creates a file or fully replaces its content.', { file_path: S('Path of the file to write.'), content: S('The full new content.') }, ['file_path', 'content'], 'file_path', 'content'),
    editTool(
      'edit',
      'Replaces a literal string in a file. `old_string` must be non-empty, match exactly, and be unique unless `replace_all` is true.',
      { file_path: S('Path of the file to edit.'), old_string: S('The exact text to replace.'), new_string: S('The replacement text.'), replace_all: B('Replace every occurrence.') },
      ['file_path', 'old_string', 'new_string'],
      'file_path',
      oneEdit('old_string', 'new_string', 'replace_all'),
    ),
    globTool('glob', 'Finds files by glob pattern, one path per line, most recently modified first. A pattern without "/" matches the file name at any depth.', { pattern: S('The glob pattern.'), path: S('Directory to search. Defaults to the working directory.') }, ['pattern'], (a) => ({ pattern: a.pattern, path: a.path })),
    grepTool(
      'grep',
      'Searches file contents with a ripgrep regular expression and returns matching lines as file:line:text. Read the file for more context around a match.',
      { pattern: S('The regular expression.'), path: S('File or directory to search. Defaults to the working directory.'), include: S('One glob limiting the files searched, e.g. "*.{ts,tsx}".') },
      ['pattern'],
      (a) => ({ pattern: a.pattern, path: a.path, glob: a.include, mode: 'content' }),
    ),
    listTool('list', LIST_DESC, { path: S('Directory to list. Defaults to the working directory.') }, [], 'path'),
    todoTool(
      'todo_write',
      'Replaces the task list for the current work. Use it for multi-step tasks, keep one item in_progress, and mark items completed as you finish them.',
      { todos: A('The full updated list.', item({ content: S('The task.'), status: S('pending, in_progress or completed', { enum: ['pending', 'in_progress', 'completed'] }) }, ['content', 'status'])) },
      ['todos'],
      (a) => (a.todos ?? []).map((t: any) => ({ text: t.content, status: todoStatus(t.status) })),
    ),
    fetchTool('web_fetch'),
    ...jobTools('job_output', 'job_stop', 'id'),
    askTool('ask_user'),
  ];
}

// ───────────────────────────── entry points ─────────────────────────────

export interface ProfileOptions {
  shell: ShellInfo;
  /** The wire protocol can carry grammar-constrained free-form tools. */
  freeform: boolean;
  /** Plain conversation: no tools at all. */
  chatOnly?: boolean;
}

/** Every vocabulary `toolsFor` can produce. */
export const TOOL_PROFILES: readonly ToolProfile[] = ['codex', 'claude', 'gemini', 'qwen', 'kimi', 'kimi-code', 'deepseek', 'glm', 'grok', 'mimo', 'minimax', 'hunyuan', 'generic'];

export function toolsFor(profile: ToolProfile, opts: ProfileOptions): ToolBinding[] {
  if (opts.chatOnly) return [];
  switch (profile) {
    case 'codex':
      return codexTools(opts.shell, opts.freeform);
    case 'claude':
      return claudeTools(opts.shell);
    case 'glm':
      return claudeTools(opts.shell, 'glm');
    case 'hunyuan':
      return claudeTools(opts.shell, 'hunyuan');
    case 'gemini':
      return geminiTools(opts.shell);
    case 'qwen':
      return geminiTools(opts.shell, 'qwen');
    case 'kimi':
      return kimiTools(opts.shell);
    case 'kimi-code':
      return kimiCodeTools(opts.shell);
    case 'deepseek':
      return deepseekTools(opts.shell);
    case 'grok':
      return grokTools(opts.shell);
    case 'mimo':
      return mimoTools(opts.shell);
    case 'minimax':
      return minimaxTools(opts.shell);
    case 'generic':
    default:
      return plainTools(opts.shell);
  }
}

/** Check a call's arguments against the tool schema before running it, fixing harmless type slips. */
export function validateArgs(spec: ToolSpec, args: Record<string, unknown>): string | undefined {
  const schema = spec.parameters as { properties?: Record<string, { type?: string; items?: { type?: string } }>; required?: string[] };
  for (const r of schema.required ?? []) {
    if (args[r] === undefined || args[r] === null) return `Missing required parameter \`${r}\`.`;
  }
  for (const [k, v] of Object.entries(args)) {
    const def = schema.properties?.[k];
    if (!def?.type || v === undefined || v === null) continue;
    const t = Array.isArray(v) ? 'array' : typeof v;
    if ((def.type === 'number' || def.type === 'integer') && t === 'string' && String(v).trim() !== '' && !Number.isNaN(Number(v))) {
      args[k] = Number(v);
      continue;
    }
    if (def.type === 'boolean' && t === 'string' && /^(true|false)$/i.test(String(v))) {
      args[k] = /^true$/i.test(String(v));
      continue;
    }
    if (def.type === 'string' && (t === 'number' || t === 'boolean')) {
      args[k] = String(v);
      continue;
    }
    // Some models send arrays and objects as JSON text, or a single id where a list is expected.
    if ((def.type === 'array' || def.type === 'object') && t === 'string') {
      const s = String(v).trim();
      if (/^[[{]/.test(s)) {
        try {
          const parsed = JSON.parse(s);
          if ((def.type === 'array') === Array.isArray(parsed) && typeof parsed === 'object') {
            args[k] = parsed;
            continue;
          }
        } catch {
          /* fall through to the type error */
        }
      }
      if (def.type === 'array' && def.items?.type === 'string') {
        args[k] = [s];
        continue;
      }
    }
    if (def.type === 'integer' && t === 'number') continue;
    if (def.type !== t) return `Parameter \`${k}\` must be of type ${def.type}, got ${t}.`;
  }
  return undefined;
}
