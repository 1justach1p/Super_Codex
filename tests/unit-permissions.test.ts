import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { PermissionMode } from '../shared/types.ts';
import { allowedCommands, analyzeCommand, commandPrefix, decide, forgetCommand, isCatastrophic, newGrants, rememberCommand } from '../server/engines/native/permissions.ts';
import type { DecideInput, ThreadGrants } from '../server/engines/native/permissions.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-perm-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
});
after(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const ro = (c: string) => analyzeCommand(c).readOnly;

// ───────────── analyzeCommand ─────────────

test('analyzeCommand: plain read-only commands and pipelines', () => {
  for (const c of ['ls', 'ls -la src', 'cat a.txt', 'pwd', 'echo hello', 'head -n 5 f', 'wc -l f', 'grep -rn foo .', 'rg foo', 'cat a | grep b | wc -l', 'ls && pwd', 'cd src && ls', 'LC_ALL=C ls', 'ls.exe', 'grep "a|b" f']) {
    assert.equal(ro(c), true, c);
  }
  // A path names a program of its own (`.\test.cmd` is not `test`), and an assignment can change
  // what runs (GIT_EXTERNAL_DIFF, LD_PRELOAD…): neither is taken for the read-only command it resembles.
  for (const c of ['FOO=1 ls', 'C:\\tools\\ls.exe', '"C:\\Program Files\\Git\\usr\\bin\\cat.exe" f', './cat f', '.\\test.cmd', 'test.cmd', 'GIT_EXTERNAL_DIFF=./x.sh git diff', 'LD_PRELOAD=./x.so ls']) {
    assert.equal(ro(c), false, c);
  }
});

test('analyzeCommand: unknown or mutating commands are not read-only', () => {
  for (const c of ['rm a.txt', 'mv a b', 'cp a b', 'mkdir x', 'touch x', 'chmod +x f', 'curl http://x', 'unknowncmd', 'ls && rm a', 'cat a | tee b', 'cat a; rm b', 'ls || rm b']) {
    assert.equal(ro(c), false, c);
  }
  assert.deepEqual(analyzeCommand('ls && rm a').prefixes, ['rm']);
  assert.deepEqual(analyzeCommand('mkdir x && touch x/y').prefixes, ['mkdir', 'touch']);
});

test('analyzeCommand: redirections, substitutions and background jobs are never read-only', () => {
  for (const c of ['echo hi > f', 'echo hi >> f', 'cat a > b', 'cat < f', 'echo $(date)', 'echo `date`', 'diff <(ls a) <(ls b)', 'ls &', 'ls & rm x', 'cat a 1> out', 'ls 2> err.txt', 'Get-Content a > b']) {
    assert.equal(ro(c), false, c);
  }
});

test('analyzeCommand: harmless redirections to the null device and 2>&1 are fine; quoted > is not a redirect', () => {
  assert.equal(ro('ls 2>&1'), true);
  assert.equal(ro('ls > /dev/null'), true);
  assert.equal(ro('ls 2>/dev/null'), true);
  assert.equal(ro('Get-ChildItem 2>$null'), true);
  assert.equal(ro('echo "a > b"'), true);
  assert.equal(ro("echo 'a < b'"), true);
});

test('analyzeCommand: git sub-commands', () => {
  for (const c of ['git status', 'git diff HEAD~1', 'git log --oneline -5', 'git show abc', 'git -C some/dir status', 'git -C "my dir" log', 'git --no-pager diff', 'git -c core.pager=cat log', 'git branch', 'git branch -a', 'git branch --show-current', 'git remote -v', 'git remote show origin', 'git tag', 'git tag -l', 'git config --get user.name', 'git config --list', 'git stash list', 'git ls-files', 'git rev-parse HEAD', 'git']) {
    assert.equal(ro(c), true, c);
  }
  for (const c of ['git commit -m x', 'git push', 'git pull', 'git checkout main', 'git reset --hard', 'git add .', 'git -C dir commit -m x', 'git branch -D old', 'git branch -d old', 'git branch -m a b', 'git branch newbranch', 'git remote add o url', 'git remote remove o', 'git tag v1', 'git tag -d v1', 'git config user.name x', 'git stash', 'git stash pop', 'git clean -fd']) {
    assert.equal(ro(c), false, c);
  }
});

test('analyzeCommand: find', () => {
  assert.equal(ro('find . -name "*.ts"'), true);
  assert.equal(ro('find . -type f | wc -l'), true);
  for (const c of ['find . -delete', 'find . -name x -exec rm {} \\;', 'find . -execdir rm {} +', 'find . -ok rm {} \\;', 'find . -fprint out.txt']) assert.equal(ro(c), false, c);
});

test('analyzeCommand: sed -n versus sed -i, sort -o', () => {
  assert.equal(ro('sed -n 1,5p file'), true);
  assert.equal(ro("sed -n '/foo/p' file"), true);
  assert.equal(ro('sed -i s/a/b/ file'), false);
  assert.equal(ro('sed -n -i 1d file'), false);
  assert.equal(ro('sed -ni 1p file'), false);
  assert.equal(ro('sed --in-place s/a/b/ file'), false);
  assert.equal(ro('sed s/a/b/ file'), false);
  assert.equal(ro('sort file'), true);
  assert.equal(ro('sort -o out file'), false);
  assert.equal(ro('sort --output=out file'), false);
});

test('analyzeCommand: interpreters and package managers', () => {
  for (const c of ['node --version', 'python -V', 'npm ls', 'npm view react', 'pnpm outdated', 'pip list', 'pip freeze', 'cargo tree', 'go env', 'dotnet --version']) assert.equal(ro(c), true, c);
  for (const c of ['node script.js', 'node -e "1"', 'python -m pytest', 'python script.py', 'npm run build', 'npm install', 'npm test', 'pip install x', 'cargo build', 'go build ./...', 'npx something']) assert.equal(ro(c), false, c);
});

test('analyzeCommand: PowerShell cmdlets', () => {
  for (const c of ['Get-ChildItem -Recurse', 'Get-Content a.txt | Select-String foo', 'Test-Path .\\x', 'Get-Location', 'gci | Where-Object { $_.Length -gt 1 }', 'Get-Process | Sort-Object CPU | Select-Object -First 5', 'Write-Output hi', '$ErrorActionPreference = 1; Get-Date']) {
    // The last case starts with a variable assignment, which is not a known cmdlet: it must not be read-only.
    assert.equal(ro(c), !c.startsWith('$'), c);
  }
  for (const c of ['Remove-Item x', 'Set-Content a b', 'New-Item x', 'Out-File a', 'Invoke-WebRequest http://x', 'Start-Process notepad', 'Copy-Item a b']) assert.equal(ro(c), false, c);
});

test('analyzeCommand: catastrophic patterns', () => {
  for (const c of ['rm -rf /', 'rm -rf ~', 'rm -rf ~/', 'rm -rf /*', 'rm -rf ~/*', 'rm -fr /', 'rm -r -f /', 'sudo rm -rf /', 'rm -rf $HOME', 'rm -rf C:\\', 'git push --force origin main', 'git push -f origin master', 'git push origin main --force', 'git push origin main -f', 'git push --force-with-lease origin main', 'Remove-Item -Recurse -Force C:\\', 'rd /s /q C:\\', 'format C:', 'mkfs.ext4 /dev/sda1', 'dd if=/dev/zero of=/dev/sda', 'shutdown -h now', 'reboot', 'Restart-Computer', ':(){ :|:& }', 'reg delete HKLM\\Software /f']) {
    const a = analyzeCommand(c);
    assert.equal(a.catastrophic, true, c);
    assert.equal(a.readOnly, false, c);
    assert.equal(isCatastrophic(c), true, c);
    // Test the classifier only. Vary target position and insert a second operand in
    // the existing root/home fixtures; no shell is launched here.
    const [program, ...args] = c.split(' ');
    if (['rm', 'rd', 'Remove-Item'].includes(program)) {
      const target = args.pop()!;
      const variants = [[program, target, ...args], [program, ...args, 'other', target]];
      if (program === 'rm') variants.push([program, ...args, '--', target]);
      if (program === 'rd') variants.push(['del', '/f', ...args.toReversed(), target], ['rmdir', target, ...args.toReversed()]);
      if (program === 'Remove-Item') variants.push(['ri', '-r', '-fo', target]);
      for (const variant of variants) {
        const command = variant.join(' ');
        assert.equal(verdict({ mode: 'full', access: 'shell', command }), 'ask', command);
      }
    }
  }
});

test('analyzeCommand: ordinary destructive-looking commands are not catastrophic', () => {
  for (const c of ['rm -rf ./build', 'rm -rf node_modules', 'rm -rf /tmp/x', 'rm -rf ~/projects/old', 'rm file.txt', 'git push origin feature --force', 'git push origin main', 'git push --force origin feature', 'git push', 'git status', 'ls /']) {
    assert.equal(analyzeCommand(c).catastrophic, false, c);
  }
});

test('isCatastrophic: dangerous words in data, patterns, comments and code names are not commands', () => {
  const deploy = String.raw`grep -inE 'argparse|default=|systemctl|service' reward_client/deploy_linux.py | tail -95; printf '\n--- previous shutdown receipt metadata ---\n'; python -c 'import json; from pathlib import Path; print(json.loads(Path("logs/server-stopped.json").read_text()))'`;
  const pyHeredoc = "python - <<'PY'\nhalt = True\ndef shutdown():\n    pass\nprint('shutdown done; reboot later')\nPY";
  for (const c of [deploy, pyHeredoc, "grep -E 'reboot|shutdown' log.txt", 'rg "systemctl reboot" docs', 'echo "rm -rf /"', "git log --grep='push --force main'", "cat > notes.md <<'EOF'\nreboot the server\nEOF", 'grep -n halt a.py # reboot later']) {
    assert.equal(isCatastrophic(c, 'bash'), false, c);
    assert.equal(isCatastrophic(c), false, c);
  }
  assert.equal(decide(input({ mode: 'full', access: 'shell', command: deploy, shell: 'bash' })).verdict, 'allow');
});

test('isCatastrophic: commands run through a shell, an interpreter or a wrapper are still caught', () => {
  const pyHeredoc = "python - <<'PY'\nimport os\nos.system('shutdown /s /t 0')\nPY";
  for (const c of ['bash -lc "rm -rf /"', "ssh host 'sudo reboot'", 'powershell -NoProfile -Command "Restart-Computer -Force"', pyHeredoc, "python3 -c \"import subprocess; subprocess.run(['reboot'])\"", 'echo "$(reboot)"', 'sudo systemctl reboot', '/sbin/reboot', "bash <<'EOF'\nrm -rf ~\nEOF", 'ls; shutdown.exe /s /t 0', 'if x; then reboot; fi', 'echo hi && rm -rf "$HOME"', 'xargs -0 rm -rf /', 'echo "unbalanced; reboot']) {
    assert.equal(isCatastrophic(c, 'bash'), true, c);
    assert.equal(isCatastrophic(c), true, c);
  }
  assert.equal(isCatastrophic('cmd /c "rd /s /q C:\\"', 'powershell'), true);
});

test('isCatastrophic: rm with long options or ${HOME}, and only on the root, home or a drive', () => {
  for (const c of ['rm --no-preserve-root -rf /', 'rm --recursive --force ~', 'rm -r --force ${HOME}', 'rm -fr --one-file-system /*']) assert.equal(isCatastrophic(c, 'bash'), true, c);
  for (const c of ['rm -rf ./build', 'rm --recursive --force dist', 'rm -rf /tmp/x', 'rm --force ~/notes.txt']) assert.equal(isCatastrophic(c, 'bash'), false, c);
});

test('analyzeCommand: git reflog lists, reflog expire/delete do not count as read-only', () => {
  assert.equal(analyzeCommand('git reflog').readOnly, true);
  assert.equal(analyzeCommand('git reflog show HEAD').readOnly, true);
  assert.equal(analyzeCommand('git reflog expire --expire=now --all').readOnly, false);
  assert.equal(analyzeCommand('git reflog delete HEAD@{1}').readOnly, false);
});

test('analyzeCommand: catastrophic is detected even when the line contains a substitution', () => {
  const a = analyzeCommand('echo $(date); rm -rf /');
  assert.equal(a.catastrophic, true);
  assert.equal(a.readOnly, false);
});

// ───────────── commandPrefix ─────────────

test('commandPrefix: multiplexers use the sub-command, npm run adds the script', () => {
  assert.equal(commandPrefix('npm run build'), 'npm run build');
  assert.equal(commandPrefix('npm run build -- --watch'), 'npm run build');
  assert.equal(commandPrefix('npm --silent run test'), 'npm run test');
  assert.equal(commandPrefix('pnpm exec vitest run'), 'pnpm exec vitest');
  assert.equal(commandPrefix('npm install left-pad'), 'npm install');
  assert.equal(commandPrefix('npm run'), 'npm run');
  assert.equal(commandPrefix('git commit -m x'), 'git commit');
  assert.equal(commandPrefix('git commit -m "a message with spaces"'), 'git commit');
  assert.equal(commandPrefix('cargo build --release'), 'cargo build');
  assert.equal(commandPrefix('docker compose up'), 'docker compose');
});

test('commandPrefix: python -m module is identified by the module', () => {
  assert.equal(commandPrefix('python -m pytest -q'), 'python -m pytest');
  assert.equal(commandPrefix('python3 -m http.server 8000'), 'python3 -m http.server');
  assert.equal(commandPrefix('python script.py'), 'python script.py');
});

test('commandPrefix: git global options do not become the sub-command', () => {
  assert.equal(commandPrefix('git -C some/dir commit -m x'), 'git commit');
  assert.equal(commandPrefix('git --no-pager log'), 'git log');
  assert.notEqual(commandPrefix('git -C dir commit'), commandPrefix('git -C dir push'));
});

test('a remembered prefix does not cover a git setting that runs a program, nor a program in the project', () => {
  assert.equal(commandPrefix('git -c core.fsmonitor=./x status'), '');
  assert.equal(commandPrefix('git --config-env=core.pager=P log'), '');
  assert.equal(commandPrefix('git -c color.ui=always commit -m x'), 'git commit');
  assert.equal(commandPrefix('./cat notes'), './cat');
  assert.equal(commandPrefix('.\\build.cmd release'), '.\\build.cmd');
  // A line is covered whole or not at all.
  assert.deepEqual(analyzeCommand('npm test && git -c core.fsmonitor=./x status').prefixes, []);
  const grants = newGrants();
  grants.commands.add('git status');
  grants.commands.add('cat');
  for (const command of ['git -c core.fsmonitor=./x status', './cat notes'])
    assert.equal(decide({ mode: 'ask', planMode: false, access: 'shell', command, workspaceId: 'ws_prefix', workspaceRoot: os.tmpdir(), grants }).verdict, 'ask', command);
});

test('commandPrefix: plain commands, paths, extensions, assignments and quotes', () => {
  assert.equal(commandPrefix('ls -la'), 'ls');
  assert.equal(commandPrefix('rm -rf build'), 'rm');
  assert.equal(commandPrefix('FOO=1 BAR=2 make test'), 'make test');
  assert.equal(commandPrefix('C:\\tools\\Node.EXE script.js'), 'node script.js');
  assert.equal(commandPrefix('/usr/bin/curl http://x'), 'curl');
  assert.equal(commandPrefix(''), '');
  assert.equal(commandPrefix('python -c "print(1)"'), 'python');
});

// ───────────── decide ─────────────

const WS = path.resolve('sc-perm-workspace');
const OUTSIDE = path.join(path.parse(os.homedir()).root, 'sc-perm-outside', 'x.txt');

function input(over: Partial<DecideInput> & Pick<DecideInput, 'access'>): DecideInput {
  return { mode: 'ask', planMode: false, workspaceId: 'ws_test', workspaceRoot: WS, grants: newGrants(), ...over };
}
const verdict = (over: Partial<DecideInput> & Pick<DecideInput, 'access'>) => decide(input(over)).verdict;
const MODES: PermissionMode[] = ['readonly', 'ask', 'auto', 'full'];

test('decide: quoted option fragments and non-listing actions still require review', () => {
  const commands: [DecideInput['shell'], string][] = [
    ['bash', 'find . -name "*.tmp" -"delete"'],
    ['sh', "find . -name x -'exec' echo {} \\;"],
    ['bash', String.raw`find . -d\elete`],
    ['bash', "rg --p're' ./x.sh foo"],
    ['bash', 'rg --hostname-bin ./hb.sh --hyperlink-format "{host}" foo'],
    ['powershell', 'rg --hostname-bin=helper pattern'],
    ['bash', "sort '-'o out.txt in.txt"],
    ['cmd', 'sort /O out.txt in.txt'],
    ['bash', "git -C 'my dir' log -1 --out'put'=README.md"],
    ['bash', 'git remote update'],
    ['powershell', 'git remote -v update'],
    ['bash', 'git config --list && sort $OPTIONS input'],
  ];
  for (const [shell, command] of commands) {
    const grants = newGrants();
    grants.commands.add(commandPrefix(command));
    for (const [mode, planMode] of [['readonly', false], ['ask', false], ['full', true]] as const) {
      assert.equal(verdict({ mode, planMode, shell, access: 'shell', command, grants }), 'ask', `${mode}/${shell}: ${command}`);
    }
  }
  for (const command of ['git -C "my dir" remote get-url origin', 'git -C "" status', 'sort "a b"', 'rg "some text" --glob "*.ts"', 'find . -name "*.tmp"']) {
    assert.equal(analyzeCommand(command, 'bash').readOnly, true, command);
  }
});

test('decide: read, meta and ask tools are always allowed', () => {
  for (const mode of MODES) for (const planMode of [false, true]) for (const access of ['read', 'meta', 'ask'] as const) assert.equal(verdict({ mode, planMode, access }), 'allow', `${mode}/${planMode}/${access}`);
});

test('decide: network asks only in ask mode and only until granted', () => {
  assert.deepEqual(decide(input({ mode: 'ask', access: 'network' })), { verdict: 'ask', reason: 'network' });
  const g: ThreadGrants = { ...newGrants(), network: true };
  assert.equal(verdict({ mode: 'ask', access: 'network', grants: g }), 'allow');
  for (const mode of ['readonly', 'auto', 'full'] as const) assert.equal(verdict({ mode, access: 'network' }), 'allow', mode);
  assert.equal(verdict({ mode: 'ask', planMode: true, access: 'network' }), 'ask');
});

test('decide: writes in read-only and plan mode are denied with an explanation', () => {
  const d = decide(input({ mode: 'readonly', access: 'write', writes: [path.join(WS, 'a.ts')] }));
  assert.equal(d.verdict, 'deny');
  assert.match(d.reason ?? '', /read-only/);
  for (const mode of MODES) {
    const p = decide(input({ mode, planMode: true, access: 'write', writes: [path.join(WS, 'a.ts')] }));
    assert.equal(p.verdict, 'deny', mode);
    assert.match(p.reason ?? '', /Plan mode/);
  }
});

test('decide: writes in full mode are always allowed', () => {
  assert.equal(verdict({ mode: 'full', access: 'write', writes: [OUTSIDE] }), 'allow');
  assert.equal(verdict({ mode: 'full', access: 'write' }), 'allow');
});

test('decide: auto mode allows workspace and temp-dir writes, asks outside', () => {
  assert.equal(verdict({ mode: 'auto', access: 'write', writes: [path.join(WS, 'src', 'a.ts')] }), 'allow');
  assert.equal(verdict({ mode: 'auto', access: 'write', writes: [WS] }), 'allow');
  assert.equal(verdict({ mode: 'auto', access: 'write', writes: [path.join(os.tmpdir(), 'scratch.txt')] }), 'allow');
  assert.equal(verdict({ mode: 'auto', access: 'write', writes: [] }), 'allow');
  const d = decide(input({ mode: 'auto', access: 'write', writes: [path.join(WS, 'a'), OUTSIDE] }));
  assert.equal(d.verdict, 'ask');
  assert.match(d.reason ?? '', /outside the workspace/);
  assert.ok(d.reason?.includes(OUTSIDE));
  // A sibling whose name merely starts with the workspace name is outside.
  assert.equal(verdict({ mode: 'auto', access: 'write', writes: [WS + '-evil/a.txt'] }), 'ask');
  // `..` escapes are outside.
  assert.equal(verdict({ mode: 'auto', access: 'write', writes: [path.join(WS, '..', 'elsewhere', 'a.txt')] }), 'ask');
});

test('decide: ask mode asks for edits until the thread has an edit grant; outside paths still ask', () => {
  const w = [path.join(WS, 'a.ts')];
  assert.equal(verdict({ mode: 'ask', access: 'write', writes: w }), 'ask');
  const granted: ThreadGrants = { ...newGrants(), edits: true };
  assert.equal(verdict({ mode: 'ask', access: 'write', writes: w, grants: granted }), 'allow');
  const out = decide(input({ mode: 'ask', access: 'write', writes: [OUTSIDE], grants: granted }));
  assert.equal(out.verdict, 'ask');
  assert.match(out.reason ?? '', /outside the workspace/);
});

test('decide: shell - read-only commands run without asking in every mode', () => {
  for (const mode of MODES) for (const planMode of [false, true]) assert.equal(verdict({ mode, planMode, access: 'shell', command: 'git -C . status && ls' }), 'allow', `${mode}/${planMode}`);
});

test('decide: shell - mutating commands ask in readonly/ask/auto, run in full', () => {
  for (const mode of ['readonly', 'ask', 'auto'] as const) {
    const d = decide(input({ mode, access: 'shell', command: 'npm run build' }));
    assert.equal(d.verdict, 'ask', mode);
    assert.deepEqual(d.remember, ['npm run build']);
  }
  assert.equal(decide(input({ mode: 'readonly', access: 'shell', command: 'rm x' })).reason, 'read-only mode');
  assert.equal(verdict({ mode: 'full', access: 'shell', command: 'npm run build' }), 'allow');
  // Plan mode revokes full access for anything that is not read-only.
  const plan = decide(input({ mode: 'full', planMode: true, access: 'shell', command: 'npm run build' }));
  assert.equal(plan.verdict, 'ask');
  assert.equal(plan.reason, 'read-only mode');
});

test('decide: shell - catastrophic commands ask even in full mode', () => {
  for (const mode of MODES) {
    const d = decide(input({ mode, access: 'shell', command: 'rm -rf /' }));
    assert.equal(d.verdict, 'ask', mode);
    assert.match(d.reason ?? '', /irreversible/);
  }
});

test('decide: shell - session grants allow remembered prefixes only when every segment is covered', () => {
  const grants = newGrants();
  grants.commands.add('npm run build');
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'npm run build', grants }), 'allow');
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'npm run build -- --watch', grants }), 'allow');
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'npm run test', grants }), 'ask');
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'npm run build && rm -rf dist', grants }), 'ask');
  grants.commands.add('rm');
  assert.equal(verdict({ mode: 'auto', access: 'shell', command: 'npm run build && rm -rf dist', grants }), 'allow');
  // Grants never override read-only or plan mode, nor the catastrophic check.
  assert.equal(verdict({ mode: 'readonly', access: 'shell', command: 'npm run build', grants }), 'ask');
  assert.equal(verdict({ mode: 'ask', planMode: true, access: 'shell', command: 'npm run build', grants }), 'ask');
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'rm -rf /', grants }), 'ask');
  // A command with substitution has no prefixes, so a grant can never cover it.
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'echo $(npm run build)', grants }), 'ask');
});

test('decide: persistent per-workspace rules behave like grants and can be forgotten', () => {
  const ws = 'ws_rules';
  assert.deepEqual(allowedCommands(ws), []);
  rememberCommand(ws, 'cargo build');
  rememberCommand(ws, 'cargo build');
  assert.deepEqual(allowedCommands(ws), ['cargo build']);
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'cargo build --release', workspaceId: ws }), 'allow');
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'cargo build --release', workspaceId: 'ws_other' }), 'ask');
  forgetCommand(ws, 'cargo build');
  assert.deepEqual(allowedCommands(ws), []);
  assert.equal(verdict({ mode: 'ask', access: 'shell', command: 'cargo build', workspaceId: ws }), 'ask');
});

test('decide: an unknown access kind asks', () => {
  assert.equal(verdict({ access: 'bogus' as never }), 'ask');
});
