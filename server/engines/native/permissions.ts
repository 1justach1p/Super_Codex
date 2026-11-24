import os from 'node:os';
import type { ID, PermissionMode } from '../../../shared/types.ts';
import { dataDir } from '../../paths.ts';
import { debounce, isInside, readJsonSync, writeFileAtomic } from '../../util.ts';
import type { Access } from './tools/profiles.ts';

export type Verdict = 'allow' | 'ask' | 'deny';

/** Approvals granted for the lifetime of a thread. */
export interface ThreadGrants {
  commands: Set<string>;
  edits: boolean;
  network: boolean;
}

export function newGrants(): ThreadGrants {
  return { commands: new Set(), edits: false, network: false };
}

// ───────────── persistent "always allow" rules, per workspace ─────────────

let rules: Record<ID, { commands: string[] }> | undefined;
const saveRules = debounce(() => writeFileAtomic(dataDir('rules.json'), JSON.stringify(rules ?? {}, null, 1)), 200);

function loadRules(): Record<ID, { commands: string[] }> {
  rules ??= readJsonSync<Record<ID, { commands: string[] }>>(dataDir('rules.json'), {});
  return rules;
}

export function allowedCommands(workspaceId: ID): string[] {
  return loadRules()[workspaceId]?.commands ?? [];
}

export function rememberCommand(workspaceId: ID, prefix: string): void {
  const r = loadRules();
  const entry = (r[workspaceId] ??= { commands: [] });
  if (!entry.commands.includes(prefix)) entry.commands.push(prefix);
  saveRules();
}

export function forgetCommand(workspaceId: ID, prefix: string): void {
  const r = loadRules();
  if (r[workspaceId]) r[workspaceId].commands = r[workspaceId].commands.filter((c) => c !== prefix);
  saveRules();
}

// ───────────── command classification ─────────────

const READ_ONLY = new Set([
  'ls', 'dir', 'pwd', 'cat', 'type', 'head', 'tail', 'wc', 'echo', 'printf', 'which', 'where', 'whereis', 'whoami', 'hostname', 'date', 'uname', 'printenv', 'df', 'du', 'ps', 'tree', 'stat', 'file',
  'basename', 'dirname', 'realpath', 'readlink', 'sort', 'uniq', 'cut', 'tr', 'nl', 'column', 'diff', 'cmp', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'fd', 'jq', 'yq', 'test', '[', 'true', 'false', 'cd', 'sleep',
  'id', 'uptime', 'free', 'lsb_release', 'sw_vers', 'ver', 'more', 'less', 'tac', 'rev', 'comm', 'md5sum', 'sha1sum', 'sha256sum', 'cksum', 'strings', 'xxd', 'hexdump', 'od', 'seq', 'expr', 'locale', 'tty', 'nproc',
  // PowerShell read-only cmdlets and aliases
  'get-childitem', 'get-content', 'get-location', 'get-item', 'get-itemproperty', 'test-path', 'select-string', 'measure-object', 'get-command', 'get-process', 'get-date', 'get-host', 'resolve-path', 'gci', 'gc', 'gl', 'sls', 'select-object', 'where-object', 'sort-object', 'format-table', 'format-list', 'out-string', 'write-output', 'write-host', 'get-filehash', 'get-service', 'get-psdrive', 'split-path', 'join-path', 'convertto-json', 'convertfrom-json',
]);

const GIT_READ_ONLY = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'ls-tree', 'blame', 'describe', 'shortlog', 'grep', 'cat-file', 'rev-list', 'merge-base', 'reflog', 'show-ref', 'name-rev', 'whatchanged', 'count-objects', 'version', 'help', 'ls-remote', 'check-ignore']);

/** Sub-commands that matter for telling what a multiplexer command does. */
const MULTIPLEXERS = new Set(['git', 'npm', 'pnpm', 'yarn', 'bun', 'npx', 'cargo', 'go', 'docker', 'kubectl', 'pip', 'pip3', 'uv', 'poetry', 'dotnet', 'gradle', 'mvn', 'make', 'gh', 'brew', 'apt', 'apt-get', 'conda', 'python', 'python3', 'py', 'node', 'deno', 'rustup', 'composer', 'bundle', 'rake', 'flutter', 'dart']);

