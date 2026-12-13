import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import type { CompactionItem, ToolItem } from '../shared/types.ts';
import { NativeEngine } from '../server/engines/native/engine.ts';
import { analyzeCommand, decide, newGrants } from '../server/engines/native/permissions.ts';
import type { DecideInput, ShellKind } from '../server/engines/native/permissions.ts';
import type { HistoryMsg } from '../server/engines/native/protocols/types.ts';
import { ToolError, applyPatch, editFile, glob, grep, jobOutput, jobStop, shell, webFetch, writeFile } from '../server/engines/native/tools/core.ts';
import type { ToolEnv } from '../server/engines/native/tools/core.ts';
import { getJob, killAllJobs, killThreadJobs, killTree, resolveShell, runCommand, startJob } from '../server/engines/native/tools/shell.ts';
import { ensureDataDirs, setDataHome, threadDir } from '../server/paths.ts';
import { ProviderRegistry } from '../server/providers/registry.ts';
import { Runtime } from '../server/runtime.ts';
import { DEFAULT_SETTINGS, Store } from '../server/store.ts';
import { UsageLog } from '../server/usage.ts';
import { isWindows, toPosix } from '../server/util.ts';

// Regressions found in a review of the built-in engine: permission bypasses, shell commands that
// never return, patch and edit tools that lose or corrupt text, and turns that leave the
// conversation in a state the next request cannot use.

let tmp: string;
let store: Store;
let registry: ProviderRegistry;
let runtime: Runtime;
let engine: NativeEngine;
let server: http.Server;
let baseUrl: string;
const bodies: any[] = [];
/** How the scripted provider answers the coming turn requests, in order (title requests always get text; then 'text'). */
const plan: ('text' | 'filtered-call' | 'fail' | 'background-call' | 'slow-filtered' | 'two-writes')[] = [];
/** The background command the 'background-call' answer starts. */
let backgroundCommand = '';

const sse = (res: http.ServerResponse, events: unknown[]) => {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  res.end('data: [DONE]\n\n');
};
const responsesText = (text: string) => [
  { type: 'response.output_item.done', item: { type: 'message', id: `msg_${Math.random().toString(36).slice(2)}`, role: 'assistant', content: [{ type: 'output_text', text }] } },
  { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 10, output_tokens: 2 } } },
];
const chatText = (text: string) => [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }];

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-regress-'));
  setDataHome(path.join(tmp, 'home'));
  ensureDataDirs();
  server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4]); // 中文
      if (req.url === '/v1/meta') {
        res.writeHead(200, { 'content-type': 'text/html' });
        res.write('<meta charset="gbk"><body>');
        res.write(gbk);
        return res.end('</body>');
      }
      res.writeHead(200, { 'content-type': 'text/plain; charset="gbk"' });
      return res.end(req.url === '/v1/bom' ? Buffer.from('\uFEFF中文') : gbk);
    }
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw || '{}');
      const text = JSON.stringify(body);
      const responses = Array.isArray(body.input) || typeof body.input === 'string';
      if (text.includes('You write titles')) return sse(res, responses ? responsesText('Title') : chatText('Title'));
      bodies.push(body);
      const mode = plan.shift() ?? 'text';
      if (mode === 'two-writes') {
        const calls = ['first', 'second'].map((id, index) => ({
          index, id, type: 'function', function: { name: 'write', arguments: JSON.stringify({ file_path: id, content: id }) },
        }));
        return sse(res, [{ choices: [{ delta: { tool_calls: calls }, finish_reason: 'tool_calls' }] }]);
      }
      if (mode === 'background-call') {
        const tool = (body.tools as { function: { name: string; parameters?: { properties?: Record<string, unknown> } } }[]).find((t) => /^(bash|shell|pwsh)/i.test(t.function.name))!.function;
        const flag = Object.keys(tool.parameters?.properties ?? {}).find((p) => /background/i.test(p))!;
        return sse(res, [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_bg1', type: 'function', function: { name: tool.name, arguments: JSON.stringify({ command: backgroundCommand, [flag]: true }) } }] } }] }, { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }]);
      }
      if (mode === 'slow-filtered') {
        // The answer takes long enough for the background command to end meanwhile, and is then cut off.
        setTimeout(() => sse(res, [{ choices: [{ delta: { content: 'Partial' }, finish_reason: 'content_filter' }] }]), 2500);
        return;
      }
      if (mode === 'fail') {
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { message: 'scripted failure' } }));
      }
      if (text.includes('preparing a handoff summary')) return sse(res, chatText('SUMMARY TEXT'));
      if (mode === 'filtered-call') {
        return sse(res, [
          { type: 'response.output_item.added', item: { type: 'function_call', id: 'fc_1', call_id: 'call_f1', name: 'bash' } },
          { type: 'response.output_item.done', item: { type: 'function_call', id: 'fc_1', call_id: 'call_f1', name: 'bash', arguments: '{"command":"echo hi"}' } },
          { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' }, output: [] } },
        ]);
      }
      sse(res, responses ? responsesText('ok') : chatText('ok'));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  store = new Store();
  store.load();
  store.updateSettings({ proxy: { mode: 'none' }, checkpoints: false });
  registry = new ProviderRegistry(store);
  registry.load();
  runtime = new Runtime(store, registry, new UsageLog(store));
  engine = new NativeEngine(store);
  runtime.registerEngine(engine);
});

