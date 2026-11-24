// `/goal [<objective>|clear|edit|pause|resume]`, read the same way by the server and by the app
// (which asks before a new goal replaces an unfinished one, and edits the objective in a dialog).

/** The most a goal may be given to spend (Codex caps budgets too). */
export const MAX_GOAL_TOKEN_BUDGET = 1_000_000_000;

export type GoalCommand =
  | { kind: 'set'; objective: string; tokenBudget?: number }
  | { kind: 'edit' }
  | { kind: 'status' }
  | { kind: 'clear' }
  | { kind: 'pause' }
  | { kind: 'resume' };

const CLEAR = ['clear', 'off', 'stop', 'none', 'cancel', 'reset', '清除', '取消', '关闭', 'effacer', 'annuler'];
const PAUSE = ['pause', '暂停'];
const RESUME = ['resume', 'continue', '继续', '恢复', 'reprendre'];
const EDIT = ['edit', '编辑', '修改', 'modifier'];

/** `500k`, `2m`, `120000` → tokens; undefined when it is not a positive amount. */
export function parseTokenBudget(raw: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(raw.trim());
  if (!m) return undefined;
  const unit = m[2].toLowerCase();
  const n = Math.round(Number(m[1]) * (unit === 'k' ? 1e3 : unit === 'm' ? 1e6 : 1));
  return n > 0 ? Math.min(n, MAX_GOAL_TOKEN_BUDGET) : undefined;
}

/** Parse `/goal …`; undefined when the text is not that command. */
export function parseGoalCommand(text: string): GoalCommand | undefined {
  const m = /^\/goal(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!m) return undefined;
  let arg = (m[1] ?? '').trim();
  if (!arg) return { kind: 'status' };
  // A goal that merely starts with one of these words ("stop the flaky test") is still a goal.
  const word = arg.toLowerCase();
  if (CLEAR.includes(word)) return { kind: 'clear' };
  if (PAUSE.includes(word)) return { kind: 'pause' };
  if (RESUME.includes(word)) return { kind: 'resume' };
  if (EDIT.includes(word)) return { kind: 'edit' };
  const opt = /^--(?:budget|tokens)(?:=|\s+)(\S+)\s+([\s\S]+)$/i.exec(arg);
  const tokenBudget = opt ? parseTokenBudget(opt[1]) : undefined;
  if (opt && tokenBudget) arg = opt[2].trim();
  return tokenBudget ? { kind: 'set', objective: arg, tokenBudget } : { kind: 'set', objective: arg };
}