/** Commands that must be confirmed even in full-access mode. */
const CATASTROPHIC: RegExp[] = [
  /\brm\s+(-[a-zA-Z]*\s+)*-[a-zA-Z]*[rR][a-zA-Z]*\s+(-[a-zA-Z]+\s+)*(\/|~\/?|\$HOME\/?|\/\*|~\/\*|\$HOME\/\*|[a-zA-Z]:[\\/]?)(\s|$)/,
  /\bRemove-Item\b.*-Recurse.*\s([a-zA-Z]:[\\/]?|~|\$HOME|\$env:USERPROFILE)(\s|$)/i,
  /\b(mkfs(\.\w+)?|fdisk|diskpart|format)\s+(\/dev\/|[a-zA-Z]:)/i,
  /\bdd\s+.*\bof=\/dev\/(sd|nvme|hd|disk)/,
  /:\(\)\s*\{\s*:\|:&\s*\}/,
  /\b(shutdown|reboot|halt|poweroff)\b/,
  /\bRestart-Computer\b|\bStop-Computer\b/i,
  /\bgit\s+push\b.*\s(--force|-f)\b.*\b(main|master)\b/,
  /\bgit\s+push\b.*\b(main|master)\b.*\s(--force|-f)\b/,
  /\b(del|rd|rmdir)\s+\/[sS]\b.*\s[a-zA-Z]:\\?(\s|$)/,
  /\breg\s+delete\s+HK(LM|CR)\b/i,
];

export function isCatastrophic(command: string): boolean {
  return CATASTROPHIC.some((re) => re.test(command));
}

