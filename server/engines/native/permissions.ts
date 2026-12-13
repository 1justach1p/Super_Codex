import os from 'node:os';
import type { ID, PermissionMode } from '../../../shared/types.ts';
import { dataDir } from '../../paths.ts';
import { debounce, isInside, readJsonSync, writeFileAtomic } from '../../util.ts';
import type { Access } from './tools/profiles.ts';
import type { ShellInfo } from './tools/shell.ts';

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

export type ShellKind = ShellInfo['kind'];

/**
 * Where a program name stands: the start of the text or of a segment, possibly behind wrappers
 * that run what follows (`sudo`, `xargs`, `then`, `VAR=x`) and a directory (`/sbin/reboot`).
 */
const AT = String.raw`(?:^|[;&|({\n\r\x60]|\$\()\s*(?:(?:sudo|doas|exec|nohup|time|nice|command|builtin|busybox|env|xargs|then|do|else|!)(?:\s+-\S+)*\s+|[A-Za-z_]\w*=\S*\s+)*(?:[^\s;&|]*[\\/])?`;
const at = (program: string, rest: string, flags = '') => new RegExp(`${AT}(?:${program})${rest}`, flags);
const RECURSIVE = String.raw`(?:-[fidv]*r[a-z]*|--recursive|\/s)`;
const ROOT_OR_HOME = String.raw`(?:[a-z]:|(?:[a-z]:)?[\\/]+\*?|(?:~|\$HOME|\$\{HOME\}|\$env:USERPROFILE|%USERPROFILE%)(?:[\\/]+\*?)?)`;
/** One argument anywhere in this command, without crossing a command boundary. */
const hasArg = (pattern: string) => String.raw`(?=[^;&|\r\n]*[ \t]${pattern}(?=\s|$|[;&|)]))`;

/** Commands that must be confirmed even in full-access mode, matched where they run as a command. */
const CATASTROPHIC: RegExp[] = [
  // Check the target and recursive switch independently of argument order.
  at('rm|ri|Remove-Item|del|erase|rd|rmdir', String.raw`(?:\.exe)?(?=\s)${hasArg(RECURSIVE)}${hasArg(ROOT_OR_HOME)}`, 'i'),
  at(String.raw`mkfs(?:\.\w+)?|fdisk|diskpart|format`, String.raw`(?:\.(?:exe|com))?\s+(?:\/dev\/|[a-zA-Z]:)`, 'i'),
  at('dd', String.raw`\s[^;&|\n]*\bof=\/dev\/(?:sd|nvme|hd|disk)`),
  /:\(\)\s*\{\s*:\|:&\s*\}/,
  // Not followed by what makes the word a name in code (`halt = True`, `shutdown()`).
  at('shutdown|reboot|halt|poweroff', String.raw`(?:\.exe)?(?=$|[\s;&|)\x60])(?!\s*[=(:.,\[])`, 'i'),
  at('systemctl', String.raw`\s+(?:-\S+\s+)*(?:reboot|poweroff|halt|kexec)\b`),
  at('Restart-Computer|Stop-Computer', String.raw`\b`, 'i'),
  at('git', String.raw`\s[^;&|\n]*\bpush\b[^;&|\n]*\s(?:--force|-f)\b[^;&|\n]*\b(?:main|master)\b`),
  at('git', String.raw`\s[^;&|\n]*\bpush\b[^;&|\n]*\b(?:main|master)\b[^;&|\n]*\s(?:--force|-f)\b`),
  at('reg', String.raw`(?:\.exe)?\s+delete\s+HK(?:LM|CR)\b`, 'i'),
];

