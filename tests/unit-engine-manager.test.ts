import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, test } from 'node:test';
import type { EngineStatus, ServerEvent } from '../shared/types.ts';
import { EXTERNAL_RUNTIMES, EngineManager } from '../server/engines/manager.ts';
import type { EngineController, RuntimeModule } from '../server/engines/manager.ts';
import { ensureDataDirs, setDataHome } from '../server/paths.ts';
import { Store } from '../server/store.ts';
import { HttpError } from '../server/util.ts';

// Other vendors' clients are bridges the user switches on one by one. Until then the app must
// not load the code that drives them, look for them or start them.

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-mgr-'));
let n = 0;
let store: Store;
let manager: EngineManager;
let events: ServerEvent[];
let loaded: RuntimeModule[];
let made: Map<string, Fake>;

class Fake implements EngineController {
  refreshes = 0;
  probes = 0;
  stops = 0;
  logins: (string | undefined)[] = [];
  readonly id: EngineStatus['id'];
  constructor(id: EngineStatus['id']) {
    this.id = id;
  }
  status(): EngineStatus {
    return { id: this.id, label: `fake ${this.id}`, installed: true, version: '1.2.3', login: { state: this.logins.length ? 'signed_in' : 'signed_out' } };
  }
  async refresh(opts?: { probe?: boolean }): Promise<EngineStatus> {
    this.refreshes++;
    if (opts?.probe) this.probes++;
    return this.status();
  }
  async login(method?: string): Promise<EngineStatus> {
    this.logins.push(method);
    return this.status();
  }
  async stop(): Promise<void> {
    this.stops++;
  }
}

/** What each module registers when it is loaded, as the real ones do. */
const MODULE_IDS: Record<RuntimeModule, EngineStatus['id'][]> = { codex: ['codex'], claude: ['claude-code'], acp: ['gemini', 'kimi', 'opencode', 'qwen'] };

beforeEach(() => {
  setDataHome(path.join(root, `home${++n}`));
  ensureDataDirs();
  store = new Store();
  store.load();
  events = [];
  store.bus.on((e) => events.push(e));
  manager = new EngineManager(store);
  loaded = [];
  made = new Map();
  manager.setLoader(async (module) => {
    loaded.push(module);
    for (const id of MODULE_IDS[module]) {
      const c = new Fake(id);
      made.set(id, c);
      manager.register(c);
    }
  });
});
after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const byId = (list: EngineStatus[], id: string) => list.find((e) => e.id === id)!;

test('nothing switched on: no code is loaded, nothing is looked for, every client is listed as off', async () => {
  await manager.sync();
  assert.deepEqual(loaded, []);
  assert.equal(made.size, 0);
  const list = manager.statuses();
  assert.deepEqual(
    list.map((e) => e.id),
    EXTERNAL_RUNTIMES.map((r) => r.id),
  );
  for (const e of list) {
    assert.equal(e.enabled, false, e.id);
    assert.equal(e.installed, false, e.id);
    assert.equal(e.login?.state, 'unknown', e.id);
    assert.equal(e.path, undefined, `${e.id}: no path is reported for a client the app did not look for`);
  }
  assert.equal(events.filter((e) => e.t === 'engines').length, 0, 'nothing changed, nothing to announce');
});

test('while a client that was just switched on is being looked for, its status says so', async () => {
  store.updateSettings({ externalRuntimes: ['codex'] });
  await manager.sync();
  const told = events.filter((e) => e.t === 'engines').map((e) => (e.t === 'engines' ? byId(e.engines, 'codex') : undefined)!);
  assert.equal(told.length, 2);
  assert.deepEqual([told[0].enabled, told[0].checking, told[0].installed], [true, true, false], 'first: on, being looked for');
  assert.deepEqual([told[1].enabled, told[1].checking, told[1].installed], [true, undefined, true], 'then: what was found');
  assert.equal(byId(manager.statuses(), 'codex').checking, undefined);
});

test('switching one client on loads its code once, looks at it, and leaves the others alone', async () => {
  store.updateSettings({ externalRuntimes: ['codex'] });
  await manager.sync();
  assert.deepEqual(loaded, ['codex']);
  assert.equal(made.get('codex')!.refreshes, 1);
  const list = manager.statuses();
  assert.equal(byId(list, 'codex').enabled, true);
  assert.equal(byId(list, 'codex').installed, true);
  assert.equal(byId(list, 'codex').version, '1.2.3');
  for (const id of ['claude-code', 'gemini', 'kimi', 'opencode', 'qwen']) assert.equal(byId(list, id).enabled, false, id);

  // Nothing changed: a second sync neither reloads nor looks again.
  await manager.sync();
  assert.deepEqual(loaded, ['codex']);
  assert.equal(made.get('codex')!.refreshes, 1);
});

test('a switch the user just flipped may start the client once to look; start-up never does', async () => {
  store.updateSettings({ externalRuntimes: ['gemini'] });
  await manager.sync(); // as when the app starts
  assert.equal(made.get('gemini')!.refreshes, 1);
  assert.equal(made.get('gemini')!.probes, 0);
  store.updateSettings({ externalRuntimes: ['gemini', 'kimi'] });
  await manager.sync({ probe: true }); // the user flipped the switch
  assert.equal(made.get('kimi')!.probes, 1);
  assert.equal(made.get('gemini')!.probes, 0, 'the one that was already on is left alone');
});

