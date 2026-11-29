import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import sharp from 'sharp';
import type { Provider, Settings } from '../shared/types.ts';
import { buildParams } from '../server/engines/native/protocols/anthropic.ts';
import type { HistoryMsg, ModelRequest } from '../server/engines/native/protocols/types.ts';
import { imageSize, shrinkImage, useSharp } from '../server/images.ts';

// A request with more than 20 images may carry none over 3000 px a side, and every request re-sends
// the whole history: one 4K screenshot made every later message of its thread fail. Claude reads
// no more than 2576 px on the long edge, so its pictures are shrunk to that when a request is built.

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-images-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const solid = (width: number, height: number) => sharp({ create: { width, height, channels: 3, background: '#336699' } });
const png = (w: number, h: number) => solid(w, h).png().toBuffer();

let n = 0;
async function file(data: Buffer | Promise<Buffer>, ext = 'png'): Promise<string> {
  const p = path.join(tmp, `img${++n}.${ext}`);
  fs.writeFileSync(p, await data);
  return p;
}

function request(model: string, history: HistoryMsg[], baseUrl = 'https://api.anthropic.com'): ModelRequest {
  const provider = { id: `pv_images${++n}`, name: 'images', type: 'anthropic', enabled: true, baseUrl, apiKey: 'k', proxy: 'direct', models: [] } as unknown as Provider;
  return { provider, model: { id: model }, system: 'sys', history, tools: [], effort: null, fast: false, cacheKey: 'c', signal: new AbortController().signal, settings: { proxy: { mode: 'none' } } as Settings };
}

/** The image blocks of a request, user messages and tool results alike, in order. */
function sentImages(params: Record<string, unknown>): any[] {
  const blocks = (params.messages as any[]).flatMap((m) => m.content).flatMap((b) => (b.type === 'tool_result' && Array.isArray(b.content) ? b.content : [b]));
  return blocks.filter((b) => b.type === 'image' || (b.type === 'text' && b.text.startsWith('[image')));
}

const decoded = (block: any) => imageSize(Buffer.from(block.source.data, 'base64'));

test('the size of a PNG, JPEG, GIF and WebP is read from its header', async () => {
  assert.deepEqual(imageSize(await png(3840, 2160)), { width: 3840, height: 2160 });
  assert.deepEqual(imageSize(await solid(1234, 567).jpeg().toBuffer()), { width: 1234, height: 567 });
  assert.deepEqual(imageSize(await solid(321, 123).gif().toBuffer()), { width: 321, height: 123 });
  assert.deepEqual(imageSize(await solid(4000, 30).webp().toBuffer()), { width: 4000, height: 30 });
  assert.deepEqual(imageSize(await solid(3001, 17).webp({ lossless: true }).toBuffer()), { width: 3001, height: 17 });
  const alpha = await sharp({ create: { width: 640, height: 3200, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0.5 } } }).webp().toBuffer();
  assert.equal(alpha.toString('latin1', 12, 16), 'VP8X');
  assert.deepEqual(imageSize(alpha), { width: 640, height: 3200 });
  assert.equal(imageSize(Buffer.from('not an image')), undefined);
});

test('a picture bigger than Claude reads is shrunk to 2576 px on its long edge, in its own format', async () => {
  const big = await shrinkImage(await png(3840, 2160), 'image/png', 2576);
  assert.equal(big.mediaType, 'image/png');
  assert.deepEqual([big.width, big.height], [2576, 1449]);
  assert.deepEqual(imageSize(big.data), { width: 2576, height: 1449 });

  const tall = await shrinkImage(await solid(1500, 6000).jpeg().toBuffer(), 'image/jpeg', 2576);
  assert.equal(tall.mediaType, 'image/jpeg');
  assert.deepEqual(imageSize(tall.data), { width: 644, height: 2576 });

  const gif = await shrinkImage(await solid(3000, 3000).gif().toBuffer(), 'image/gif', 2576);
  assert.equal(gif.mediaType, 'image/png');
  assert.deepEqual(imageSize(gif.data), { width: 2576, height: 2576 });
});

test('a picture that is small enough, of another type or unreadable goes as it is', async () => {
  const small = await png(1920, 1080);
  const same = await shrinkImage(small, 'image/png', 2576);
  assert.equal(same.data, small);
  assert.deepEqual([same.width, same.height], [1920, 1080]);

  const junk = Buffer.from('definitely not a png');
  assert.equal((await shrinkImage(junk, 'image/png', 2576)).data, junk);
  const bmp = Buffer.alloc(64);
  assert.equal((await shrinkImage(bmp, 'image/bmp', 2576)).data, bmp);
});

test('Claude is sent a 4K screenshot shrunk, in a message and in a tool result alike', async () => {
  const shot = await file(png(3840, 2160));
  const history: HistoryMsg[] = [
    { role: 'user', parts: [{ t: 'image', mediaType: 'image/png', path: shot }, { t: 'text', text: 'look' }] },
    { role: 'assistant', parts: [{ t: 'tool_call', id: 'call_1', name: 'Read', args: { file_path: shot } }], origin: { protocol: 'anthropic', providerId: 'p', model: 'claude-opus-5-5' } },
    { role: 'tool', callId: 'call_1', name: 'Read', output: 'Image attached.', images: [{ mediaType: 'image/png', path: shot }] },
  ];
  const { params } = await buildParams(request('claude-opus-5-5', history), { drop: new Set() });
  const images = sentImages(params);
  assert.equal(images.length, 2);
  for (const im of images) assert.deepEqual(decoded(im), { width: 2576, height: 1449 });
  // The file itself is left alone: the conversation still shows the original.
  assert.deepEqual(imageSize(fs.readFileSync(shot)), { width: 3840, height: 2160 });
});

test('another vendor speaking the Anthropic protocol gets the picture as it is', async () => {
  const shot = await file(png(3840, 2160));
  const history: HistoryMsg[] = [{ role: 'user', parts: [{ t: 'image', mediaType: 'image/png', path: shot }, { t: 'text', text: 'look' }] }];
  const { params } = await buildParams(request('kimi-k2.6', history, 'https://api.moonshot.cn/anthropic'), { drop: new Set() });
  assert.deepEqual(decoded(sentImages(params)[0]), { width: 3840, height: 2160 });
});

test('without sharp, a picture over 3000 px is described instead once a request carries more than 20', async () => {
  useSharp(false);
  try {
    const shot = await file(png(3840, 2160));
    const small = await file(png(64, 64));
    const thread = (smallOnes: number): HistoryMsg[] => [
      { role: 'user', parts: [{ t: 'image', mediaType: 'image/png', path: shot }, { t: 'text', text: 'this one is big' }] },
      ...Array.from({ length: smallOnes }, (): HistoryMsg => ({ role: 'user', parts: [{ t: 'image', mediaType: 'image/png', path: small }, { t: 'text', text: 'and another' }] })),
    ];

    const twenty = sentImages((await buildParams(request('claude-sonnet-4-5', thread(19)), { drop: new Set() })).params);
    assert.equal(twenty.length, 20);
    assert.equal(twenty[0].type, 'image');
    assert.deepEqual(decoded(twenty[0]), { width: 3840, height: 2160 });

    const more = sentImages((await buildParams(request('claude-sonnet-4-5', thread(20)), { drop: new Set() })).params);
    assert.equal(more[0].type, 'text');
    assert.match(more[0].text, /3840×2160 px.*more than 20 images.*3000 px/);
    assert.ok(more.slice(1).every((b) => b.type === 'image'));
  } finally {
    useSharp(true);
  }
});
