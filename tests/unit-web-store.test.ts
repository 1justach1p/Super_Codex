import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Bootstrap, ServerEvent, Thread, ThreadSnapshot } from '../shared/types.ts';
import { api, ApiError } from '../web/src/api.ts';
import '../web/src/i18n/core.ts';

// Run the actual browser store against a small event source and asynchronous requests.
// No browser, real storage, credentials or network calls are involved.
const storage = new Map<string, string>();
let emit: (event: ServerEvent) => void;
const events = { addEventListener() {}, removeEventListener() {} };
Object.assign(globalThis, {
  window: { ...events, matchMedia: () => ({ ...events, matches: false }), setInterval() {}, clearInterval() {}, setTimeout() {}, clearTimeout() {} },
  document: { ...events, documentElement: { dataset: {}, style: { setProperty() {}, removeProperty() {} } }, querySelector: () => null },
  location: { hash: '#pair=expired', pathname: '/', search: '' },
  history: { replaceState() {} },
  EventSource: class {
    onmessage?: (e: { data: string }) => void;
    addEventListener() {}
    constructor() { emit = (event) => this.onmessage?.({ data: JSON.stringify(event) }); }
  },
});
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (key: string) => storage.get(key) ?? null,
  setItem: (key: string, value: string) => storage.set(key, value),
} });
const { actions, useStore } = await import('../web/src/store.ts');
const state = useStore.getState;
const denied = async () => { throw new ApiError(401, 'bad code', 'BAD_CODE'); };
const failed = async () => { throw new ApiError(0, 'NETWORK'); };
const thread = (id: string): Thread => ({
  id, workspaceId: 'ws', sessionId: `s-${id}`, status: 'idle', title: id, createdAt: 0, updatedAt: 0,
  model: null, fast: false, planMode: false, permissionMode: 'ask', effort: null, queued: [],
  stats: { added: 0, removed: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, contextTokens: 0, contextWindow: 0, costUsd: 0, turns: 1 },
});
const snapshot = (id: string) => ({ thread: thread(id), items: [], seq: 0 });
const bootstrap = (ids: string[], version = '1.0') => ({
  version, webBuild: 'build-a', threads: ids.map(thread), settings: { theme: 'dark' }, providers: [], schedules: [], engines: [],
  workspaces: [{ id: 'ws', name: 'Example', path: '/test' }],
  sessions: ids.map((id, i) => ({ id: `s-${id}`, workspaceId: 'ws', kind: 'coding', threadIds: [id], activeThreadId: id, updatedAt: -i })),
} as unknown as Bootstrap);
api.subscribe = async () => ({ ok: true });
api.gitStatus = async () => ({ isRepo: false, files: [], added: 0, removed: 0 });
api.thread = async (id) => snapshot(id);

test('expired QR, connection loss, timeout and wrong code have distinct pairing feedback', async () => {
  api.pair = denied;
  api.bootstrap = denied;
  await actions.init();
  assert.equal(state().pairingError, 'pair.qrExpired');
  api.pair = failed;
  assert.equal(await actions.pair('123456'), false);
  assert.equal(state().pairingError, 'err.network');
  api.pair = async () => { throw new ApiError(0, 'TIMEOUT'); };
  await actions.pair('123456');
  assert.equal(state().pairingError, 'err.timeout');
  api.pair = denied;
  await actions.pair('123456');
  assert.equal(state().pairingError, 'pair.invalid');
});

test('deleting a conversation in history during a load drops the pending snapshot and persisted draft', async () => {
  const b = bootstrap(['deleted', 'live']);
  api.bootstrap = async () => b;
  let resolveSnapshot!: (value: ThreadSnapshot) => void;
  const pending = new Promise<ThreadSnapshot>((resolve) => { resolveSnapshot = resolve; });
  api.thread = async (id) => id === 'deleted' ? pending : snapshot(id);
  await actions.resync();
  const loading = actions.loadThread('deleted');
  actions.setDraft('deleted', 'orphan');
  actions.setDraft('live', 'keep');
  actions.setQuotes('deleted', [{ id: 'q', text: 'old' }]);
  actions.setView('history');
  emit({ t: 'thread', op: 'del', thread: b.threads[0] });
  emit({ t: 'session', op: 'del', session: b.sessions[0] });
  resolveSnapshot(snapshot('deleted'));
  await loading;
  actions.setDraft('deleted', 'late effect cleanup');
  assert.equal(state().view, 'history');
  assert.equal(state().activeSessionId, null);
  assert.equal(state().startWorkspaceId, 'ws');
  assert.equal(state().threads.deleted, undefined);
  assert.equal(state().loaded.deleted, undefined);
  assert.equal(state().items.deleted, undefined);
  assert.deepEqual(JSON.parse(storage.get('sc.drafts')!), { live: 'keep' });
  assert.deepEqual(JSON.parse(storage.get('sc.quotes')!), {});
});

test('failed close and reopen retain prior selection, edits and current thread metadata', async () => {
  const b = bootstrap(['original', 'closed']);
  b.threads[1].closed = true;
  api.bootstrap = async () => b;
  api.thread = async (id) => snapshot(id);
  await actions.resync();
  await actions.openSession('s-original');
  api.updateThread = failed;
  await actions.closeTab('original');
  assert.equal(state().activeSessionId, 's-original');
  assert.ok(!state().threads.original.closed);
  await actions.openSession('s-closed');
  assert.equal(state().activeSessionId, 's-original');
  assert.equal(state().threads.closed.closed, true);
});

test('transcripts are bounded; resync after an upgrade warns and removes offline deletions', async () => {
  const ids = Array.from({ length: 13 }, (_, i) => `t${i}`);
  api.bootstrap = async () => bootstrap(ids, '1.1');
  await actions.resync();
  for (const id of ids) await actions.openSession(`s-${id}`);
  assert.ok(Object.keys(state().loaded).length <= 8);
  assert.ok(Object.keys(state().items).length <= 8);
  assert.ok(state().items.t12);
  assert.equal(state().drafts.live, undefined);
  assert.ok(state().toasts.some((x) => x.level === 'info' && /refresh|刷新|actualisez/.test(x.text)));
});

test('a changed UI build with the same version prompts for refresh only once', async () => {
  const ids = ['t12'];
  const b = bootstrap(ids, '1.1');
  api.bootstrap = async () => ({ ...b, webBuild: 'build-b' });
  useStore.setState({ toasts: [] });
  await actions.refreshVisible();
  await actions.refreshVisible();
  assert.equal(state().toasts.length, 1);
  assert.equal(state().toasts[0].level, 'info');
});
