// Neutral intermediate form for conversations read from other harnesses, and the importer contract.
//
// Every source parser produces a `ParsedConversation`; `convert.ts` turns it into transcript items
// and into provider-neutral model history. Parsers never build Items or HistoryMsgs themselves.

import type { ExternalSession } from '../../shared/import-types.ts';
import type { FileDiff, ProviderType, TodoEntry, ToolKind, ToolStatus, UsageInfo } from '../../shared/types.ts';

/** Where an importer looks for data. Injectable so tests never touch the real home directory. */
export interface ImportEnv {
  home: string;
  env: Record<string, string | undefined>;
}

export interface NImage {
  mediaType: string;
  /** Base64 payload (no data: prefix). */
  data?: string;
  /** Local image file to copy. */
  path?: string;
  name?: string;
}

export interface NUser {
  ts?: number;
  text: string;
  images?: NImage[];
  /** What the model saw, when it differs from the text shown (a slash command's expanded prompt). */
  historyText?: string;
  /** Handled by the harness (a local slash command): left out of the model history unless the model answered it. */
  local?: boolean;
}

/** A visible tool row (also the visible side of a tool call). */
export interface NRow {
  name: string;
  kind?: ToolKind;
  title?: string;
  source?: string;
  /** JSON arguments. */
  args?: Record<string, unknown>;
  /** Free-form input (apply_patch body, a code-mode script). */
  input?: string;
  status?: ToolStatus;
  /** Output shown in the transcript (defaults to the model-visible output). */
  display?: string;
  exitCode?: number | null;
  durationMs?: number;
  diffs?: FileDiff[];
  error?: string;
  background?: boolean;
  ts?: number;
}

/** One tool call as the model made it, with its result. */
export interface NTool extends NRow {
  callId: string;
  /** Free-form (custom) tool: `input` is the payload. */
  custom?: boolean;
  /** Result text the model saw. */
  output?: string;
  isError?: boolean;
  /** No result was recorded. */
  unresolved?: boolean;
  /** Plan / todo list carried by the call (shown as a todo item after the row). */
  todos?: TodoEntry[];
  explanation?: string;
  /** Visible rows that replace this call's row (e.g. a Codex code-mode `exec` that ran several commands). */
  rows?: NRow[];
  /** No visible row (still part of the model history). */
  hidden?: boolean;
  /** Visible only: never part of the model history (user-run commands, provider-run searches). */
  visibleOnly?: boolean;
}

export type NEvent =
  | { t: 'assistant'; ts?: number; text: string }
  | { t: 'reasoning'; ts?: number; text: string; durationMs?: number }
  | { t: 'tool'; tool: NTool }
  | { t: 'todo'; ts?: number; todos: TodoEntry[]; explanation?: string }
  | { t: 'notice'; ts?: number; level: 'info' | 'warn' | 'error'; text: string; code?: string }
  | { t: 'compaction'; ts?: number; summary?: string; auto?: boolean }
  /** A message the user typed while the turn was running. */
  | { t: 'user'; user: NUser };

export interface NTurn {
  /** Absent for turns that did not start with a user message. */
  user?: NUser;
  events: NEvent[];
  /** Source-specific turn key (Codex turn id…), used while parsing. */
  key?: string;
  startTs?: number;
  endTs?: number;
  status?: 'completed' | 'interrupted' | 'failed';
  error?: string;
  durationMs?: number;
  model?: string;
  usage?: UsageInfo;
  /** Context occupied after the turn's last model call, when the log says. */
  contextTokens?: number;
}

export interface ParsedConversation {
  /** Listing metadata, refined while loading. */
  session: ExternalSession;
  /** The id the original harness uses to resume this conversation. */
  nativeId?: string;
  /** File the conversation was read from. */
  path?: string;
  cwd?: string;
  model?: string;
  contextWindow?: number;
  /** Wire protocol the assistant messages came from (history origin). */
  protocol: ProviderType;
  /** Chat exports have no tools; they become chat sessions. */
  kind?: 'coding' | 'chat';
  turns: NTurn[];
}

/** Metadata an importer reads for the listing (cached by path, size and mtime). */
export interface SessionMeta {
  title: string;
  cwd?: string;
  createdAt?: number;
  updatedAt: number;
  messages?: number;
  model?: string;
  preview?: string;
  sizeBytes?: number;
  archived?: boolean;
  nativeId?: string;
}

/** One conversation found by `discover`, before its metadata is read. */
export interface Candidate {
  /** Unique within the source (absolute file path, or `db#id`). Never sent to clients. */
  ref: string;
  /** File backing the conversation (for engine state and display). */
  path: string;
  /** Changes whenever the conversation changes (size, mtime…). */
  stamp: string;
  size?: number;
  mtimeMs?: number;
  archived?: boolean;
  /** Metadata known up front (database sources); `null` = not a separate conversation. */
  meta?: SessionMeta | null;
  /** Importer-private details. */
  extra?: Record<string, unknown>;
}

export interface Importer {
  id: string;
  label: string;
  icon?: string;
  protocol: ProviderType;
  /** Bump when the metadata extraction changes, to invalidate cached entries. */
  version: number;
  /** Folder or database file the conversations are read from. */
  locate(env: ImportEnv): string;
  /** Cheap enumeration (directory walk + stat, or one SQL query). */
  discover(env: ImportEnv): Promise<Candidate[]>;
  /** Listing metadata for one candidate; `null` when it is not a conversation of its own. */
  meta(env: ImportEnv, cand: Candidate): Promise<SessionMeta | null>;
  /** Adjust metadata from data that changes independently of the files (Codex thread names). */
  decorate?(env: ImportEnv, entries: { cand: Candidate; meta: SessionMeta }[]): Promise<void>;
  load(env: ImportEnv, cand: Candidate): Promise<ParsedConversation>;
}
