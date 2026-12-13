import type { ApprovalDecision, ApprovalOption, ApprovalRequest, ModelInfo, PermissionMode, TodoEntry, ToolKind, ToolStatus } from '../../../shared/types.ts';
import { CLI_DEFAULT_MODEL } from '../../providers/registry.ts';
import { oneLine, truncateMiddle } from '../../util.ts';
import type {
  AcpConfigOption,
  AcpContentBlock,
  AcpLegacyModels,
  AcpModeState,
  AcpPermissionOption,
  AcpPlanEntry,
  AcpSelectOption,
  AcpToolCall,
  AcpToolContent,
} from './protocol.ts';

// Pure translations between ACP shapes and the transcript model. No I/O here.

export function toolKind(kind: string | null | undefined): ToolKind {
  switch (kind) {
    case 'read':
      return 'read';
    case 'edit':
    case 'move':
      return 'edit';
    case 'delete':
      return 'delete';
    case 'search':
      return 'search';
    case 'execute':
      return 'shell';
    case 'think':
      return 'think';
    case 'fetch':
      return 'fetch';
    default:
      return 'other';
  }
}

export function toolStatus(status: string | null | undefined): ToolStatus | undefined {
  switch (status) {
    case 'pending':
    case 'in_progress':
      return 'running';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    default:
      return undefined;
  }
}

/** What kind of approval card a tool call gets. */
export function approvalKind(kind: ToolKind): ApprovalRequest['kind'] {
  if (kind === 'shell') return 'command';
  if (kind === 'edit' || kind === 'delete' || kind === 'write' || kind === 'patch') return 'edit';
  if (kind === 'fetch' || kind === 'web_search') return 'network';
  return 'tool';
}

export function blockText(block: AcpContentBlock | null | undefined): string {
  if (!block || typeof block !== 'object') return '';
  switch (block.type) {
    case 'text':
      return block.text ?? '';
    case 'image':
      return block.uri ? `![image](${block.uri})` : '[image]';
    case 'audio':
      return '[audio]';
    case 'resource_link':
      return `[${block.title || block.name || block.uri}](${block.uri})`;
    case 'resource':
      return typeof block.resource?.text === 'string' ? block.resource.text : `[${block.resource?.uri ?? 'resource'}]`;
    default:
      return '';
  }
}

export interface ToolContentSummary {
  text: string;
  diffs: { path: string; oldText: string | null; newText: string }[];
  terminalIds: string[];
}

export function summarizeContent(content: AcpToolContent[] | null | undefined): ToolContentSummary {
  const out: ToolContentSummary = { text: '', diffs: [], terminalIds: [] };
  const parts: string[] = [];
  for (const c of content ?? []) {
    if (!c || typeof c !== 'object') continue;
    if (c.type === 'content') {
      const t = blockText(c.content);
      if (t) parts.push(t);
    } else if (c.type === 'diff') {
      if (typeof c.path === 'string' && typeof c.newText === 'string') out.diffs.push({ path: c.path, oldText: c.oldText ?? null, newText: c.newText });
    } else if (c.type === 'terminal') {
      if (typeof c.terminalId === 'string') out.terminalIds.push(c.terminalId);
    }
  }
  out.text = parts.join('\n');
  return out;
}

/** Render a tool's raw result when it sent no displayable content. */
export function rawOutputText(raw: unknown, hasDiff = false): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') {
    const o = raw as Record<string, unknown>;
    // Qwen repeats the diff in its result. Keep unrelated structured results,
    // including any extra fields returned alongside the change.
    if (hasDiff && typeof o.fileDiff === 'string' && Object.keys(o).every((k) => ['fileDiff', 'fileName', 'filePath', 'originalContent', 'newContent'].includes(k))) return '';
    for (const k of ['output', 'stdout', 'text', 'content', 'result', 'message', 'error']) {
      if (typeof o[k] === 'string' && (o[k] as string).trim()) return o[k] as string;
    }
  }
  try {
    return JSON.stringify(raw, null, 2);
  } catch {
    return String(raw);
  }
}

/** A one-line label for a tool call that came without a title. */
export function fallbackTitle(call: AcpToolCall): string {
  const input = call.rawInput;
  if (input && typeof input === 'object') {
    const o = input as Record<string, unknown>;
    for (const k of ['command', 'cmd', 'file_path', 'path', 'filePath', 'pattern', 'query', 'url', 'description']) {
      const v = o[k];
      if (typeof v === 'string' && v.trim()) return oneLine(v, 300);
      if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return oneLine(v.join(' '), 300);
    }
  }
  const loc = call.locations?.[0]?.path;
  if (loc) return loc;
  return call.name ?? '';
}