/** What, written just before a quoted string, makes that string a command line or a script that gets run. */
const RUNS_QUOTED: RegExp[] = [
  /\b(?:ba|z|da|k|fi)?sh(?:\.exe)?\s+(?:-[a-zA-Z]+\s+)*-[a-zA-Z]*c\s*$/i,
  /\bsu\s+(?:\S+\s+)*-c\s*$/i,
  /\b(?:pwsh|powershell)(?:\.exe)?\s+(?:\S+\s+)*$/i,
  /\bcmd(?:\.exe)?\s+(?:\/\w+\s+)*\/[ck]\s*$/i,
  /\b(?:eval|iex|invoke-expression|wsl|ssh|watch)(?:\.exe)?\s+(?:\S+\s+)*$/i,
  /\b(?:python[\d.]*|py|node|deno|bun|ruby|perl|php)(?:\.exe)?\s+(?:-\S+\s+)*-[a-zA-Z]*[ce]\s*$/i,
  /\b(?:system|popen|Popen|run|call|check_call|check_output|getoutput|getstatusoutput|exec|execSync|execFile|execFileSync|spawn|spawnSync|shell_exec|passthru)\s*\(\s*\[?\s*$/,
];
/** A command that reads the script it runs from a heredoc. */
const RUNS_HEREDOC = /\b(?:(?:ba|z|da|k|fi)?sh|su|sudo|ssh|wsl|pwsh|powershell|python[\d.]*|py|node|deno|bun|ruby|perl|php)(?:\.exe)?\b/i;

/**
 * The texts of a command line that the shell (or a program it starts) runs as commands: the line
 * with its quoted strings and heredocs blanked out, plus, read the same way, the strings and
 * heredocs that are themselves run (`bash -c "…"`, `ssh host '…'`, `os.system('…')`, `"$(…)"`).
 * A line whose quoting cannot be read is returned whole, with every quote read as a command start.
 */
function commandTexts(text: string, shell?: ShellKind, depth = 0): string[] {
  const strict = [text.replace(/['"]/g, '\n')];
  if (depth > 4) return strict;
  const posix = shell === 'bash' || shell === 'sh' || shell === undefined;
  const ps = shell === 'powershell' || shell === undefined;
  const nested: string[] = [];
  const heredocs: { end: string; strip: boolean; runs: boolean }[] = [];
  let bare = '';
  /** Where the current segment starts in `bare`. */
  let seg = 0;
  const quoted = (content: string, double: boolean) => {
    if (RUNS_QUOTED.some((re) => re.test(bare.slice(seg)))) nested.push(...commandTexts(content, undefined, depth + 1));
    // A command substitution runs inside double quotes.
    else if (double && /\$\(|`/.test(content)) nested.push(...commandTexts(content, shell, depth + 1));
    // A plain word (`"$HOME"`, `'C:\'`) stays an argument; anything longer is data.
    bare += /^[^\s;&|()<>`]*$/.test(content) ? content : '_';
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1] ?? '';
    if (c === '\n' && heredocs.length) {
      bare += c;
      i++;
      for (const h of heredocs) {
        let body = '';
        while (i < text.length) {
          const nl = text.indexOf('\n', i);
          const end = nl < 0 ? text.length : nl;
          const line = text.slice(i, end).replace(/\r$/, '');
          i = end + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.end) break;
          body += `${line}\n`;
        }
        if (h.runs) nested.push(...commandTexts(body, undefined, depth + 1));
      }
      heredocs.length = 0;
      seg = bare.length;
      i--;
    } else if (ps && c === '@' && (next === "'" || next === '"') && /^[ \t]*\r?\n/.test(text.slice(i + 2))) {
      // PowerShell here-string: runs to a line starting with the closing quote and `@`.
      const close = text.indexOf(`\n${next}@`, i + 2);
      if (close < 0) return strict;
      quoted(text.slice(i + 2, close), next === '"');
      i = close + 2;
    } else if (c === '"' || (c === "'" && shell !== 'cmd')) {
      let content = '';
      let j = i + 1;
      for (; j < text.length && text[j] !== c; j++) {
        if (c === '"' && ((text[j] === '\\' && posix) || (text[j] === '`' && ps))) j++;
        content += text[j] ?? '';
      }
      if (j >= text.length) return strict;
      quoted(content, c === '"');
      i = j;
    } else if (c === '\\' && posix) {
      bare += c + next;
      i++;
    } else if (c === '<' && next === '<' && posix && text[i + 2] !== '<') {
      const m = /^<<(-?)[ \t]*(['"]?)([^\s'"<>;&|()]+)\2/.exec(text.slice(i));
      if (!m) {
        bare += c;
        continue;
      }
      heredocs.push({ end: m[3], strip: m[1] === '-', runs: RUNS_HEREDOC.test(bare.slice(seg)) });
      bare += ' ';
      i += m[0].length - 1;
    } else {
      bare += c;
      if (/[;&|\n\r]/.test(c)) seg = bare.length;
    }
  }
  return [bare, ...nested];
}

/** `shell`: the shell that runs the line, which decides how its quotes read (unknown: every reading). */
export function isCatastrophic(command: string, shell?: ShellKind): boolean {
  return commandTexts(command, shell).some((t) => CATASTROPHIC.some((re) => re.test(t)));
}

/** A PowerShell script block that only looks at values (`{ $_.Length -gt 1 }`): nothing in it can run a command. */
function plainScriptBlock(body: string): boolean {
  const bare = body.replace(/'[^']*'|"[^"`$]*"/g, ' ');
  return bare
    .split(/[\s,]+/)
    .filter(Boolean)
    .every((w) => /^\$[\w:]+(\.\w+)*$/.test(w) || /^-[a-zA-Z]+$/.test(w) || /^\d+(\.\d+)?([kmgtp]b)?$/i.test(w) || w === '!');
}

/**
 * The top-level segments of a command line, or null when it holds anything that can hide a
 * second command or write a file. Quotes are read the way the shell that runs the line reads
 * them: cmd.exe has no single quotes, only POSIX shells escape with a backslash, and a line
 * whose quoting is unbalanced or ambiguous (shell unknown) is not split at all.
 */
function splitSegments(line: string, shell?: ShellKind): string[][] | null {
  if (/`|\$\(|<\(|>\(|\$'|\$"/.test(line)) return null;
  const posix = shell === 'bash' || shell === 'sh';
  const cmd = shell === 'cmd';
  // PowerShell script blocks are checked unless the shell is known to be another one.
  const ps = shell === 'powershell' || shell === undefined;
  const segments: string[][] = [];
  let words: string[] = [];
  let cur = '';
  let inWord = false;
  let quote = '';
  // Split and unquote in the same pass. An adjacent quoted piece belongs to the same
  // argument, and an empty quoted argument still occupies a position (e.g. git -C '').
  const word = () => {
    if (inWord) words.push(cur);
    cur = '';
    inWord = false;
  };
  const cut = () => {
    word();
    if (words.length) segments.push(words);
    words = [];
  };
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    const next = line[i + 1] ?? '';
    // Expansions can change both options and word boundaries. Don't guess their values.
    if (cmd && (c === '%' || c === '!')) return null;
    if (!cmd && quote !== "'" && c === '$' && /[\w{?#*@!-]/.test(next)) return null;
    if (quote) {
      if (c === quote) quote = '';
      else if (posix && quote === '"' && c === '\\' && /["\\$\n]/.test(next)) {
        if (next !== '\n') cur += next;
        i++;
      } else if (!shell && c === '\\' && quote === '"' && next === '"') return null;
      else cur += c;
      continue;
    }
    // Only a standalone redirect to this shell's null device is harmless. Never strip
    // text from a quoted argument or consume a newline separating two commands.
    if (!inWord && (c === '>' || c === '1' || c === '2')) {
      const redirect = /^(?:2>&1|[12]?>[ \t]*(\/dev\/null|\$null|NUL))(?=$|[\s;&|])/i.exec(line.slice(i));
      if (redirect) {
        const dest = redirect[1];
        if (dest && shell && !(posix ? dest === '/dev/null' : cmd ? /^nul$/i.test(dest) : /^\$null$/i.test(dest))) return null;
        i += redirect[0].length - 1;
        continue;
      }
    }
    if (c === '"' || (c === "'" && !cmd)) {
      quote = c;
      inWord = true;
    } else if (c === '\\' && posix) {
      if (!next) return null;
      if (next !== '\n') {
        cur += next;
        inWord = true;
      }
      i++;
    } else if (c === '\\' && !shell && (next === '"' || next === "'" || next === '-' || cur.startsWith('-'))) {
      return null;
    } else if (c === '^' && cmd) {
      return null;
    } else if (c === '(' || c === ')' || c === '<' || c === '>') {
      return null;
    } else if (c === '{' && ps) {
      // A script block runs whatever it contains: only one that compares values passes.
      let end = i + 1;
      let q = '';
      for (; end < line.length; end++) {
        const d = line[end];
        if (q) {
          if (d === q) q = '';
        } else if (d === '"' || d === "'") q = d;
        else if (d === '{') return null;
        else if (d === '}') break;
      }
      if (end >= line.length || !plainScriptBlock(line.slice(i + 1, end))) return null;
      cur += line.slice(i, end + 1);
      inWord = true;
      i = end;
    } else if (c === '}' && ps) {
      return null;
    } else if (c === '&') {
      if (next !== '&') return null;
      cut();
      i++;
    } else if (c === '|') {
      if (next === '&') return null;
      if (next === '|') i++;
      cut();
    } else if (c === ';' || c === '\n' || c === '\r') {
      cut();
    } else if (c === ' ' || c === '\t') word();
    else if (/\s/.test(c)) return null; // Non-ASCII separators are shell-dependent.
    else {
      cur += c;
      inWord = true;
    }
  }
  if (quote) return null;
  cut();
  return segments;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;
/** Variables that change how a command formats its output, not which program runs or what it loads. */
const HARMLESS_ENV = /^(LC_[A-Z]+|LANG|LANGUAGE|TZ|COLUMNS|LINES|NO_COLOR|FORCE_COLOR|CLICOLOR|CLICOLOR_FORCE)=/;

function tokens(words: string[]): string[] {
  let i = 0;
  while (i < words.length && ASSIGNMENT.test(words[i])) i++;
  return words.slice(i);
}

/** Leading assignments that can change what a command runs or loads (`GIT_EXTERNAL_DIFF=…`, `LD_PRELOAD=…`). */
function riskyAssignments(segment: string[]): boolean {
  for (const t of segment) {
    if (!ASSIGNMENT.test(t)) return false;
    if (!HARMLESS_ENV.test(t)) return true;
  }
  return false;
}

/** `git -c` settings that only change how output looks (no program, hook or path in them). */
const SAFE_GIT_CONFIG = /^(color\.[\w.-]+|core\.pager=cat|core\.quotepath|core\.abbrev|log\.\w+|status\.\w+|i18n\.\w+|diff\.(noprefix|mnemonicprefix|renames|algorithm|context|relative))(=|$)/i;
/** Options that make a reading git command write a file or start a program. */
const GIT_RISKY_OPTION = /^(--out|--open-files-in-pager|-O|--upload-pack|--receive-pack|--exec\b|--ext-diff|--textconv)/;
/** A `sed -n` script that only prints: `5p`, `1,20p`, `/re/p`, `$=`, `s/a/b/gp`. */
const SED_PRINT = /^((\d+|\$|\/(?:[^/\\]|\\.)*\/)(,(\d+|\$|\/(?:[^/\\]|\\.)*\/))?)?([p=]|s\/(?:[^/\\]|\\.)*\/(?:[^/\\]|\\.)*\/[gpiI\d]*)$/;

function baseName(tok: string): string {
  return (tok.split(/[\\/]/).pop() ?? tok).toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/** A read-only classification and a remembered grant must agree on the actual git action. */
function gitAction(args: string[]): number | undefined {
  let i = 0;
  while (i < args.length && args[i].startsWith('-')) {
    const option = args[i++];
    if (option === '-c' || option === '-C') {
      if (i === args.length || (option === '-c' && !SAFE_GIT_CONFIG.test(args[i]))) return;
      i++;
    } else if (!/^(?:-P|--no-pager|--no-optional-locks|--no-replace-objects|--literal-pathspecs|--(?:no)?glob-pathspecs|--icase-pathspecs|--version|-v|--help|-h|--bare|--(?:git-dir|work-tree)=.+)$/.test(option)) return;
  }
  return i;
}

function segmentIsReadOnly(seg: string[]): boolean {
  if (riskyAssignments(seg)) return false;
  const t = tokens(seg);
  if (!t.length) return true;
  // A path or a script is a program of its own, whatever it is called (`.\test.cmd`, `./cat`).
  if (/[\\/]/.test(t[0]) || /\.(bat|cmd|ps1|sh|com|vbs|js|py)$/i.test(t[0])) return false;
  const cmd = baseName(t[0]);
  const args = t.slice(1);
  /** Arguments that are not options. */
  const operands = () => args.filter((a) => !a.startsWith('-'));
  if (cmd === 'git') {
    // Skip global options such as `-C dir` or `--no-pager`; settings can name programs to run.
    const i = gitAction(args);
    if (i === undefined) return false;
    const sub = args[i];
    if (!sub) return true;
    const rest = args.slice(i + 1);
    if (rest.some((a) => GIT_RISKY_OPTION.test(a) || (sub === 'ls-remote' && /^-u/.test(a)))) return false;
    // `git reflog` lists; `reflog expire` / `reflog delete` throw history away.
    if (sub === 'reflog') return !rest.length || /^(show|list|exists)$/.test(rest[0]) || rest.every((a) => a.startsWith('-'));
    if (GIT_READ_ONLY.has(sub)) return true;
    // `git branch <name>` creates a branch; a bare name is only a filter together with a listing flag.
    if (sub === 'branch' && !rest.some((a) => /^(-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/.test(a)) && rest.some((a) => !a.startsWith('-'))) return false;
    if (sub === 'remote') {
      const action = rest.find((arg) => arg !== '-v' && arg !== '--verbose');
      return action === undefined || action === 'show' || action === 'get-url';
    }
    if (sub === 'branch' || sub === 'tag') return rest.every((a) => ['-a', '-r', '-v', '-vv', '--list', '-l', '--show-current', '--all', 'show', 'get-url', '-n'].includes(a) || !a.startsWith('-')) && !rest.some((a) => /^(add|remove|rm|rename|set-url|prune|-d|-D|-m|-M|--delete)$/.test(a)) && (sub !== 'tag' || rest.length === 0 || rest[0].startsWith('-'));
    if (sub === 'config') return (rest.includes('--get') || rest.includes('--list') || rest.includes('-l')) && !rest.some((a) => /^(--add|--unset|--unset-all|--replace-all|--rename-section|--remove-section|-e|--edit)$/.test(a));
    if (sub === 'stash') return rest[0] === 'list' || rest[0] === 'show';
    return false;
  }
  if (cmd === 'find') return !args.some((a) => /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(a));
  if (cmd === 'sed') {
    // Only `sed -n` with a script that prints: `e`, `w` and the like run programs or write files.
    const opts = args.filter((a) => a.startsWith('-'));
    if (!opts.some((a) => /^-[a-zA-Z]*n/.test(a)) || !opts.every((a) => /^-[nErsuz]+$/.test(a))) return false;
    const script = operands()[0];
    return !!script && SED_PRINT.test(script);
  }
  if (cmd === 'sort') return !args.some((a) => /^\/o(?:$|:|=)/i.test(a) || /^-[a-zA-Z]*o/.test(a) || /^--(?:ou|comp)/.test(a));
  if (cmd === 'tree') return !args.some((a) => /^-o/.test(a));
  if (cmd === 'rg') return !args.some((a) => /^--(?:pre|hostname-bin)(?:=|$)/.test(a));
  if (cmd === 'ag') return !args.some((a) => a.startsWith('--pager'));
  if (cmd === 'fd') return !args.some((a) => a.startsWith('--exec') || /^-[a-zA-Z]*[xX]/.test(a));
  if (cmd === 'less') return !args.some((a) => a.startsWith('+') || /^-[a-zA-Z]*[oO]/.test(a) || /^--log-file|^--LOG-FILE/.test(a));
  if (cmd === 'uniq') return operands().length <= 1;
  if (cmd === 'xxd') return !args.some((a) => /^-r/.test(a)) && operands().length <= 1;
  if (cmd === 'yq') return !args.some((a) => /^-[a-zA-Z]*i/.test(a) || /^--in-?place/.test(a));
  if (cmd === 'file') return !args.some((a) => /^-[a-zA-Z]*C/.test(a) || a === '--compile');
  if (cmd === 'date') return args.every((a) => /^[+/-]/.test(a) && !/^(-s|--set)/.test(a));
  if (cmd === 'hostname') return args.every((a) => a.startsWith('-'));
  if (cmd === 'ls' || cmd === 'cat') return true;
  if (['node', 'python', 'python3', 'py', 'npm', 'pnpm', 'yarn', 'cargo', 'go', 'java', 'ruby', 'php', 'rustc', 'deno', 'bun', 'dotnet', 'pip', 'pip3', 'uv'].includes(cmd)) {
    if (args.length === 1 && /^(--version|-v|-V|version)$/.test(args[0])) return true;
    if ((cmd === 'npm' || cmd === 'pnpm' || cmd === 'yarn') && ['ls', 'list', 'view', 'outdated', 'why', 'root', 'prefix', 'bin'].includes(args[0])) return true;
    if ((cmd === 'pip' || cmd === 'pip3' || cmd === 'uv') && ['list', 'show', 'freeze'].includes(args[0])) return true;
    if (cmd === 'cargo' && ['tree', 'metadata', 'locate-project'].includes(args[0])) return true;
    // `go env -w` writes the Go configuration.
    if (cmd === 'go' && (args[0] === 'list' || (args[0] === 'env' && !args.some((a) => /^-[wu]$/.test(a))))) return true;
    return false;
  }
  return READ_ONLY.has(cmd);
}

/** The reusable part of a command for "allow for this session / always" (e.g. `npm test`, `git commit`). */
export function commandPrefix(segment: string): string {
  const parsed = splitSegments(segment);
  return parsed?.length === 1 ? prefixOf(parsed[0]) : '';
}

function prefixOf(segment: string[]): string {
  const t = tokens(segment);
  if (!t.length) return '';
  // A program in the project (`./cat`, `.\build.cmd`) is not the one on the PATH it is named after.
  if (/^\.{1,2}[\\/]/.test(t[0])) return t[0];
  const cmd = baseName(t[0]);
  if (MULTIPLEXERS.has(cmd)) {
    // `python -m pytest` is identified by the module.
    if ((cmd === 'python' || cmd === 'python3' || cmd === 'py') && t[1] === '-m' && t[2] && /^[\w.]+$/.test(t[2])) return `${cmd} -m ${t[2]}`;
    let sub = t.slice(1).find((a) => !a.startsWith('-'));
    if (cmd === 'git') {
      // Skip global options (and the values of `-C dir` / `-c key=value`) to reach the real sub-command.
      const i = gitAction(t.slice(1));
      if (i === undefined) return '';
      sub = t[i + 1];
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

/** `shell`: the shell that will run the line, which decides how its quotes read (unknown: the strictest reading). */
export function analyzeCommand(command: string, shell?: ShellKind): CommandAnalysis {
  const segs = splitSegments(command, shell);
  const catastrophic = isCatastrophic(command, shell);
  if (!segs) return { readOnly: false, prefixes: [], catastrophic };
  const changing = segs.filter((s) => !segmentIsReadOnly(s));
  // A remembered prefix never covers a command whose environment can change what it runs, and
  // a line is covered whole or not at all (a part with no reusable prefix leaves it to the user).
  const each = changing.map((seg) => {
    if (riskyAssignments(seg)) return '';
    const prefix = prefixOf(seg);
    // Don't turn one exception for a normally read-only utility into approval for
    // every other option that writes a file or launches another program.
    if (READ_ONLY.has(prefix) || prefix === 'find' || prefix === 'sed') return '';
    if (prefix === 'git remote' || (prefix.startsWith('git ') && GIT_READ_ONLY.has(prefix.slice(4)))) return '';
    return prefix;
  });
  const prefixes = each.includes('') ? [] : [...new Set(each)];
  return { readOnly: !catastrophic && !changing.length, prefixes, catastrophic };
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
  /** The shell that runs `command`. */
  shell?: ShellKind;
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
      const a = analyzeCommand(i.command ?? '', i.shell);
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
