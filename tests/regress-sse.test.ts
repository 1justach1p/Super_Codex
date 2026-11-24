import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { ServerEvent, Thread } from '../shared/types.ts';
import { SseHub } from '../server/http.ts';
import { EventBus } from '../server/store.ts';

// The event stream numbers each thread's events in the order they happen, so that a client can
// tell which of them a snapshot (which quotes the number of its last one) already holds.

async function until(fn: () => boolean, what: string, timeoutMs = 5000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const seqOf = (e: ServerEvent) => (e as { seq?: number }).seq;

test('thread events carry a per-thread seq, also for threads nobody listens to', async () => {
  const bus = new EventBus();
  const hub = new SseHub(bus);
  const server = http.createServer((req, res) => void hub.open(req, res, { local: true, clientId: 'cl_seqtest' }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const got: ServerEvent[] = [];
  const req = http.get({ host: '127.0.0.1', port, path: '/' }, (res) => {
    let buf = '';
    res.setEncoding('utf8');
    res.on('data', (chunk: string) => {
      buf += chunk;
      for (let at = buf.indexOf('\n\n'); at >= 0; at = buf.indexOf('\n\n')) {
        const frame = buf.slice(0, at);
        buf = buf.slice(at + 2);
        const data = frame.split('\n').find((l) => l.startsWith('data: '));
        if (data && !frame.startsWith('event:')) got.push(JSON.parse(data.slice(6)) as ServerEvent);
      }
    });
  });
  try {
    await until(() => got.some((e) => e.t === 'hello'), 'hello');
    hub.subscribe('cl_seqtest', ['th_a']);
    const item = (threadId: string, id: string): ServerEvent => ({ t: 'item', threadId, item: { id, threadId, turnId: 'tu_1', ts: 0, type: 'user', text: 'x' } });
    const first = item('th_a', 'it_1');
    bus.emit(first);
    bus.emit({ t: 'delta', threadId: 'th_a', itemId: 'it_1', field: 'text', text: 'y' });
    // Not subscribed: numbered all the same (a snapshot of it quotes the count), not sent.
    bus.emit(item('th_b', 'it_2'));
    bus.emit({ t: 'item_del', threadId: 'th_a', itemId: 'it_1' });
    bus.emit({ t: 'toast', level: 'info', text: 'done' });
    await until(() => got.some((e) => e.t === 'toast'), 'the last event');

    const scoped = got.filter((e) => e.t === 'item' || e.t === 'delta' || e.t === 'item_del');
    assert.deepEqual(
      scoped.map((e) => [e.t, seqOf(e)]),
      [
        ['item', 1],
        ['delta', 2],
        ['item_del', 3],
      ],
    );
    assert.equal(hub.seqOf('th_a'), 3);
    assert.equal(hub.seqOf('th_b'), 1);
    assert.equal(hub.seqOf('th_never'), 0);
    // Other events are not numbered, and the event other listeners get is left as it was.
    assert.equal(seqOf(got.find((e) => e.t === 'toast')!), undefined);
    assert.equal('seq' in first, false);

    // A deleted thread's numbering is forgotten.
    bus.emit({ t: 'thread', op: 'del', thread: { id: 'th_b' } as Thread });
    assert.equal(hub.seqOf('th_b'), 0);
  } finally {
    req.destroy();
    hub.closeAll();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