function splitSegments(command: string): string[] | null {
  // Anything that can hide a second command or write a file disqualifies the whole line.
  if (/`|\$\(|<\(|>\(/.test(command)) return null;
  const stripped = command.replace(/\s2>&1/g, ' ').replace(/\s[12]?>\s*(\/dev\/null|\$null|NUL)\b/gi, ' ');
  if (/[<>]/.test(stripped.replace(/'[^']*'|"[^"]*"/g, ''))) return null;
  if (/(^|[^&|])&($|[^&])/.test(stripped.replace(/'[^']*'|"[^"]*"/g, ''))) return null;
  return stripped
    .split(/\s*(?:&&|\|\||;|\||\r?\n)\s*/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function tokens(segment: string): string[] {
  const out: string[] = Array.from(segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? []);
  // Drop leading VAR=value assignments.
  while (out.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(out[0])) out.shift();
  return out.map((t) => t.replace(/^["']|["']$/g, ''));
}

function baseName(tok: string): string {
  return (tok.split(/[\\/]/).pop() ?? tok).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

function segmentIsReadOnly(seg: string): boolean {
  const t = tokens(seg);
  if (!t.length) return true;
  const cmd = baseName(t[0]);
  const args = t.slice(1);
  if (cmd === 'git') {
    // Skip global options such as `-C dir` or `--no-pager`.
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += args[i] === '-C' || args[i] === '-c' ? 2 : 1;
    const sub = args[i];
    if (!sub) return true;
    if (GIT_READ_ONLY.has(sub)) return true;
    const rest = args.slice(i + 1);
    // `git branch <name>` creates a branch; a bare name is only a filter together with a listing flag.
    if (sub === 'branch' && !rest.some((a) => /^(-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/.test(a)) && rest.some((a) => !a.startsWith('-'))) return false;
    if (sub === 'branch' || sub === 'tag' || sub === 'remote') return rest.every((a) => ['-a', '-r', '-v', '-vv', '--list', '-l', '--show-current', '--all', 'show', 'get-url', '-n'].includes(a) || !a.startsWith('-')) && !rest.some((a) => /^(add|remove|rm|rename|set-url|prune|-d|-D|-m|-M|--delete)$/.test(a)) && (sub !== 'tag' || rest.length === 0 || rest[0].startsWith('-'));
    if (sub === 'config') return rest.includes('--get') || rest.includes('--list') || rest.includes('-l');
    if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show';
    return false;
  }
  if (cmd === 'find') return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(a));
  if (cmd === 'sed') return args.includes('-n') && !args.some((a) => /^-[a-zA-Z]*i/.test(a) || a === '--in-place');
  if (cmd === 'sort') return !args.some((a) => a === '-o' || a.startsWith('--output'));
  if (cmd === 'tree' || cmd === 'ls' || cmd === 'cat') return true;
  if (['node', 'python', 'python3', 'py', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'java', 'ruby', 'php', 'rustc', 'deno', 'bun', 'dotnet', 'pip', 'pip3', 'uv'].includes(cmd)) {
    if (args.length === 1 && /^(--version|-v|-V|version)$/.test(args[0])) return true;
    if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') && ['ls', 'list', 'view', 'outdated', 'why', 'root', 'prefix', 'bin'].includes(args[0])) return true;
    if ((cmd === 'pip' || cmd === 'pip3' || cmd === 'uv') && ['list', 'show', 'freeze'].includes(args[0])) return true;
    if (cmd === 'cargo' && ['tree', 'metadata', 'locate-project'].includes(args[0])) return true;
    if (cmd === 'go' && ['env', 'list'].includes(args[0])) return true;
    return false;
  }
  return READ_ONLY.has(cmd);
}

/** The reusable part of a command for "allow for this session / always" (e.g. `npm test`, `git commit`). */
export function commandPrefix(segment: string): string {
  const t = tokens(segment);
  if (!t.length) return '';
  const cmd = baseName(t[0]);
  if (MULTIPLEXERS.has(cmd)) {
    // `python -m pytest` is identified by the module.
    if ((cmd === 'python' || cmd === 'python3' || cmd === 'py') && t[1] === '-m' && t[2] && /^[\w.]+$/.test(t[2])) return `${cmd} -m ${t[2]}`;
    let sub = t.slice(1).find((a) => !a.startsWith('-'));
    if (cmd === 'git') {
      // Skip global options (and the values of `-C dir` / `-c key=value`) to reach the real sub-command.
      let i = 1;
      while (i < t.length && t[i].startsWith('-')) i += t[i] === '-C' || t[i] === '-c' ? 2 : 1;
      sub = t[i];
    }
    if (sub && /^[\w:.@/-]+$/.test(sub)) {
      // `npm run build` and `python -m pytest` are identified by their third word.
      if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn' || cmd === 'bun') && (sub === 'run' || sub === 'exec')) {
        const script = t.slice(t.indexOf(sub) + 1).find((a) => !a.startsWith('-'));
        return script ? `${cmd} ${sub} ${script}` : `${cmd} ${sub}`;
      }
      return `${cmd} ${sub}`;
    }
  }
  return cmd;
}

export interface CommandAnalysis {
  readOnly: boolean;
  prefixes: string[];
  catastrophic: boolean;
}

export function analyzeCommand(command: string): CommandAnalysis {
  const segs = splitSegments(command);
  const catastrophic = isCatastrophic(command);
  if (!segs) return { readOnly: false, prefixes: [], catastrophic };
  return { readOnly: !catastrophic && segs.every(segmentIsReadOnly), prefixes: [...new Set(segs.filter((s) => !segmentIsReadOnly(s)).map(commandPrefix).filter(Boolean))], catastrophic };
}

export interface Decision {
  verdict: Verdict;
  reason?: string;
  /** What "allow for session / always" would remember. */
  remember?: string[];
}

export interface DecideInput {
  mode: PermissionMode;
  planMode: boolean;
  access: Access;
  command?: string;
  writes?: string[];
  workspaceId: ID;
  workspaceRoot: string;
  grants: ThreadGrants;
}

export function decide(i: DecideInput): Decision {
  const readonly = i.mode === 'readonly' || i.planMode;
  switch (i.access) {
    case 'meta':
    case 'ask':
    case 'read':
      return { verdict: 'allow' };
    case 'network':
      if (i.mode === 'ask' && !i.grants.network) return { verdict: 'ask', reason: 'network' };
      return { verdict: 'allow' };
    case 'write': {
      if (readonly) return { verdict: 'deny', reason: i.planMode ? 'Plan mode is active: describe the change in your plan instead of making it. The user will switch modes when they want it applied.' : 'This session is read-only: files cannot be changed. Explain what you would change instead.' };
      if (i.mode === 'full') return { verdict: 'allow' };
      const outside = (i.writes ?? []).filter((p) => !isInside(i.workspaceRoot, p) && !isInside(os.tmpdir(), p));
      if (i.mode === 'auto') return outside.length ? { verdict: 'ask', reason: `outside the workspace: ${outside[0]}` } : { verdict: 'allow' };
      if (i.grants.edits && !outside.length) return { verdict: 'allow' };
      return { verdict: 'ask', reason: outside.length ? `outside the workspace: ${outside[0]}` : undefined };
    }
    case 'shell': {
      const a = analyzeCommand(i.command ?? '');
      if (a.catastrophic) return { verdict: 'ask', reason: 'This command could cause irreversible damage.' };
      if (i.mode === 'full' && !i.planMode) return { verdict: 'allow' };
      if (a.readOnly) return { verdict: 'allow' };
      const allowed = new Set([...i.grants.commands, ...allowedCommands(i.workspaceId)]);
      if (!readonly && a.prefixes.length && a.prefixes.every((p) => allowed.has(p))) return { verdict: 'allow' };
      return { verdict: 'ask', reason: readonly ? 'read-only mode' : undefined, remember: a.prefixes };
    }
    default:
      return { verdict: 'ask' };
  }
}
