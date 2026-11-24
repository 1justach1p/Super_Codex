// Contract for importing conversations from other harnesses (Codex, Claude Code, Gemini CLI,
// Kimi Code, opencode…). Type-only, shared by the server and the web client.
//
// REST surface (all under the normal auth rules):
//   GET  /api/import/sources                       → ImportSource[]
//   GET  /api/import/sessions?source=&q=&cwd=&offset=&limit=   → ExternalSessionPage
//   GET  /api/import/sessions/:source/:id          → ExternalTranscript   (preview, read-only)
//   POST /api/import/sessions      ImportSessionsRequest → ImportSessionsResult
//   POST /api/import/file?name=…   raw body (a single log / export file) → ImportSessionsResult

import type { ID, Item } from './types.ts';

/** A harness whose local conversation logs can be read. */
export interface ImportSource {
  /** Stable key, e.g. `codex`, `claude-code`, `gemini-cli`, `kimi-code`, `opencode`, `qwen-code`, `dsh`, `copilot-cli`, `pi`. */
  id: string;
  label: string;
  /** Icon key, same vocabulary as provider icons (`openai`, `anthropic`, `gemini`, `kimi`, `deepseek`…). */
  icon?: string;
  /** Folder or database file the conversations are read from. */
  location: string;
  /** False when nothing was found on this machine. */
  available: boolean;
  /** Conversations found; undefined when not counted yet. */
  count?: number;
  error?: string;
}

/** One conversation found in another harness's storage. */
export interface ExternalSession {
  source: string;
  /** Opaque and stable within its source. Always pass it through encodeURIComponent in a URL. */
  id: string;
  title: string;
  /** Folder the conversation ran in, when the log records it. */
  cwd?: string;
  createdAt?: number;
  updatedAt: number;
  /** User + assistant messages, when that is cheap to know. */
  messages?: number;
  model?: string;
  /** Start of the first user message. */
  preview?: string;
  sizeBytes?: number;
  archived?: boolean;
  /** Set when this conversation was imported before: the Super Codex session it became. */
  importedAs?: ID;
}

export interface ExternalSessionPage {
  /** Most recently updated first. */
  sessions: ExternalSession[];
  /** Matches before paging. */
  total: number;
  /** Working folders across all matches (for the folder filter), most recent first. */
  folders: { cwd: string; count: number }[];
}

export interface ExternalTranscript {
  session: ExternalSession;
  /** The transcript exactly as it would be imported (ids are placeholders). */
  items: Item[];
  /** True when only the last part of a long conversation is included. */
  truncated: boolean;
  totalItems: number;
}

export interface ImportSessionsRequest {
  sessions: { source: string; id: string }[];
  /**
   * `cwd` (default): each conversation goes to the workspace of its working folder, created when
   * needed; conversations without a usable folder go to `workspaceId`, or to a workspace named
   * after the source. `workspace`: everything goes to `workspaceId`.
   */
  target?: 'cwd' | 'workspace';
  workspaceId?: ID;
  /** Import again even when it was imported before (makes a second copy). */
  duplicate?: boolean;
}

export interface ImportSessionsResult {
  imported: { source: string; id: string; sessionId: ID; threadId: ID; workspaceId: ID; title: string }[];
  skipped: { source: string; id: string; reason: 'already_imported' | 'empty'; sessionId?: ID }[];
  failed: { source: string; id: string; error: string }[];
}