const PATH_KEYS = ['path', 'file_path', 'filePath', 'absolute_path', 'absolutePath', 'target_file', 'filename', 'file'];

/** File paths a tool call names: its locations first, then the usual input fields. */
export function callPaths(call: Pick<AcpToolCall, 'locations' | 'rawInput'>): string[] {
  const out: string[] = [];
  const add = (v: unknown) => {
    if (typeof v === 'string' && v.trim() && !out.includes(v.trim())) out.push(v.trim());
  };
  for (const l of call.locations ?? []) add(l?.path);
  const o = call.rawInput;
  if (o && typeof o === 'object') for (const k of PATH_KEYS) add((o as Record<string, unknown>)[k]);
  return out;
}

/** The command line of a shell call, when its input carries one. */
export function callCommand(rawInput: unknown): string | undefined {
  if (!rawInput || typeof rawInput !== 'object') return undefined;
  const o = rawInput as Record<string, unknown>;
  for (const k of ['command', 'cmd', 'script']) {
    const v = o[k];
    if (typeof v === 'string' && v.trim()) return v;
    if (Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) return v.join(' ');
  }
  return undefined;
}

/** A command's exit code, wherever the agent put it (opencode: `metadata.exit`). */
export function exitCodeOf(raw: unknown): number | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  for (const src of [o, o.metadata]) {
    if (!src || typeof src !== 'object') continue;
    const m = src as Record<string, unknown>;
    for (const k of ['exitCode', 'exit_code', 'exit']) if (typeof m[k] === 'number' && Number.isInteger(m[k])) return m[k] as number;
  }
  return undefined;
}

/**
 * What a command printed, when the agent reports a structured result (Qwen Code's `shell_result`):
 * its row then shows the output itself rather than the agent's report about the run.
 */
export function commandOutput(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  if (typeof o.output !== 'string' || !(o.type === 'shell_result' || typeof o.exitCode === 'number')) return undefined;
  const err = typeof o.error === 'string' && o.error.trim() && !o.output.includes(o.error) ? o.error : '';
  return [o.output, err].filter((x) => x).join('\n');
}

/** Token counts an agent attaches to an update as `_meta.usage`. */
export function usageFromMeta(meta: unknown): { inputTokens: number; outputTokens: number; cachedTokens?: number; reasoningTokens?: number } | undefined {
  const u = meta && typeof meta === 'object' ? (meta as { usage?: unknown }).usage : undefined;
  if (!u || typeof u !== 'object') return undefined;
  const n = (k: string) => {
    const v = (u as Record<string, unknown>)[k];
    return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;
  };
  const input = n('inputTokens');
  const output = n('outputTokens');
  if (input === undefined && output === undefined) return undefined;
  return { inputTokens: input ?? 0, outputTokens: output ?? 0, cachedTokens: n('cachedReadTokens'), reasoningTokens: n('thoughtTokens') };
}

const GENERIC_TITLE = /^(tool( call)?|other|execute|shell|bash|edit|write|read|search|grep|glob|fetch|delete|move|think)$/i;

/**
 * What a tool row says after its kind label. Agents title their calls in prose ("Running: ls",
 * "Writing hello.txt") or with the bare tool name ("write"); the rows read like the built-in
 * tools' instead: the command for a shell call, the file for a file tool. `paths` are already
 * made relative to the workspace by the caller.
 */
export function rowTitle(kind: ToolKind, o: { agentTitle?: string | null; name?: string | null; rawInput?: unknown; paths: string[] }): string {
  if (kind === 'shell') {
    const c = callCommand(o.rawInput);
    if (c) return oneLine(c, 500);
  }
  if ((kind === 'edit' || kind === 'write' || kind === 'read' || kind === 'delete') && o.paths.length) return oneLine(o.paths[0], 500);
  const title = o.agentTitle?.trim() ?? '';
  const generic = !title || GENERIC_TITLE.test(title) || (!!o.name && title.toLowerCase() === o.name.toLowerCase());
  if (!generic) return oneLine(title, 500);
  const input = o.rawInput && typeof o.rawInput === 'object' ? (o.rawInput as Record<string, unknown>) : {};
  // What was looked for says more about a search than where.
  for (const k of kind === 'search' ? ['pattern', 'query', 'regex', 'glob'] : []) if (typeof input[k] === 'string' && (input[k] as string).trim()) return oneLine(input[k] as string, 500);
  // Nothing better to go by: the agent's own word for it ("Write") beats our name for the kind.
  return oneLine(fallbackTitle({ toolCallId: '', rawInput: o.rawInput, locations: o.paths.map((p) => ({ path: p })) }) || title || o.name || 'Tool call', 500);
}

