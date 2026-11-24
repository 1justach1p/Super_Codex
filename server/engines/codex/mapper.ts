import path from 'node:path';
import type { FileDiff, ModelInfo, RateLimitInfo, Thread, TodoEntry } from '../../../shared/types.ts';
import { makeDiff } from '../native/tools/core.ts';
import type { TurnInput } from '../types.ts';
import type { CatalogModel } from './binary.ts';
import type { AskForApproval, FileUpdateChange, LegacyFileChange, Model, RateLimitSnapshot, SandboxMode, SandboxPolicy, TurnError, TurnPlanStep, UserInput } from './protocol.ts';

// Pure translations between Super Codex's data model and the Codex app-server protocol.

// ───────────── permissions ─────────────

export interface Permissions {
  approvalPolicy: AskForApproval;
  sandbox: SandboxMode;
}

export function permissionsFor(thread: Pick<Thread, 'permissionMode' | 'planMode'>): Permissions {
  if (thread.planMode || thread.permissionMode === 'readonly') return { approvalPolicy: 'on-request', sandbox: 'read-only' };
  if (thread.permissionMode === 'full') return { approvalPolicy: 'never', sandbox: 'danger-full-access' };
  if (thread.permissionMode === 'ask') return { approvalPolicy: 'untrusted', sandbox: 'workspace-write' };
  return { approvalPolicy: 'on-request', sandbox: 'workspace-write' };
}

export function sandboxPolicy(mode: SandboxMode): SandboxPolicy {
  if (mode === 'danger-full-access') return { type: 'dangerFullAccess' };
  if (mode === 'read-only') return { type: 'readOnly', networkAccess: false };
  return { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false };
}

// ───────────── input ─────────────

const PLAN_NOTE =
  'Plan mode is on: investigate as needed (read-only), then answer with a concise step-by-step plan. Do not modify files or run commands that change anything until the user approves the plan.';

export function userInputs(input: TurnInput, planMode = false): UserInput[] {
  const images = input.attachments.filter((a) => a.kind === 'image' && a.path);
  const files = input.attachments.filter((a) => !(a.kind === 'image' && a.path));
  let text = input.text;
  if (files.length) {
    const lines = files.map((f) => `- ${f.name}${f.path ? `: ${f.path}` : ''}`);
    text = `${text}${text ? '\n\n' : ''}Attached files:\n${lines.join('\n')}`;
  }
  const out: UserInput[] = [];
  if (planMode) out.push({ type: 'text', text: PLAN_NOTE, text_elements: [] });
  if (text || !images.length) out.push({ type: 'text', text, text_elements: [] });
  for (const img of images) out.push({ type: 'localImage', path: img.path! });
  return out;
}

// ───────────── models ─────────────

export function fastTier(m: Model): string | undefined {
  const t = (m.serviceTiers ?? []).find((s) => /fast|priority/i.test(`${s.id} ${s.name}`));
  if (t) return t.id;
  return (m.additionalSpeedTiers ?? []).includes('fast') ? 'priority' : undefined;
}

export function toModelInfo(m: Model, catalog?: CatalogModel): ModelInfo {
  const efforts = m.supportedReasoningEfforts.map((e) => e.reasoningEffort);
  return {
    id: m.model || m.id,
    name: m.displayName || m.model,
    description: m.description || undefined,
    efforts,
    defaultEffort: efforts.includes(m.defaultReasoningEffort) ? m.defaultReasoningEffort : undefined,
    vision: m.inputModalities.includes('image'),
    fast: !!fastTier(m),
    family: 'gpt',
    profile: 'codex',
    contextWindow: typeof catalog?.context_window === 'number' ? catalog.context_window : undefined,
    hidden: m.hidden || undefined,
  };
}

// ───────────── rate limits ─────────────

export function windowName(mins: number | null | undefined): string {
  if (!mins || mins <= 0) return 'limit';
  if (Math.abs(mins - 300) <= 30) return '5h';
  if (Math.abs(mins - 10_080) <= 720) return 'wk';
  if (mins < 120) return `${Math.round(mins)}m`;
  if (mins % 1440 === 0) return `${mins / 1440}d`;
  if (mins % 60 === 0) return `${mins / 60}h`;
  return `${Math.round(mins)}m`;
}

