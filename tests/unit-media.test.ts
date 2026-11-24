import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { mediaType, resolveMediaPath, sendMedia } from '../server/media.ts';

// A song the agent rendered is played in the conversation (as Codex does): the message names it
// by path, and the file is streamed with byte ranges so the player can seek.

let tmp: string;
let server: http.Server;
let base: string;
const bytes = Buffer.from(Array.from({ length: 1000 }, (_, i) => i % 256));

before(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-media-'));
  fs.writeFileSync(path.join(tmp, 'song.ogg'), bytes);
  server = http.createServer((req, res) => {
    void sendMedia(req, res, path.join(tmp, 'song.ogg'), 'audio/ogg').catch(() => {
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('only media is served, by its extension', () => {
  assert.equal(mediaType('a/window_light_complete.ogg'), 'audio/ogg');
  assert.equal(mediaType('A.MP3'), 'audio/mpeg');
  assert.equal(mediaType('clip.webm'), 'video/webm');
  assert.equal(mediaType('chart.png'), 'image/png');
  for (const f of ['notes.md', 'main.ts', '.env', 'id_rsa', 'page.svg', 'theme.mid']) assert.equal(mediaType(f), undefined, f);
});

test('paths are read the way messages write them', () => {
  const root = path.resolve(tmp, 'ws');
  const home = path.resolve(tmp, 'home');
  assert.equal(resolveMediaPath('docs/audio/a.ogg', root, home), path.join(root, 'docs', 'audio', 'a.ogg'));
  assert.equal(resolveMediaPath('~/Music/a.ogg', root, home), path.join(home, 'Music', 'a.ogg'));
  const abs = path.resolve(tmp, 'x', 'a.ogg');
  assert.equal(resolveMediaPath(abs, root, home), abs);
  assert.equal(resolveMediaPath(new URL(`file:///${abs.replace(/\\/g, '/').replace(/^\//, '')}`).href, root, home), abs);
  assert.throws(() => resolveMediaPath('a.ogg', undefined, home));
});

test('the whole file, or the bytes a player asks for to seek', async () => {
  const whole = await fetch(base);
  assert.equal(whole.status, 200);
  assert.equal(whole.headers.get('accept-ranges'), 'bytes');
  assert.equal(whole.headers.get('content-type'), 'audio/ogg');
  assert.equal((await whole.arrayBuffer()).byteLength, 1000);

  const part = await fetch(base, { headers: { range: 'bytes=100-199' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 100-199/1000');
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(100, 200));

  const open = await fetch(base, { headers: { range: 'bytes=900-' } });
  assert.equal(open.headers.get('content-range'), 'bytes 900-999/1000');
  const tail = await fetch(base, { headers: { range: 'bytes=-10' } });
  assert.equal(tail.headers.get('content-range'), 'bytes 990-999/1000');

  const beyond = await fetch(base, { headers: { range: 'bytes=5000-' } });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers.get('content-range'), 'bytes */1000');
});
