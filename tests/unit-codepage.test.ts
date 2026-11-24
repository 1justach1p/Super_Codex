import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { ConsoleDecoder, setConsoleCodePage } from '../server/codepage.ts';
import { resolveShell, runCommand } from '../server/engines/native/tools/shell.ts';

// What commands print: UTF-8 when it is UTF-8, else the console code page Windows programs write
// in when their output goes into a pipe (ping, dir, cmd's own errors…).

const hex = (s: string) => Buffer.from(s.replace(/\s+/g, ''), 'hex');
const ascii = (s: string) => Buffer.from(s, 'latin1');

/** Feed `bytes` to a fresh decoder in pieces of `size` bytes. */
function read(cp: number | null, bytes: Buffer, size = bytes.length): string {
  const d = new ConsoleDecoder(cp);
  let out = '';
  for (let i = 0; i < bytes.length; i += size) out += d.decode(bytes.subarray(i, i + size));
  return out + d.end();
}

after(() => setConsoleCodePage(undefined));

test('GBK output (a Chinese system) reads as GBK, whole or a byte at a time', () => {
  // ping on a French display language with a Chinese system code page: "Envoi d’une requête…"
  const ping = Buffer.concat([ascii('Envoi d'), hex('a1af'), ascii('une requ'), hex('a8ba'), ascii('te\r\n'), hex('c0b4 d7d4'), ascii(' 127.0.0.1')]);
  const want = 'Envoi d’une requête\r\n来自 127.0.0.1';
  assert.equal(read(936, ping), want);
  for (const size of [1, 2, 3, 5, 7]) assert.equal(read(936, ping, size), want, `pieces of ${size}`);
});

test('UTF-8 stays UTF-8, even split mid-character, and mixes with code page output', () => {
  const utf8 = Buffer.from('Réponse — 你好 ✓\n', 'utf8');
  for (const size of [1, 2, 4]) assert.equal(read(936, utf8, size), 'Réponse — 你好 ✓\n');
  // A script that echoes UTF-8 and then runs a program writing GBK ("你好" = c4e3 bac3).
  const d = new ConsoleDecoder(936);
  assert.equal(d.decode(Buffer.from('开始\n', 'utf8')), '开始\n');
  assert.equal(d.decode(hex('c4e3 bac3 0d0a')), '你好\r\n');
  assert.equal(d.decode(Buffer.from('完成 ✓\n', 'utf8')), '完成 ✓\n');
  assert.equal(d.end(), '');
});

test('a double-byte character cut before an ASCII trail byte still comes out whole', () => {
  // 0x81 0x40 is 丂 in GBK: its second byte is "@".
  const d = new ConsoleDecoder(936);
  const out = d.decode(Buffer.concat([ascii('x'), hex('81')])) + d.decode(ascii('@y\n')) + d.end();
  assert.equal(out, 'x丂y\n');
});

test('DOS code pages Node does not know come from their own tables', () => {
  const reponse = Buffer.concat([ascii('R'), hex('82'), ascii('ponse')]);
  assert.equal(read(850, reponse), 'Réponse');
  assert.equal(read(437, reponse), 'Réponse');
  assert.equal(read(850, hex('d5')), 'ı');
  assert.equal(read(858, hex('d5')), '€');
  assert.equal(read(852, hex('85')), 'ů');
  assert.equal(read(737, hex('80 81 82')), 'ΑΒΓ');
  assert.equal(read(866, hex('8f e0 a8 a2 a5 e2')), 'Привет');
});

test('no code page to fall back to: plain UTF-8, as before', () => {
  assert.equal(read(null, Buffer.from('你好\n', 'utf8'), 1), '你好\n');
  assert.equal(read(null, hex('c4e3')), '��');
  // An unknown code page behaves the same.
  assert.equal(read(12345, Buffer.from('ok ✓', 'utf8')), 'ok ✓');
});

test('the command tool reads a program writing in the console code page', async () => {
  setConsoleCodePage(936);
  const shell = resolveShell({ shell: 'auto' });
  const r = await runCommand({ command: `node -e "process.stdout.write(Buffer.from('c0b4d7d4203132372e302e302e310a','hex')); process.stderr.write(Buffer.from('e5ae8ce688900a','hex'))"`, cwd: process.cwd(), shell, timeoutMs: 20_000 });
  assert.equal(r.exitCode, 0, r.output);
  assert.match(r.output, /来自 127\.0\.0\.1/);
  assert.match(r.output, /完成/);
  assert.doesNotMatch(r.output, /�/);
});