function windowLabel(mins: number | null | undefined): string {
  const w = windowName(mins);
  if (w === '5h') return '5-hour limit';
  if (w === 'wk') return 'Weekly limit';
  const m = w.match(/^(\d+)([mhd])$/);
  if (!m) return 'Usage limit';
  return `${m[1]}-${m[2] === 'm' ? 'minute' : m[2] === 'h' ? 'hour' : 'day'} limit`;
}

/** Codex reports reset times in seconds since the epoch. */
export function toMs(t: number | null | undefined): number | undefined {
  if (!t) return undefined;
  return t < 1e12 ? Math.round(t * 1000) : t;
}

/** Flatten rate-limit snapshots (main bucket first) into the UI's window list. */
export function rateLimitWindows(snapshots: RateLimitSnapshot[]): RateLimitInfo[] {
  const out: RateLimitInfo[] = [];
  snapshots.forEach((s, i) => {
    const prefix = i === 0 ? '' : `${s.limitName || s.limitId || 'Other'} · `;
    for (const w of [s.primary, s.secondary]) {
      if (!w || typeof w.usedPercent !== 'number') continue;
      out.push({ window: windowName(w.windowDurationMins), usedPercent: Math.max(0, Math.min(100, w.usedPercent)), resetsAt: toMs(w.resetsAt), label: prefix + windowLabel(w.windowDurationMins) });
    }
  });
  return out;
}

// ───────────── diffs ─────────────

const MAX_DIFF_CHARS = 200_000;

function countLines(diff: string): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (line.startsWith('+')) added++;
    else if (line.startsWith('-')) removed++;
  }
  return { added, removed };
}

function looksUnified(s: string): boolean {
  return /^@@ |\n@@ /.test(s) || /^--- /.test(s);
}

function unifiedDiff(file: string, diff: string, kind: FileDiff['kind'], movedFrom?: string): FileDiff {
  let text = diff;
  if (!/^--- /.test(text)) text = `--- ${movedFrom ?? (kind === 'add' ? '/dev/null' : file)}\n+++ ${kind === 'delete' ? '/dev/null' : file}\n${text}`;
  if (!text.endsWith('\n')) text += '\n';
  const { added, removed } = countLines(text);
  if (text.length > MAX_DIFF_CHARS) text = text.slice(0, MAX_DIFF_CHARS) + '\n…(diff truncated)';
  return { path: file, kind, movedFrom, diff: text, added, removed };
}

/** `fileChange` items: unified diffs for updates, whole contents for additions and deletions. */
export function fileDiffs(changes: FileUpdateChange[]): FileDiff[] {
  return changes.map((c) => {
    const kind = c.kind?.type ?? 'update';
    if (kind === 'update') {
      const moved = c.kind.type === 'update' && c.kind.move_path ? c.kind.move_path : undefined;
      return moved ? unifiedDiff(moved, c.diff ?? '', 'move', c.path) : unifiedDiff(c.path, c.diff ?? '', 'update');
    }
    if (looksUnified(c.diff ?? '')) return unifiedDiff(c.path, c.diff, kind);
    return kind === 'add' ? makeDiff(c.path, null, c.diff ?? '', 'add') : makeDiff(c.path, c.diff ?? '', null, 'delete');
  });
}

export function legacyFileDiffs(changes: Record<string, LegacyFileChange | undefined>): FileDiff[] {
  const out: FileDiff[] = [];
  for (const [file, c] of Object.entries(changes)) {
    if (!c) continue;
    if (c.type === 'add') out.push(makeDiff(file, null, c.content, 'add'));
    else if (c.type === 'delete') out.push(makeDiff(file, c.content, null, 'delete'));
    else out.push(c.move_path ? unifiedDiff(c.move_path, c.unified_diff, 'move', file) : unifiedDiff(file, c.unified_diff, 'update'));
  }
  return out;
}

