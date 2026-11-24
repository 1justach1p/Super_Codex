import { goalForModel } from '../../../goal.ts';
import { errMessage, oneLine } from '../../../util.ts';
import type { GoalAccess } from '../../types.ts';
import { ToolError } from './core.ts';
import type { ToolResult } from './core.ts';
import type { ToolBinding } from './profiles.ts';

// Codex's goal tools, with its names and argument shapes (codex-rs `ext/goal/src/tool.rs`), for
// every model in the built-in engine: the agent reads its goal, starts one when the user asks
// it to in so many words, and ends it — complete, blocked, or paused at the user's request.

export const GOAL_TOOL_NAMES = ['get_goal', 'create_goal', 'update_goal'] as const;

const shown = (output: string, display: string): ToolResult => ({ output, display });

/** The goal's refusals are sentences for the model, not tool crashes. */
function attempt<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw new ToolError(errMessage(e));
  }
}

export function goalTools(goal: GoalAccess): ToolBinding[] {
  const result = (g: ReturnType<GoalAccess['get']> & object, extra?: string) => {
    const json = JSON.stringify({ goal: goalForModel(g) }, null, 2);
    return shown(extra ? `${json}\n\n${extra}` : json, `${g.status} · ${g.objective}`);
  };
  return [
    {
      spec: {
        name: 'get_goal',
        description: 'Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
      kind: 'goal',
      access: 'meta',
      parallel: true,
      title: () => '',
      run: () => {
        const g = goal.get();
        return g ? result(g) : shown('No goal is set for this thread.', 'none');
      },
    },
    {
      spec: {
        name: 'create_goal',
        description: [
          'Create a goal only when explicitly requested by the user or system/developer instructions; do not infer goals from ordinary tasks.',
          'Set token_budget only when an explicit token budget is requested. Fails if an unfinished goal exists; use update_goal only for status.',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            objective: { type: 'string', description: 'Required. The concrete objective to start pursuing. This starts a new active goal when no goal exists or replaces the current goal when it is complete.' },
            token_budget: { type: 'integer', description: 'Positive token budget for the new goal. Omit unless explicitly requested.' },
          },
          required: ['objective'],
          additionalProperties: false,
        },
      },
      kind: 'goal',
      access: 'meta',
      title: (a) => oneLine(String(a?.objective ?? ''), 120),
      run: (_env, a) => {
        const objective = String(a?.objective ?? '').trim();
        if (!objective) throw new ToolError('Goal objective must not be empty.');
        const budget = a?.token_budget === undefined || a?.token_budget === null ? undefined : Number(a.token_budget);
        if (budget !== undefined && !(Number.isInteger(budget) && budget > 0)) throw new ToolError('goal budgets must be positive when provided');
        return result(attempt(() => goal.create(objective, budget)));
      },
    },
    {
      spec: {
        name: 'update_goal',
        description: [
          'Update the existing goal.',
          'Set status to `paused` only at the user’s explicit request to pause this goal, never on your own initiative. Report the returned status and stop goal work. Budget limits take precedence over pausing.',
          'Set status to `complete` only when the objective has actually been achieved and no required work remains.',
          'Set status to `blocked` only when the same blocking condition has repeated for at least three consecutive goal turns, counting the original/user-triggered turn and any automatic continuations, and the agent cannot make meaningful progress without user input or an external-state change.',
          'If the user resumes a goal that was previously marked `blocked`, treat the resumed run as a fresh blocked audit.',
          'Do not use `blocked` merely because the work is hard, slow, uncertain, incomplete, or would benefit from clarification. Do not mark a goal complete merely because its budget is nearly exhausted or because you are stopping work.',
          'You cannot use this tool to resume, budget-limit, or usage-limit a goal; those status changes are controlled by the user or system.',
          'When marking a budgeted goal achieved with status `complete`, report the final token usage from the tool result to the user.',
        ].join('\n'),
        parameters: {
          type: 'object',
          properties: {
            status: {
              type: 'string',
              enum: ['complete', 'blocked', 'paused'],
              description: 'Required. `paused` requires an explicit user request. Set to `complete` only when the objective is achieved and no required work remains. Set to `blocked` only after the same blocking condition has recurred for at least three consecutive goal turns and the agent is at an impasse.',
            },
          },
          required: ['status'],
          additionalProperties: false,
        },
      },
      kind: 'goal',
      access: 'meta',
      title: (a) => String(a?.status ?? ''),
      run: (_env, a) => {
        const status = String(a?.status ?? '');
        if (status !== 'complete' && status !== 'blocked' && status !== 'paused') {
          throw new ToolError('update_goal can only mark the existing goal complete, blocked, or paused at the user’s explicit request; resume, budget-limited, and usage-limited status changes are controlled by the user or system');
        }
        const g = attempt(() => goal.update(status));
        return result(
          g,
          status === 'complete'
            ? 'Goal achieved. Report final usage from this tool result’s goal fields: if `tokenBudget` is present, include `tokensUsed` and `tokenBudget`; if `timeUsedSeconds` is greater than 0, summarize the elapsed time concisely, in the language of your reply.'
            : undefined,
        );
      },
    },
  ];
}
