// Agent Client Protocol (v1) wire shapes, limited to what this client reads or sends.
// Field names follow the published schema (schema/v1/schema.json of @agentclientprotocol/sdk).

export const ACP_PROTOCOL_VERSION = 1;

/** JSON-RPC error codes the protocol assigns a meaning to. */
export const ACP_AUTH_REQUIRED = -32000;
export const ACP_NOT_FOUND = -32002;
export const ACP_CANCELLED = -32800;
export const ACP_METHOD_NOT_FOUND = -32601;

export interface AcpImplementation {
  name: string;
  title?: string | null;
  version: string;
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string | null;
  /** `terminal` methods are completed by running the agent itself in a terminal with these extras. */
  type?: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface AcpAgentCapabilities {
  loadSession?: boolean;
  promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
  mcpCapabilities?: { http?: boolean; sse?: boolean };
  sessionCapabilities?: { close?: unknown; resume?: unknown; list?: unknown; delete?: unknown } | null;
  auth?: { logout?: unknown } | null;
}

export interface AcpInitializeResponse {
  protocolVersion: number;
  agentCapabilities?: AcpAgentCapabilities;
  authMethods?: AcpAuthMethod[];
  agentInfo?: AcpImplementation | null;
}

export type AcpContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string; uri?: string | null }
  | { type: 'audio'; data: string; mimeType: string }
  | { type: 'resource_link'; uri: string; name: string; title?: string | null; description?: string | null; mimeType?: string | null; size?: number | null }
  | { type: 'resource'; resource: { uri: string; text?: string; blob?: string; mimeType?: string | null } };

export type AcpToolKind = 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other';
export type AcpToolStatus = 'pending' | 'in_progress' | 'completed' | 'failed';

export type AcpToolContent =
  | { type: 'content'; content: AcpContentBlock }
  | { type: 'diff'; path: string; oldText?: string | null; newText: string }
  | { type: 'terminal'; terminalId: string };

/** `tool_call` carries all fields; `tool_call_update` only the ones that changed. */
export interface AcpToolCall {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: AcpToolKind | null;
  status?: AcpToolStatus | null;
  content?: AcpToolContent[] | null;
  locations?: { path: string; line?: number | null }[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
}

export interface AcpPlanEntry {
  content: string;
  priority?: string;
  status: 'pending' | 'in_progress' | 'completed' | string;
}

export interface AcpSessionMode {
  id: string;
  name: string;
  description?: string | null;
}

export interface AcpModeState {
  currentModeId: string;
  availableModes: AcpSessionMode[];
}

export interface AcpSelectOption {
  value: string;
  name: string;
  description?: string | null;
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description?: string | null;
  /** `mode` | `model` | `model_config` | `thought_level` | agent-defined. */
  category?: string | null;
  type: 'select' | 'boolean' | string;
  currentValue: string | boolean;
  /** Flat options, or groups of options. */
  options?: (AcpSelectOption | { group: string; name: string; options: AcpSelectOption[] })[];
}

/** Model list as older agents report it (before config options existed). */
export interface AcpLegacyModels {
  currentModelId?: string;
  availableModels?: { modelId: string; name?: string; description?: string | null }[];
}

export interface AcpSessionResponse {
  sessionId?: string;
  modes?: AcpModeState | null;
  configOptions?: AcpConfigOption[] | null;
  models?: AcpLegacyModels | null;
}

export interface AcpAvailableCommand {
  name: string;
  description: string;
}

export type AcpSessionUpdate =
  | { sessionUpdate: 'user_message_chunk'; content: AcpContentBlock; messageId?: string | null }
  | { sessionUpdate: 'agent_message_chunk'; content: AcpContentBlock; messageId?: string | null }
  | { sessionUpdate: 'agent_thought_chunk'; content: AcpContentBlock; messageId?: string | null }
  | ({ sessionUpdate: 'tool_call' } & AcpToolCall)
  | ({ sessionUpdate: 'tool_call_update' } & AcpToolCall)
  | { sessionUpdate: 'plan'; entries: AcpPlanEntry[] }
  | { sessionUpdate: 'available_commands_update'; availableCommands: AcpAvailableCommand[] }
  | { sessionUpdate: 'current_mode_update'; currentModeId: string }
  | { sessionUpdate: 'config_option_update'; configOptions: AcpConfigOption[] }
  | { sessionUpdate: 'session_info_update'; title?: string | null; updatedAt?: string | null }
  | { sessionUpdate: 'usage_update'; used: number; size: number; cost?: { amount: number; currency: string } | null }
  | { sessionUpdate: 'notice'; severity: string; title: string; description?: string | null }
  | { sessionUpdate: 'compaction_update'; compactionId: string; status: string; summary?: AcpContentBlock[] | null; error?: string | null }
  | { sessionUpdate: 'compaction_summary_chunk'; compactionId: string; content: AcpContentBlock };

export type AcpPermissionOptionKind = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: AcpPermissionOptionKind | string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCall;
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome = { outcome: 'cancelled' } | { outcome: 'selected'; optionId: string };

export type AcpStopReason = 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';

export interface AcpPromptResponse {
  stopReason: AcpStopReason | string;
  /** Token counts for the turn, reported by some agents. */
  usage?: { totalTokens?: number; inputTokens?: number; outputTokens?: number; thoughtTokens?: number | null; cachedReadTokens?: number | null; cachedWriteTokens?: number | null } | null;
}