test('switching a client off stops it; its status goes back to a bare "off"', async () => {
  store.updateSettings({ externalRuntimes: ['codex'] });
  await manager.sync();
  const codex = made.get('codex')!;
  store.updateSettings({ externalRuntimes: [] });
  await manager.sync();
  assert.equal(codex.stops, 1);
  const st = byId(manager.statuses(), 'codex');
  assert.equal(st.enabled, false);
  assert.equal(st.installed, false);
  assert.equal(st.version, undefined);

  // On again: the code is already there, the client is looked at afresh.
  store.updateSettings({ externalRuntimes: ['codex'] });
  await manager.sync();
  assert.deepEqual(loaded, ['codex']);
  assert.equal(codex.refreshes, 2);
  assert.equal(byId(manager.statuses(), 'codex').enabled, true);
});

test('clients that share a module: one switch each, the module is told which ones are on', async () => {
  const seen: string[][] = [];
  manager.onSync((on) => void seen.push([...on].sort()));
  store.updateSettings({ externalRuntimes: ['gemini'] });
  await manager.sync();
  assert.deepEqual(loaded, ['acp']);
  assert.equal(made.get('gemini')!.refreshes, 1);
  assert.equal(made.get('kimi')!.refreshes, 0, 'registered with the module, but not switched on: not looked at');
  const list = manager.statuses();
  assert.equal(byId(list, 'gemini').enabled, true);
  assert.equal(byId(list, 'kimi').enabled, false);
  assert.equal(byId(list, 'kimi').installed, false, 'the bare entry, not the controller’s status');

  store.updateSettings({ externalRuntimes: ['gemini', 'kimi'] });
  await manager.sync();
  assert.deepEqual(loaded, ['acp'], 'loaded once');
  assert.equal(made.get('kimi')!.refreshes, 1);
  assert.equal(made.get('gemini')!.refreshes, 1, 'already on: left alone');

  store.updateSettings({ externalRuntimes: ['kimi'] });
  await manager.sync();
  assert.equal(made.get('gemini')!.stops, 1);
  assert.equal(made.get('kimi')!.stops, 0);
  assert.deepEqual(seen, [['gemini'], ['gemini', 'kimi'], ['kimi']]);
});

test('an agent configured by hand is switched on as "acp"', async () => {
  store.updateSettings({ externalRuntimes: ['acp'] });
  await manager.sync();
  assert.deepEqual(loaded, ['acp']);
  for (const id of MODULE_IDS.acp) assert.equal(made.get(id)!.refreshes, 0, `${id} itself is not on`);
  assert.ok(manager.statuses().every((e) => e.enabled === false));
});

test('refresh only touches clients that are on', async () => {
  store.updateSettings({ externalRuntimes: ['gemini', 'codex'] });
  await manager.sync();
  const list = await manager.refresh({ probe: true });
  assert.equal(made.get('gemini')!.refreshes, 2);
  assert.equal(made.get('codex')!.refreshes, 2);
  assert.equal(made.get('kimi')!.refreshes, 0);
  assert.equal(byId(list, 'kimi').enabled, false);
});

test('signing in to a client that is off is refused with a code the UI can explain', async () => {
  await assert.rejects(manager.login('codex'), (e) => e instanceof HttpError && e.status === 400 && e.code === 'RUNTIME_OFF');
  await assert.rejects(manager.logout('claude-code'), (e) => e instanceof HttpError && e.code === 'RUNTIME_OFF');
  await assert.rejects(manager.cancelLogin('gemini'), (e) => e instanceof HttpError && e.code === 'RUNTIME_OFF');
  await assert.rejects(manager.login('nonsense'), (e) => e instanceof HttpError && e.status === 404);
  assert.deepEqual(loaded, [], 'asking does not load anything');

  store.updateSettings({ externalRuntimes: ['codex'] });
  await manager.sync();
  const st = await manager.login('codex', 'device');
  assert.equal(st.login?.state, 'signed_in');
  assert.deepEqual(made.get('codex')!.logins, ['device']);
});

test('a module that cannot be loaded never stops the others, or the app', async () => {
  manager.setLoader(async (module) => {
    loaded.push(module);
    if (module === 'claude') throw new Error('boom');
    for (const id of MODULE_IDS[module]) {
      const c = new Fake(id);
      made.set(id, c);
      manager.register(c);
    }
  });
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...a: unknown[]) => void errors.push(a);
  try {
    store.updateSettings({ externalRuntimes: ['claude-code', 'codex'] });
    await manager.sync();
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.equal(made.get('codex')!.refreshes, 1);
  const list = manager.statuses();
  assert.equal(byId(list, 'codex').installed, true);
  // Switched on, but there is nothing to show for it.
  assert.equal(byId(list, 'claude-code').enabled, true);
  assert.equal(byId(list, 'claude-code').installed, false);
});

test('a controller outside the catalogue is reported as it is', () => {
  const odd = new Fake('copilot');
  manager.register(odd);
  const st = byId(manager.statuses(), 'copilot');
  assert.equal(st.enabled, true);
  assert.equal(st.installed, true);
});
