import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import type { Provider, Settings } from '../shared/types.ts';
import { streamModel } from '../server/engines/native/protocols/index.ts';
import type { ModelRequest, StreamEvent } from '../server/engines/native/protocols/types.ts';

// Which of Gemini's two request styles is used, and what happens when an endpoint will not take
// the Interactions API.

let server: http.Server;
let base = '';
const seen: string[] = [];
let interactions: 'refuse' | 'missing' = 'refuse';

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    seen.push(url.pathname);
    req.resume();
    req.on('end', () => {
      if (url.pathname.endsWith('/interactions')) {
        if (interactions === 'missing') {
          res.writeHead(404, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } }));
        }
        res.writeHead(400, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ error: { code: 400, message: 'Invalid JSON payload received. Unknown name "steps": Cannot find field.', status: 'INVALID_ARGUMENT' } }));
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: 'OK' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1 } })}\n\n`);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => new Promise<void>((resolve) => server.close(() => resolve())));

let n = 0;
async function ask(options?: Record<string, string>): Promise<{ text: string; paths: string[] }> {
  seen.length = 0;
  // A provider of its own each time: what an endpoint refuses is remembered per provider.
  const provider = { id: `pv_g${++n}`, name: 'gemini', type: 'gemini', enabled: true, baseUrl: base, apiKey: 'k', proxy: 'direct', models: [], options } as unknown as Provider;
  const req: ModelRequest = {
    provider,
    model: { id: 'gemini-3.5-flash' },
    system: 'sys',
    history: [{ role: 'user', parts: [{ t: 'text', text: 'hi' }] }],
    tools: [],
    effort: null,
    fast: false,
    cacheKey: 'c',
    signal: new AbortController().signal,
    settings: { proxy: { mode: 'none' } } as Settings,
  };
  const out: StreamEvent[] = [];
  for await (const ev of streamModel(req)) out.push(ev);
  return { text: out.filter((e) => e.type === 'text').map((e) => (e as { text: string }).text).join(''), paths: [...seen] };
}

test('by default a Gemini provider speaks generateContent, like Gemini CLI does', async () => {
  const r = await ask();
  assert.equal(r.text, 'OK');
  assert.deepEqual(r.paths, ['/v1beta/models/gemini-3.5-flash:streamGenerateContent']);
});

test('Interactions is used when asked for; an endpoint that refuses the request is asked again the generateContent way', async () => {
  interactions = 'refuse';
  const r = await ask({ geminiApi: 'interactions' });
  assert.equal(r.text, 'OK');
  assert.deepEqual(r.paths, ['/v1beta/interactions', '/v1beta/models/gemini-3.5-flash:streamGenerateContent']);
});

test('an endpoint without the Interactions API falls back the same way', async () => {
  interactions = 'missing';
  const r = await ask({ geminiApi: 'interactions' });
  assert.equal(r.text, 'OK');
  assert.deepEqual(r.paths, ['/v1beta/interactions', '/v1beta/models/gemini-3.5-flash:streamGenerateContent']);
});