/**
 * Kimi Code first shows a call's arguments as a JSON text block (the structured `rawInput`
 * only follows once the user has approved). Read them from there, so the approval card can
 * already name the file or the command.
 */
export function argumentsFromText(text: string): Record<string, unknown> | undefined {
  const t = text.trim();
  if (t.length < 2 || t.length > 2_000_000 || t[0] !== '{' || t[t.length - 1] !== '}') return undefined;
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The change an edit tool's own arguments describe, for agents that report no diff. */
export function inputEdit(rawInput: unknown): { oldText: string | null; newText: string } | undefined {
  if (!rawInput || typeof rawInput !== 'object') return undefined;
  const o = rawInput as Record<string, unknown>;
  const str = (...keys: string[]) => {
    for (const k of keys) if (typeof o[k] === 'string') return o[k] as string;
    return undefined;
  };
  const newText = str('new_string', 'newString', 'new_str', 'newText', 'new_text');
  const oldText = str('old_string', 'oldString', 'old_str', 'oldText', 'old_text');
  if (newText !== undefined && oldText !== undefined) return { oldText, newText };
  const content = str('content', 'contents', 'file_text', 'text');
  if (content !== undefined) return { oldText: null, newText: content };
  return undefined;
}

export function planTodos(entries: AcpPlanEntry[] | null | undefined): TodoEntry[] {
  return (entries ?? [])
    .filter((e) => e && typeof e.content === 'string' && e.content.trim())
    .map((e) => ({ text: e.content.trim(), status: e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'in_progress' : 'pending' }));
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Agent mode ids that express each of our permission modes, most specific first.
 * Covers Gemini / Qwen (default, autoEdit, yolo, plan), Kimi (default, plan, auto, yolo),
 * Claude (default, acceptEdits, plan, bypassPermissions), Codex (read-only, auto, full-access)
 * and opencode (build, plan).
 */
const MODE_CANDIDATES: Record<'plan' | PermissionMode, string[]> = {
  plan: ['plan'],
  readonly: ['readonly', 'plan'],
  ask: ['default', 'ask', 'manual'],
  auto: ['autoedit', 'acceptedits', 'auto', 'code', 'build'],
  full: ['yolo', 'bypasspermissions', 'fullaccess', 'dontask'],
};

/** The agent mode to switch to for our permission setting, or undefined when nothing obvious matches. */
export function pickMode(modes: AcpModeState | null | undefined, mode: PermissionMode, planMode: boolean): string | undefined {
  const available = modes?.availableModes ?? [];
  if (!available.length) return undefined;
  const byNorm = new Map(available.map((m) => [norm(m.id), m.id]));
  const wanted = planMode ? MODE_CANDIDATES.plan : mode === 'full' ? [...MODE_CANDIDATES.full, ...MODE_CANDIDATES.auto] : MODE_CANDIDATES[mode];
  for (const w of wanted) {
    const hit = byNorm.get(w);
    if (hit) return hit;
  }
  // Nothing stands for this setting (opencode has no "ask" mode): at least leave a read-only mode
  // the conversation is no longer in, for the agent's first other mode.
  const readOnly = (id: string) => MODE_CANDIDATES.readonly.includes(norm(id));
  if (!planMode && mode !== 'readonly' && modes?.currentModeId && readOnly(modes.currentModeId)) return available.find((m) => !readOnly(m.id))?.id;
  return undefined;
}

/** Is this agent mode id its plan mode? */
export function isPlanMode(id: unknown): boolean {
  return typeof id === 'string' && MODE_CANDIDATES.plan.includes(norm(id));
}

export function flattenOptions(opt: AcpConfigOption | undefined): AcpSelectOption[] {
  const out: AcpSelectOption[] = [];
  for (const o of opt?.options ?? []) {
    if (!o || typeof o !== 'object') continue;
    if ('options' in o && Array.isArray(o.options)) out.push(...o.options.filter((x) => x && typeof x.value === 'string'));
    else if (typeof (o as AcpSelectOption).value === 'string') out.push(o as AcpSelectOption);
  }
  return out;
}

export function findOption(options: AcpConfigOption[] | null | undefined, category: 'model' | 'thought_level' | 'mode'): AcpConfigOption | undefined {
  const selects = (options ?? []).filter((o) => o && o.type === 'select');
  const byCategory = selects.find((o) => o.category === category);
  if (byCategory) return byCategory;
  // Agents that predate categories still tend to use telling ids.
  const hint = category === 'model' ? /^model$/i : category === 'thought_level' ? /^(thinking|thought[_-]?level|reasoning([_-]?effort)?|effort)$/i : /^mode$/i;
  return selects.find((o) => !o.category && hint.test(o.id));
}

export interface ModelCatalog {
  models: ModelInfo[];
  currentModel?: string;
  currentEffort?: string;
  efforts: string[];
}

/** The models (and thinking levels) a session offers, as provider model entries. `default` always comes first. */
export function modelCatalog(configOptions: AcpConfigOption[] | null | undefined, legacy: AcpLegacyModels | null | undefined): ModelCatalog {
  const modelOpt = findOption(configOptions, 'model');
  const thoughtOpt = findOption(configOptions, 'thought_level');
  const efforts = flattenOptions(thoughtOpt).map((o) => o.value);
  const currentEffort = typeof thoughtOpt?.currentValue === 'string' ? thoughtOpt.currentValue : undefined;
  const effortFields = { efforts, defaultEffort: currentEffort && efforts.includes(currentEffort) ? currentEffort : undefined };
  const listed: { id: string; name?: string; description?: string }[] = modelOpt
    ? flattenOptions(modelOpt).map((o) => ({ id: o.value, name: o.name, description: o.description ?? undefined }))
    : (legacy?.availableModels ?? []).filter((m) => m && typeof m.modelId === 'string').map((m) => ({ id: m.modelId, name: m.name, description: m.description ?? undefined }));
  const models: ModelInfo[] = [{ id: CLI_DEFAULT_MODEL, name: 'Default', family: 'other', profile: 'generic', ...effortFields }];
  const seen = new Set([CLI_DEFAULT_MODEL]);
  for (const m of listed) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    models.push({ id: m.id, name: m.name && m.name !== m.id ? m.name : undefined, description: m.description, ...effortFields });
  }
  const currentModel = modelOpt ? (typeof modelOpt.currentValue === 'string' ? modelOpt.currentValue : undefined) : legacy?.currentModelId;
  return { models, currentModel, currentEffort, efforts };
}

/** Stable fingerprint of a catalog, to avoid republishing an unchanged model list. */
export function catalogKey(c: ModelCatalog): string {
  return JSON.stringify([c.models.map((m) => [m.id, m.name ?? '', m.description ?? '']), c.efforts, c.currentEffort ?? '']);
}

export function approvalOptions(options: AcpPermissionOption[]): ApprovalOption[] {
  return options.map((o) => ({ id: o.optionId, label: o.name, kind: optionDecision(o.kind) }));
}

function optionDecision(kind: string): ApprovalDecision {
  if (kind === 'allow_once') return 'allow';
  if (kind === 'allow_always') return 'allow_always';
  return 'deny';
}

/** The agent's option that corresponds to the user's answer. */
export function chooseOption(options: AcpPermissionOption[], decision: ApprovalDecision, optionId?: string): AcpPermissionOption | undefined {
  if (optionId) {
    const exact = options.find((o) => o.optionId === optionId);
    if (exact) return exact;
  }
  const first = (...kinds: string[]) => {
    for (const k of kinds) {
      const hit = options.find((o) => o.kind === k);
      if (hit) return hit;
    }
    return undefined;
  };
  switch (decision) {
    case 'allow':
      return first('allow_once', 'allow_always');
    case 'allow_session':
    case 'allow_always':
      return first('allow_always', 'allow_once');
    case 'deny':
      return first('reject_once', 'reject_always');
  }
}

export function isAllow(option: AcpPermissionOption | undefined): boolean {
  return !!option && (option.kind === 'allow_once' || option.kind === 'allow_always');
}

export function clipText(s: string, max = 200_000): { text: string; truncated: boolean } {
  return truncateMiddle(s, max);
}

/** Keep tool input small enough for the transcript. */
export function clipInput(value: unknown, max = 4000, depth = 0): unknown {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}… [${value.length - max} more characters]` : value;
  if (depth > 6) return undefined;
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clipInput(v, max, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipInput(v, max, depth + 1)]));
  return value;
}