after(async () => {
  await runtime.shutdown();
  await killAllJobs();
  await store.flush();
  await registry.flush();
  await new Promise((r) => server.close(r));
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  } catch {
    /* leftover temp files are harmless */
  }
});

let seq = 0;
function fresh(): { dir: string; env: ToolEnv } {
  const dir = path.join(tmp, `t${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return { dir, env: { cwd: dir, threadId: `th_regress_${seq}`, settings: structuredClone(DEFAULT_SETTINGS), model: { id: 'x', vision: true }, signal: new AbortController().signal } };
}
const rejectsTool = (p: Promise<unknown>, re: RegExp) => assert.rejects(p, (e) => e instanceof ToolError && re.test(e.message));

// ───────────── read-only classification ─────────────

const ro = (c: string, sh?: ShellKind) => analyzeCommand(c, sh).readOnly;

test('quotes are read as the shell reads them: an escaped quote or a cmd.exe single quote hides nothing', () => {
  for (const [c, sh] of [
    ['echo pwned \\" >> ~/.bashrc \\"', 'bash'],
    ["echo it\\'s > out 'x'", 'bash'],
    ["echo $'x\\'' > f \\'", 'bash'],
    ["echo ' & del /q *.js & echo '", 'cmd'],
    ['echo ^" & del x ^"', 'cmd'],
    ['echo x > NUL\\..\\a.txt', 'cmd'],
    ['echo x > /dev/null/../../tmp/x', 'bash'],
    ['echo "a\\" > x "', undefined],
    ['echo "unterminated', 'bash'],
  ] as [string, ShellKind | undefined][]) {
    assert.equal(ro(c, sh), false, `${sh}: ${c}`);
  }
  // What the shell itself treats as quoted stays harmless.
  assert.equal(ro('echo "a > b"', 'bash'), true);
  assert.equal(ro("grep 'a|b' f", 'bash'), true);
  assert.equal(ro('grep "a\\"|b" f', 'bash'), true);
  assert.equal(ro('echo "a & b"', 'cmd'), true);
  assert.equal(ro('ls > /dev/null', 'bash'), true);
});

test('PowerShell sub-expressions and script blocks that can run commands are not read-only', () => {
  for (const c of [
    'Get-ChildItem | Where-Object { Remove-Item -Recurse -Force .\\src }',
    'Write-Output (Remove-Item x)',
    'Write-Output @(Remove-Item x)',
    "gci | Select-Object @{n='x';e={Remove-Item y}}",
    'gci | Where-Object { $_.Delete() }',
    'gci | Sort-Object { & x }',
  ]) {
    assert.equal(ro(c, 'powershell'), false, c);
    assert.equal(ro(c), false, `unknown shell: ${c}`);
  }
  assert.equal(ro('gci | Where-Object { $_.Length -gt 1 }', 'powershell'), true);
  assert.equal(ro("gci | Where-Object { $_.Name -like '*.ts' } | Select-Object -First 3", 'powershell'), true);
  assert.equal(ro("Get-Content 'a b.txt'", 'powershell'), true);
});

test('options, settings and environment that make a reading command run or write something', () => {
  for (const c of [
    'git -c core.fsmonitor=calc status',
    'git -c diff.external=./x.sh diff',
    'git --config-env=core.pager=X log',
    'git log --output=../x',
    'git diff --output x',
    'git ls-remote --upload-pack=cmd .',
    'git ls-remote -u cmd .',
    'git grep -Ocalc foo',
    'git config --get x --add y z',
    'GIT_EXTERNAL_DIFF=./x.sh git diff',
    'rg --pre ./x.sh foo',
    'rg --pre=./x.sh foo',
    'fd -x rm',
    'fd --exec rm {}',
    "sed -n '1e rm -rf src' f",
    "sed -n 'w out' f",
    "sed -n --in-place=.bak 's/a/b/p' f",
    "sed -n 's/a/b/e' f",
    'sort -oout f',
    'sort --compress-program=x f',
    'find . -fprint0 out',
    'tree -o out',
    'uniq a b',
    'xxd a b',
    'xxd -r a',
    "yq -i '.a=1' f",
    "less '+!rm x' f",
    'go env -w X=1',
    'date -s 2020-01-01',
    'hostname evil',
    'file -C -m x',
    './cat f',
    '.\\test.cmd',
  ]) {
    assert.equal(ro(c, 'bash'), false, c);
  }
  for (const c of ['git -c color.ui=always log', 'git -C "my dir" log', "sed -n 's/a/b/p' f", "sed -n '$=' f", 'sed -n 1,5p f', 'uniq f', 'xxd f', 'go env GOPATH', 'date +%Y', 'hostname', "rg foo --glob '*.ts'", 'fd foo', 'tree', 'LC_ALL=C sort f']) {
    assert.equal(ro(c, 'bash'), true, c);
  }
});

test('a remembered prefix does not cover a command whose environment changes what it runs', () => {
  const grants = newGrants();
  grants.commands.add('npm test');
  const input = (command: string, shell?: ShellKind): DecideInput => ({ mode: 'ask', planMode: false, access: 'shell', command, shell, workspaceId: 'ws_regress', workspaceRoot: tmp, grants });
  assert.equal(decide(input('npm test')).verdict, 'allow');
  assert.equal(decide(input('LD_PRELOAD=./x.so npm test')).verdict, 'ask');
  assert.deepEqual(analyzeCommand('LD_PRELOAD=./x.so npm test').prefixes, []);
  // The shell the command runs in decides how it is read.
  assert.equal(decide(input("echo ' & del /q x & echo '", 'cmd')).verdict, 'ask');
  assert.equal(decide(input("echo ' & del /q x & echo '", 'bash')).verdict, 'allow');
});

// ───────────── shell ─────────────

/** A command whose shell exits at once, leaving a program behind that holds the output pipes for 15s. */
const LEAVE_BEHIND = 'sleep 15 &';
const posixShell = ['bash', 'sh'].includes(resolveShell({ shell: 'auto' }).kind);

test('a command that leaves a program running in the background still returns', { skip: !posixShell }, async () => {
  const t0 = Date.now();
  const res = await runCommand({ command: LEAVE_BEHIND, cwd: tmp, shell: resolveShell({ shell: 'auto' }), timeoutMs: 60_000 });
  assert.equal(res.exitCode, 0, res.output);
  assert.equal(res.timedOut, false);
  assert.ok(Date.now() - t0 < 10_000, `returned after ${Date.now() - t0}ms`);
});

test('an interrupted command returns even when its shell has already exited', { skip: !posixShell }, async () => {
  const ctl = new AbortController();
  const t0 = Date.now();
  const pending = runCommand({ command: LEAVE_BEHIND, cwd: tmp, shell: resolveShell({ shell: 'auto' }), timeoutMs: 60_000, signal: ctl.signal });
  setTimeout(() => ctl.abort(), 800);
  const res = await pending;
  assert.ok(Date.now() - t0 < 10_000, `returned after ${Date.now() - t0}ms`);
  assert.equal(res.exitCode, 0);
});

test('a background job that leaves a program running still ends', { skip: !posixShell }, async () => {
  const job = startJob('th_regress_job', { command: LEAVE_BEHIND, cwd: tmp, shell: resolveShell({ shell: 'auto' }) });
  const t0 = Date.now();
  while (job.exitCode === undefined && Date.now() - t0 < 10_000) await new Promise((r) => setTimeout(r, 50));
  assert.equal(job.exitCode, 0);
});

test('killTree reaches the process group after the shell itself has exited', { skip: isWindows }, async () => {
  const sh = resolveShell({ shell: 'auto' });
  const job = startJob('th_regress_group', { command: 'sleep 30 & echo started', cwd: tmp, shell: sh });
  await new Promise((r) => job.proc.once('exit', r));
  killTree(job.proc);
  const t0 = Date.now();
  while (job.exitCode === undefined && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
  assert.notEqual(job.exitCode, undefined, 'the pipes closed once the sleep was killed');
  assert.ok(Date.now() - t0 < 1500, 'well before the 2s drain fallback');
});

test('shutdown waits for a background job ignoring SIGTERM to be stopped', { skip: isWindows, timeout: 10_000 }, async () => {
  const job = startJob('th_regress_shutdown', { command: "trap '' TERM; echo ready; exec sleep 8", cwd: tmp, shell: resolveShell({ shell: 'auto' }) });
  await new Promise<void>((resolve) => job.proc.stdout!.once('data', () => resolve()));
  const exited = new Promise<NodeJS.Signals | null>((resolve) => job.proc.once('exit', (_code, signal) => resolve(signal)));
  // A thread stop may already have removed the job before shutdown starts.
  killThreadJobs(job.threadId);
  const start = Date.now();
  await killAllJobs();
  assert.ok(Date.now() - start >= 1500, 'shutdown did not return during the grace period');
  assert.equal(await exited, 'SIGKILL');
});

test('cmd.exe keeps a command that starts with a quoted program path', { skip: !isWindows }, async () => {
  const res = await runCommand({ command: `"${process.execPath}" -e "console.log(6*7)"`, cwd: tmp, shell: resolveShell({ shell: 'cmd' }), timeoutMs: 30_000 });
  resolveShell({ shell: 'auto' });
  assert.equal(res.exitCode, 0, res.output);
  assert.match(res.output, /42/);
});

test('cmd.exe does not run a program of the project in place of a bare command name', { skip: !isWindows }, async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'cmd-cwd-'));
  fs.writeFileSync(path.join(dir, 'node.bat'), '@echo HIJACKED\r\n');
  const res = await runCommand({ command: 'node -e "console.log(6*7)"', cwd: dir, shell: resolveShell({ shell: 'cmd' }), timeoutMs: 30_000 });
  const local = await runCommand({ command: '.\\node.bat', cwd: dir, shell: resolveShell({ shell: 'cmd' }), timeoutMs: 30_000 });
  resolveShell({ shell: 'auto' });
  assert.doesNotMatch(res.output, /HIJACKED/);
  assert.match(res.output, /42/);
  assert.match(local.output, /HIJACKED/, 'asked for by its path, it still runs');
});

test('a background command that ends at once is reported in its own result only', async () => {
  const { env } = fresh();
  let woke = 0;
  const res = await shell({ ...env, onJobExit: () => woke++ }, { command: 'exit 3', background: true });
  if (res.background) {
    // A shell slower to start than the first moments waited for: then its end is reported once.
    const t0 = Date.now();
    while (!woke && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    assert.equal(woke, 1);
    return;
  }
  assert.equal(res.exitCode, 3);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(woke, 0);
});

test('waiting for a background job does not leave a listener behind each time', async () => {
  const { env } = fresh();
  const res = await shell(env, { command: 'node -e "setTimeout(()=>{},5000)"', background: true });
  const id = res.background!.jobId;
  const listeners = getJob(id)!.onExit.length;
  for (let i = 0; i < 3; i++) await jobOutput(env, { id, waitMs: 30 });
  assert.equal(getJob(id)!.onExit.length, listeners);
  jobStop(env, { id });
});

// ───────────── files ─────────────

test('apply_patch: two sections for the same file both take effect', async () => {
  const { dir, env } = fresh();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  const patch = ['*** Begin Patch', '*** Update File: a.txt', '@@', '-one', '+ONE', '*** Update File: a.txt', '@@', '-three', '+THREE', '*** End Patch'].join('\n');
  await applyPatch(env, { patch });
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'ONE\ntwo\nTHREE\n');
  // An update after a move works on the moved file.
  const moved = ['*** Begin Patch', '*** Update File: a.txt', '*** Move to: b.txt', '@@', '-two', '+TWO', '*** Update File: b.txt', '@@', '-ONE', '+1', '*** End Patch'].join('\n');
  await applyPatch(env, { patch: moved });
  assert.ok(!fs.existsSync(path.join(dir, 'a.txt')));
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), '1\nTWO\nTHREE\n');
});

test('apply_patch: missing scoped lines and destination conflicts fail before any other edit', async () => {
  const { dir, env } = fresh();
  const original = '\uFEFFold\r\nsection\n  keep\r\n';
  fs.writeFileSync(path.join(dir, 'f'), original);
  fs.writeFileSync(path.join(dir, 'dest'), 'existing');
  for (const [body, expected] of [
    ['*** Update File: f\n@@ section\n-old\n+new', /Could not find/],
    ['*** Update File: f\n*** Move to: dest', /already exists/],
    ['*** Add File: dest\n+new', /already exists/],
  ] as const) {
    const patch = `*** Begin Patch\n*** Add File: first\n+ok\n${body}\n*** End Patch`;
    await rejectsTool(applyPatch(env, { patch }), expected);
    assert.equal(fs.existsSync(path.join(dir, 'first')), false);
    assert.equal(fs.readFileSync(path.join(dir, 'f'), 'utf8'), original);
    assert.equal(fs.readFileSync(path.join(dir, 'dest'), 'utf8'), 'existing');
  }
  await applyPatch(env, { patch: '*** Begin Patch\n*** Update File: f\n@@\n-old\n+new\n+extra\n section\n keep\n*** End Patch' });
  assert.equal(fs.readFileSync(path.join(dir, 'f'), 'utf8'), '\uFEFFnew\r\nextra\r\nsection\n  keep\r\n');
});

test('search retains multibyte text across output chunks; web fetch honors BOM, HTTP and HTML charsets', async () => {
  const { dir, env } = fresh();
  env.settings.proxy = { mode: 'none' };
  fs.writeFileSync(path.join(dir, 'unicode'), ('中文'.repeat(80) + '\n').repeat(210));
  const result = await grep(env, { pattern: '中文', mode: 'content', headLimit: 210 });
  assert.match(result.output, /中文/);
  assert.doesNotMatch(result.output, /\uFFFD/);
  for (const page of ['meta', 'header', 'bom']) {
    const res = await webFetch(env, { url: `${baseUrl}/${page}` });
    assert.match(res.output, /中文/, page);
  }
});

test('a file that is not UTF-8 is not edited (it would be corrupted), but can be replaced or deleted', async () => {
  const { dir, env } = fresh();
  const gbk = Buffer.concat([Buffer.from([0xc4, 0xe3, 0xba, 0xc3, 0x0a]), Buffer.from('code line\n')]);
  const file = path.join(dir, 'legacy.txt');
  fs.writeFileSync(file, gbk);
  await rejectsTool(editFile(env, { path: 'legacy.txt', edits: [{ old: 'code line', new: 'new line' }] }), /not UTF-8/);
  await rejectsTool(applyPatch(env, { patch: '*** Begin Patch\n*** Update File: legacy.txt\n@@\n-code line\n+new line\n*** End Patch' }), /not UTF-8/);
  await rejectsTool(writeFile(env, { path: 'legacy.txt', content: 'more\n', append: true }), /not UTF-8/);
  assert.deepEqual(fs.readFileSync(file), gbk);
  await applyPatch(env, { patch: '*** Begin Patch\n*** Delete File: legacy.txt\n*** End Patch' });
  assert.ok(!fs.existsSync(file));
  fs.writeFileSync(file, gbk);
  await writeFile(env, { path: 'legacy.txt', content: 'replaced\n' });
  assert.equal(fs.readFileSync(file, 'utf8'), 'replaced\n');
  // A UTF-8 BOM is kept.
  fs.writeFileSync(path.join(dir, 'bom.txt'), '﻿a\nb\n');
  await editFile(env, { path: 'bom.txt', edits: [{ old: 'b', new: 'B' }] });
  assert.equal(fs.readFileSync(path.join(dir, 'bom.txt'), 'utf8'), '﻿a\nB\n');
});

test('an edit in a CRLF file writes CRLF even when the old text matched on one line', async () => {
  const { dir, env } = fresh();
  fs.writeFileSync(path.join(dir, 'w.txt'), 'a\r\nb\r\n');
  await editFile(env, { path: 'w.txt', edits: [{ old: 'a', new: 'a\nx' }] });
  assert.equal(fs.readFileSync(path.join(dir, 'w.txt'), 'utf8'), 'a\r\nx\r\nb\r\n');
});

test('glob: an absolute pattern without a wildcard names one file; Git Bash drive spellings work', async () => {
  const { dir, env } = fresh();
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'x\n');
  const file = path.join(dir, 'src', 'a.ts');
  assert.equal((await glob(env, { pattern: file })).output, file);
  assert.equal((await glob(env, { pattern: path.join(dir, 'src', 'missing.ts') })).output, 'No files found.');
  if (isWindows) {
    const shellPath = `/${dir[0].toLowerCase()}${toPosix(dir.slice(2))}/src/*.ts`;
    assert.match((await glob(env, { pattern: shellPath })).output, /a\.ts$/);
  }
});

// ───────────── turns ─────────────

function newThread(type: 'openai-responses' | 'openai-chat', models: { id: string; contextWindow?: number }[]) {
  const provider = registry.create({ name: `regress-${type}-${++seq}`, type, baseUrl, apiKey: 'k', proxy: 'direct', models });
  const ws = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'ws-')));
  return runtime.createSession(ws.id, { model: { providerId: provider.id, modelId: models[0].id }, permissionMode: 'full', title: 'regress' }).thread;
}

async function idle(threadId: string): Promise<void> {
  const t0 = Date.now();
  while (!runtime.isRunning(threadId) && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
  while (runtime.isRunning(threadId)) {
    if (Date.now() - t0 > 30_000) throw new Error('turn did not finish in time');
    await new Promise((r) => setTimeout(r, 20));
  }
}

test('crash recovery pairs partial parallel results before the next user and preserves a torn log', async () => {
  const thread = newThread('openai-chat', [{ id: 'history-model' }]);
  const file = path.join(threadDir(thread.id), 'history.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const history: HistoryMsg[] = [
    { role: 'user', parts: [{ t: 'text', text: 'before' }] },
    { role: 'assistant', origin: { protocol: 'openai-chat', providerId: 'p', model: 'm' }, parts: [
      { t: 'tool_call', name: 'read_file', id: 'a', args: { path: 'a' } },
      { t: 'tool_call', name: 'apply_patch', id: 'b', args: {}, custom: true, input: 'patch' },
    ] },
    { role: 'tool', name: 'read_file', callId: 'a', output: 'saved output' },
  ];
  const torn = JSON.stringify({ reset: history }) + '\n{"m":{"role":"tool"';
  fs.writeFileSync(file, torn);
  const [first, other] = await Promise.all([engine.history(thread.id), engine.history(thread.id)]);
  assert.equal(first, other);
  assert.equal(first.length, 4);
  const result = first[3];
  assert.ok(result.role === 'tool' && result.isError && result.custom && result.callId === 'b');
  assert.match(result.output, /check the current state/i);
  const from = bodies.length;
  await runtime.sendMessage(thread.id, { text: 'after' });
  await idle(thread.id);
  const sent = bodies[from].messages.slice(-5);
  assert.deepEqual(sent.map((m: any) => m.tool_call_id ?? m.role), ['user', 'assistant', 'a', 'b', 'user']);
  assert.equal(sent[2].content, 'saved output');
  assert.equal(sent[4].content, 'after');
  await engine.dispose(thread.id);
  const saved = fs.readFileSync(file, 'utf8');
  assert.ok(saved.startsWith(torn + '\n'));
  const reloaded = await engine.history(thread.id);
  assert.equal(reloaded.filter((m) => m.role === 'tool').length, 2);
  await engine.dispose(thread.id);
  assert.equal(fs.readFileSync(file, 'utf8'), saved, 'a second load must not rewrite the history');
});

test('history repairs late results without dropping a real result or reusing an old call id', async () => {
  const thread = newThread('openai-chat', [{ id: 'late-model' }]);
  const file = path.join(threadDir(thread.id), 'history.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const [user, assistant, result] = longTurn();
  const old = [user, assistant, user, result, { ...result, isError: true, output: 'late interruption' }, assistant];
  fs.writeFileSync(file, old.map((m) => JSON.stringify({ m })).join('\n'));
  for (let i = 0; i < 2; i++) {
    const h = await engine.history(thread.id);
    assert.deepEqual(h.slice(0, 5), [user, assistant, result, user, assistant]);
    assert.equal(h.length, 6);
    assert.ok(h[5].role === 'tool' && h[5].isError && h[5].callId === 'c0');
    await engine.dispose(thread.id);
  }
  assert.equal(fs.readFileSync(file, 'utf8').split('"reset":').length, 2, 'exactly one repair reset');
});

test('an interrupted history append stops subsequent writes and the next record recovers completed results', async (t) => {
  const thread = newThread('openai-chat', [{ id: 'history-write-model' }]);
  const file = path.join(threadDir(thread.id), 'history.jsonl');
  const dir = store.workspaces.get(thread.workspaceId)!.path;
  const append = fsp.appendFile;
  let injected = false;
  t.mock.method(fsp, 'appendFile', async (...args: Parameters<typeof append>) => {
    if (!injected && args[0] === file && String(args[1]).includes('"callId":"first"')) {
      injected = true;
      await append(file, '{"m":');
      throw new Error('simulated interrupted history append');
    }
    return append(...args);
  });
  plan.push('two-writes');
  await runtime.sendMessage(thread.id, { text: 'test sequential writes' });
  await idle(thread.id);
  await engine.dispose(thread.id);
  assert.ok(injected);
  assert.equal(fs.readFileSync(path.join(dir, 'first'), 'utf8'), 'first');
  assert.equal(fs.existsSync(path.join(dir, 'second')), false);
  const end = (await store.getItems(thread.id)).find((i) => i.type === 'turn_end');
  assert.equal(end?.status, 'failed');
  assert.match(end?.error ?? '', /save conversation history/);
  const saved = await engine.history(thread.id);
  assert.equal(saved.length, 4);
  assert.ok(saved[2].role === 'tool' && saved[2].callId === 'first' && !saved[2].isError);
  assert.ok(saved[3].role === 'tool' && saved[3].callId === 'second' && saved[3].isError);
});

test('a call in a response the provider filtered gets a result, so the next request is valid', async () => {
  const thread = newThread('openai-responses', [{ id: 'plain-model-1' }]);
  plan.push('filtered-call');
  await runtime.sendMessage(thread.id, { text: 'do something' });
  await idle(thread.id);
  const row = (await store.getItems(thread.id)).find((i): i is ToolItem => i.type === 'tool');
  assert.equal(row?.status, 'failed');
  const from = bodies.length;
  await runtime.sendMessage(thread.id, { text: 'and now?' });
  await idle(thread.id);
  const input = bodies.slice(from)[0].input as { type?: string; call_id?: string }[];
  assert.ok(input.some((i) => i.type === 'function_call' && i.call_id === 'call_f1'));
  assert.ok(input.some((i) => i.type === 'function_call_output' && i.call_id === 'call_f1'), 'the filtered call has its output');
});

/** One long turn: the task, then many steps with big call arguments, and no later user message. */
function longTurn(): HistoryMsg[] {
  const h: HistoryMsg[] = [{ role: 'user', parts: [{ t: 'text', text: 'TASK-START do the work' }] }];
  for (let i = 0; i < 10; i++) {
    h.push({ role: 'assistant', parts: [{ t: 'tool_call', id: `c${i}`, name: 'bash', args: { command: `echo STEP-${i} ${'x'.repeat(2500)}` } }], origin: { protocol: 'openai-chat', providerId: 'p', model: 'm' } });
    h.push({ role: 'tool', callId: `c${i}`, name: 'bash', output: `out-${i}` });
  }
  return h;
}

test('compaction fits one long turn into the window, and resets the per-turn history marks', async () => {
  const thread = newThread('openai-chat', [{ id: 'small-model', contextWindow: 4000 }]);
  fs.mkdirSync(threadDir(thread.id), { recursive: true });
  fs.writeFileSync(path.join(threadDir(thread.id), 'history.jsonl'), JSON.stringify({ reset: longTurn() }) + '\n');
  thread.engineState = { marks: { tu_old: 21 } };
  const from = bodies.length;
  await runtime.compact(thread.id);
  const req = bodies.slice(from).find((b) => JSON.stringify(b).includes('preparing a handoff summary'));
  const sent = JSON.stringify(req.messages);
  assert.ok(sent.length < 15_000, `compaction request of ${sent.length} characters`);
  assert.ok(sent.includes('TASK-START') && sent.includes('STEP-9') && !sent.includes('STEP-0 '));
  const item = (await store.getItems(thread.id)).find((i): i is CompactionItem => i.type === 'compaction')!;
  assert.equal(item.summary, 'SUMMARY TEXT');
  const marks = store.threads.get(thread.id)!.engineState?.marks as Record<string, number>;
  assert.deepEqual(Object.values(marks), [1], 'only the compaction turn has a mark, pointing into the new history');
  assert.ok(!('tu_old' in marks));
});

test('compaction keeps images from the last real user message, even with only a picture and a later harness note', async () => {
  const thread = newThread('openai-chat', [{ id: 'image-model' }]);
  fs.mkdirSync(threadDir(thread.id), { recursive: true });
  const image = { t: 'image', path: path.join(tmp, 'screen.png'), mediaType: 'image/png' } as const;
  fs.writeFileSync(image.path, 'fixture');
  const history: HistoryMsg[] = [
    { role: 'user', parts: [{ t: 'text', text: 'earlier' }] },
    { role: 'user', parts: [image] },
    { role: 'user', parts: [{ t: 'text', text: '[Background command finished] note' }] },
  ];
  fs.writeFileSync(path.join(threadDir(thread.id), 'history.jsonl'), JSON.stringify({ reset: history }) + '\n');
  await runtime.compact(thread.id);
  await engine.dispose(thread.id);
  const h = await engine.history(thread.id);
  assert.equal(h.length, 1);
  assert.ok(h[0].role === 'user');
  assert.deepEqual(h[0].parts.filter((p) => p.t === 'image'), [image]);
});

test('a failed compaction says so in its note, never in the summary', async () => {
  const thread = newThread('openai-chat', [{ id: 'small-model-2', contextWindow: 4000 }]);
  fs.mkdirSync(threadDir(thread.id), { recursive: true });
  fs.writeFileSync(path.join(threadDir(thread.id), 'history.jsonl'), JSON.stringify({ reset: longTurn() }) + '\n');
  plan.push('fail');
  await runtime.compact(thread.id);
  const item = (await store.getItems(thread.id)).find((i): i is CompactionItem => i.type === 'compaction')!;
  assert.equal(item.summary, undefined);
  assert.match(item.note ?? '', /Compaction failed/);
  assert.equal(item.streaming, false);
});

test('news a turn took in but never passed on wakes the thread once the turn is over', async () => {
  const thread = newThread('openai-chat', [{ id: 'plain-model-wake' }]);
  backgroundCommand = `node -e "setTimeout(()=>console.log('late news'),900)"`;
  // The command ends while the second answer is on its way; that answer is then cut off, so the
  // turn ends without another step that would have told the model.
  plan.push('background-call', 'slow-filtered');
  const from = bodies.length;
  await runtime.sendMessage(thread.id, { text: 'start it' });
  const t0 = Date.now();
  let ends = 0;
  while (Date.now() - t0 < 20_000) {
    ends = (await store.getItems(thread.id)).filter((i) => i.type === 'turn_end').length;
    if (ends >= 2 && !runtime.isRunning(thread.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ends, 2, 'a turn of its own for the news');
  const items = await store.getItems(thread.id);
  assert.ok(items.some((i) => i.type === 'notice' && i.code === 'WAKE'));
  assert.match(JSON.stringify(bodies.slice(from).at(-1).messages), /\[Background command finished\][\s\S]*late news/);
});

test('the closing snapshot of a turn is taken as such', async () => {
  const calls: ({ after?: boolean } | undefined)[] = [];
  const snaps = runtime.snapshots as unknown as { take: (ws: unknown, opts?: { after?: boolean }) => Promise<string | undefined>; changed: (...a: unknown[]) => Promise<string[]> };
  const { take, changed } = snaps;
  snaps.take = async (_ws, opts) => {
    calls.push(opts);
    return 'a'.repeat(40);
  };
  snaps.changed = async () => [];
  store.updateSettings({ checkpoints: true });
  try {
    const thread = newThread('openai-chat', [{ id: 'plain-model-snap' }]);
    await runtime.sendMessage(thread.id, { text: 'hello there' });
    await idle(thread.id);
  } finally {
    snaps.take = take;
    snaps.changed = changed;
    store.updateSettings({ checkpoints: false });
  }
  assert.equal(calls.length, 2);
  assert.ok(!calls[0]?.after, 'the opening one is an ordinary snapshot');
  assert.equal(calls[1]?.after, true, 'the closing one is still taken when the opening one proved slow');
});

test('a warning from bringing a worktree back reaches the conversation', async () => {
  const project = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'proj-')));
  const wt = store.createWorkspace(fs.mkdtempSync(path.join(tmp, 'wt-')));
  wt.worktree = { parentId: project.id, root: wt.path, baseBranch: '', baseCommit: '0'.repeat(40), createdAt: Date.now() };
  store.putWorkspace(wt);
  const provider = registry.create({ name: `regress-handoff-${++seq}`, type: 'openai-chat', baseUrl, apiKey: 'k', proxy: 'direct', models: [{ id: 'plain-model-handoff' }] });
  const { session, thread } = runtime.createSession(wt.id, { model: { providerId: provider.id, modelId: 'plain-model-handoff' }, permissionMode: 'full', title: 'handoff' });
  thread.stats.turns = 1;
  const wts = runtime.worktrees as unknown as { bringBack: (...a: unknown[]) => Promise<{ applied: boolean; warnings?: string[] }> };
  const bringBack = wts.bringBack;
  wts.bringBack = async () => ({ applied: true, warnings: ['The worktree folder could not be deleted (x): busy'] });
  try {
    await runtime.handOff(session.id, 'local');
  } finally {
    wts.bringBack = bringBack;
  }
  const items = await store.getItems(thread.id);
  assert.ok(items.some((i) => i.type === 'notice' && i.level === 'warn' && /could not be deleted/.test(i.text)));
  assert.equal(store.sessions.get(session.id)?.workspaceId, project.id);
});

test('a deleted thread gets no model history written for it by work still unwinding there', async () => {
  const from = newThread('openai-chat', [{ id: 'plain-model-del-a' }]);
  const gone = newThread('openai-chat', [{ id: 'plain-model-del-b' }]);
  await runtime.deleteThread(gone.id);
  fs.rmSync(threadDir(gone.id), { recursive: true, force: true });
  // Any history write for it (a fork, an interrupted turn's repairs…) goes through the same path.
  await engine.fork(from, gone, []);
  await engine.dispose(gone.id);
  assert.equal(fs.existsSync(threadDir(gone.id)), false);
});