/** A short, cwd-relative list of the files a patch touches. */
export function patchTitle(diffs: FileDiff[], cwd: string): string {
  const rel = (p: string) => {
    const r = path.isAbsolute(p) ? path.relative(cwd, p) : p;
    return r && !r.startsWith('..') && !path.isAbsolute(r) ? r.split(path.sep).join('/') : p;
  };
  const names = diffs.map((d) => rel(d.path));
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} +${names.length - 3}`;
}

// ───────────── commands / plans / errors ─────────────

/** Strip the shell wrapper Codex puts around commands (`powershell -Command '…'`, `bash -lc '…'`). */
export function displayCommand(command: string): string {
  const c = command.trim();
  const m =
    c.match(/^"?[^"]*?(?:powershell|pwsh)(?:\.exe)?"?\s+(?:-NoLogo\s+|-NoProfile\s+|-NonInteractive\s+|-ExecutionPolicy\s+\S+\s+)*-Command\s+([\s\S]+)$/i) ??
    c.match(/^"?[^"]*?(?:bash|zsh|sh)(?:\.exe)?"?\s+-l?c\s+([\s\S]+)$/i) ??
    c.match(/^"?[^"]*?cmd(?:\.exe)?"?\s+\/[cC]\s+([\s\S]+)$/);
  if (!m) return c;
  let inner = m[1].trim();
  if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
    const q = inner[0];
    inner = inner.slice(1, -1);
    if (q === "'") inner = inner.replace(/''/g, "'").replace(/'\\''/g, "'");
  }
  return inner || c;
}

const STEP_STATUS: Record<string, TodoEntry['status']> = { pending: 'pending', inProgress: 'in_progress', in_progress: 'in_progress', completed: 'completed' };

export function planTodos(plan: TurnPlanStep[]): TodoEntry[] {
  return plan.map((s) => ({ text: String(s.step ?? '').trim(), status: STEP_STATUS[s.status] ?? 'pending' })).filter((t) => t.text);
}

/** Turn a proposed plan (markdown) into checklist entries when it is a list. */
export function planTextTodos(text: string): TodoEntry[] {
  const out: TodoEntry[] = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[( |x|X)\]\s+)?(.+)$/);
    if (m) out.push({ text: m[2].trim(), status: m[1] && m[1] !== ' ' ? 'completed' : 'pending' });
  }
  return out;
}

const ERROR_HINTS: Record<string, string> = {
  unauthorized: 'Codex is not signed in (or the login expired). Sign in again under Settings → Outside clients.',
  usageLimitExceeded: 'The Codex usage limit for this account has been reached.',
  contextWindowExceeded: 'The conversation no longer fits in the model’s context window. Compact it (/compact) or start a new tab.',
  modelNotFound: 'This model is not available to the account. Pick another model.',
};

export function turnErrorText(err: TurnError | null | undefined, fallback = 'Codex reported an error.'): string {
  if (!err) return fallback;
  let msg = err.message || fallback;
  if (err.additionalDetails && !msg.includes(err.additionalDetails)) msg += ` (${err.additionalDetails})`;
  const info = typeof err.codexErrorInfo === 'string' ? err.codexErrorInfo : undefined;
  const hint = info ? ERROR_HINTS[info] : undefined;
  if (hint && !msg.includes(hint)) msg = `${msg} — ${hint}`;
  return msg;
}

/** Text of an MCP tool result (text blocks only). */
export function mcpResultText(result: { content: unknown[]; structuredContent: unknown } | null): string | undefined {
  if (!result) return undefined;
  const parts: string[] = [];
  for (const c of result.content ?? []) {
    const b = c as { type?: string; text?: string };
    if (b?.type === 'text' && typeof b.text === 'string') parts.push(b.text);
    else if (b?.type) parts.push(`[${b.type}]`);
  }
  if (!parts.length && result.structuredContent != null) parts.push(JSON.stringify(result.structuredContent, null, 2));
  return parts.join('\n');
}
