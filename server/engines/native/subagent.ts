import { oneLine } from '../../util.ts';
import type { ToolBinding } from './tools/profiles.ts';

// Sub-agents: the model hands a self-contained task to a fresh copy of itself, which works
// with the same tools in its own context and returns only a report. It keeps long searches
// and side investigations out of the main conversation's context, and several can run at once.
// Claude Code, Codex, Kimi Code, Gemini CLI, opencode, dsh and Grok Build all have this; the
// tool is offered under the name each model family knows.

export interface TaskBinding extends ToolBinding {
  task: true;
}

export function isTaskBinding(b: ToolBinding | undefined): b is TaskBinding {
  return !!b && (b as TaskBinding).task === true;
}

/**
 * Tool name by vocabulary, as each vendor's own harness calls it (Claude Code and the
 * harnesses built on its tool set: `Agent`; Codex: `spawn_agent`; Gemini CLI: `invoke_agent`…).
 * Anything else gets the neutral `task`.
 */
const TASK_NAMES: Record<string, string> = {
  claude: 'Agent',
  glm: 'Agent',
  hunyuan: 'Agent',
  'kimi-code': 'Agent',
  kimi: 'Task',
  codex: 'spawn_agent',
  gemini: 'invoke_agent',
  qwen: 'agent',
  deepseek: 'subagent',
  grok: 'spawn_subagent',
  minimax: 'task',
  mimo: 'task',
};

export const SUBAGENT_NOTE = `

# You are a sub-agent
The main agent started you to carry out one task, described in the message below. You cannot talk to the user and nobody reads your intermediate messages. Work with your tools until the task is done, then reply with a report that stands on its own: what you found (with file paths and line numbers), what you changed, and what is left open. Do not ask questions: when something is ambiguous, pick the most reasonable reading and say which one you took.`;

export function taskBinding(profile: string): TaskBinding {
  return {
    spec: {
      name: TASK_NAMES[profile] ?? 'task',
      description:
        'Start a sub-agent for a self-contained task. It has your tools but none of this conversation, works in its own context, and returns only its final report. Use it for broad searches, for investigations whose details you do not need to keep, and to run independent pieces of work in parallel (several calls in one message run concurrently). Do not use it for a step you can do in one or two tool calls yourself.',
      parameters: {
        type: 'object',
        properties: {
          description: { type: 'string', description: 'A 3–6 word label for the task, shown to the user.' },
          prompt: { type: 'string', description: 'Everything the sub-agent needs: the goal, the relevant paths and facts you already know, what to report back, and whether it may change files.' },
        },
        required: ['description', 'prompt'],
        additionalProperties: false,
      },
    },
    kind: 'task',
    access: 'meta',
    parallel: true,
    title: (args: { description?: unknown; prompt?: unknown }) => oneLine(String(args?.description || args?.prompt || ''), 120),
    task: true,
  };
}
