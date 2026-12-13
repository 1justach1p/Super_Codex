import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Settings } from '../shared/types.ts';
import { environmentProxies, maskProxy } from '../server/proxy-url.ts';
import { SystemProxyFollower, parseRegQuery, parseScutilProxy, parseWindowsProxy } from '../server/sysproxy.ts';
import type { SystemProxy } from '../server/sysproxy.ts';

const REG = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    CertificateRevocation    REG_DWORD    0x1
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride    REG_SZ    localhost;127.*;192.168.*;10.*;*.corp.example.com;intranet;<local>
    User Agent    REG_SZ    Mozilla/4.0 (compatible; MSIE 8.0; Win32)
`;

test('Windows: the registry values are read and turned into a proxy URL and exceptions', () => {
  const v = parseRegQuery(REG);
  assert.equal(v.ProxyEnable, '0x1');
  assert.equal(v.ProxyServer, '127.0.0.1:7897');
  const p = parseWindowsProxy(Number.parseInt(v.ProxyEnable, 16), v.ProxyServer, v.ProxyOverride);
  assert.equal(p?.url, 'http://127.0.0.1:7897');
  // Address ranges with wildcards have no NO_PROXY form; this computer is always reached directly.
  assert.deepEqual(p?.noProxy, ['localhost', '127.0.0.1', '::1', '.corp.example.com', 'intranet']);
});

test('Windows: disabled, empty, per-scheme and SOCKS-only settings', () => {
  assert.equal(parseWindowsProxy(0, '127.0.0.1:7897', ''), undefined, 'switched off');
  assert.equal(parseWindowsProxy(1, '', ''), undefined);
  assert.equal(parseWindowsProxy(1, undefined, undefined), undefined);
  assert.equal(parseWindowsProxy(1, 'http=10.0.0.1:8080;https=10.0.0.2:8443;ftp=10.0.0.3:21', '')?.url, 'http://10.0.0.2:8443');
  assert.equal(parseWindowsProxy(1, 'http=10.0.0.1:8080', '')?.url, 'http://10.0.0.1:8080');
  assert.equal(parseWindowsProxy(1, 'socks=127.0.0.1:1080', ''), undefined, 'an HTTP client cannot use a SOCKS-only setting');
  assert.equal(parseWindowsProxy(1, 'http://proxy.example.com:3128', '')?.url, 'http://proxy.example.com:3128');
});

test('macOS: scutil --proxy', () => {
  const out = `<dictionary> {
  ExceptionsList : <array> {
    0 : *.local
    1 : 169.254/16
    2 : example.org
  }
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7891
  HTTPSProxy : 127.0.0.1
}`;
  const p = parseScutilProxy(out);
  assert.equal(p?.url, 'http://127.0.0.1:7891');
  assert.deepEqual(p?.noProxy, ['localhost', '127.0.0.1', '::1', '.local', 'example.org']);
  assert.equal(parseScutilProxy('<dictionary> {\n  HTTPEnable : 0\n  HTTPSEnable : 0\n}'), undefined);
});

function follower(env: NodeJS.ProcessEnv, mode: Settings['proxy']['mode'] = 'env', url?: string) {
  const settings = { proxy: { mode, url } } as Settings;
  let system: SystemProxy | undefined = { url: 'http://127.0.0.1:7897', noProxy: ['localhost', '127.0.0.1', '::1'] };
  let changes = 0;
  const f = new SystemProxyFollower(() => settings, { read: async () => system, env });
  f.onChange = () => changes++;
  return { f, settings, setSystem: (p: SystemProxy | undefined) => (system = p), changes: () => changes };
}

test('no proxy variables: the system setting is copied into the environment, and taken out again', async () => {
  const env: NodeJS.ProcessEnv = { PATH: 'x' };
  const { f, settings, setSystem, changes } = follower(env);
  assert.deepEqual(f.inUse(), { source: 'none' });
  await f.sync();
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(env.HTTP_PROXY, 'http://127.0.0.1:7897');
  assert.equal(env.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.deepEqual(f.inUse(), { source: 'system', url: 'http://127.0.0.1:7897' });
  assert.equal(changes(), 1);
  await f.sync();
  assert.equal(changes(), 1, 'nothing changed: connections are kept');

  // The user switches the system proxy to another port, then off.
  setSystem({ url: 'http://127.0.0.1:7890', noProxy: ['localhost'] });
  await f.sync();
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890');
  assert.equal(env.NO_PROXY, 'localhost');
  assert.equal(changes(), 2);
  setSystem(undefined);
  await f.sync();
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.equal(env.HTTP_PROXY, undefined);
  assert.equal(env.NO_PROXY, undefined);
  assert.deepEqual(f.inUse(), { source: 'none' });
  assert.equal(changes(), 3);

  // "None" in the settings means none, whatever the system says.
  setSystem({ url: 'http://127.0.0.1:7897', noProxy: [] });
  settings.proxy.mode = 'none';
  await f.sync();
  assert.equal(env.HTTPS_PROXY, undefined);
  assert.deepEqual(f.inUse(), { source: 'none' });
});

test('an idle app does not keep asking: the setting is read again only when something is about to go out', async () => {
  const env: NodeJS.ProcessEnv = {};
  const settings = { proxy: { mode: 'env' } } as Settings;
  let system: SystemProxy | undefined = { url: 'http://127.0.0.1:7897', noProxy: ['localhost'] };
  let reads = 0;
  const f = new SystemProxyFollower(
    () => settings,
    {
      read: async () => {
        reads++;
        return system;
      },
      env,
    },
  );
  await f.sync();
  assert.equal(reads, 1);
  // Nothing happens on its own: no timer was started.
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(reads, 1);

  // A turn right after: the look is recent enough.
  await f.fresh(30_000);
  assert.equal(reads, 1);

  // The user switches the proxy to another port; later a turn starts.
  system = { url: 'http://127.0.0.1:7890', noProxy: ['localhost'] };
  await f.fresh(0);
  assert.equal(reads, 2);
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7890', 'the turn goes out through the new route');

  // Several things starting at once share one look.
  await new Promise((r) => setTimeout(r, 5));
  await Promise.all([f.fresh(1), f.fresh(1), f.fresh(1)]);
  assert.equal(reads, 3);

  // Not following the system: nothing to read.
  settings.proxy.mode = 'none';
  await f.fresh(0);
  assert.equal(reads, 3);
  // Proxy variables of the user's own: nothing to read either.
  let other = 0;
  const g = new SystemProxyFollower(() => ({ proxy: { mode: 'env' } }) as Settings, { read: async () => (other++, system), env: { HTTPS_PROXY: 'http://corp:3128' } });
  await g.fresh(0);
  assert.equal(other, 0);
});

test("proxy variables that were already set are the user's: nothing is touched", async () => {
  const env: NodeJS.ProcessEnv = { https_proxy: 'http://corp-proxy:3128', NO_PROXY: 'internal' };
  const { f, changes } = follower(env);
  await f.sync();
  assert.deepEqual(env, { https_proxy: 'http://corp-proxy:3128', NO_PROXY: 'internal' });
  assert.deepEqual(f.inUse(), { source: 'env', url: 'http://corp-proxy:3128' });
  assert.equal(changes(), 0);
});

test('a NO_PROXY of the user is kept next to the system proxy; a custom address is reported as such', async () => {
  const env: NodeJS.ProcessEnv = { NO_PROXY: 'mine.example' };
  const { f } = follower(env);
  await f.sync();
  assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:7897');
  assert.equal(env.NO_PROXY, 'mine.example');

  const custom = follower({}, 'custom', 'http://10.1.1.1:8080');
  await custom.f.sync();
  assert.deepEqual(custom.f.inUse(), { source: 'custom', url: 'http://10.1.1.1:8080' });
});

test('ALL_PROXY is the per-scheme fallback, and Settings reports the effective HTTPS route without its password', async () => {
  const url = 'http://user:secret@proxy.test:8888';
  const masked = 'http://user:••••••@proxy.test:8888';
  const env = { ALL_PROXY: url };
  assert.deepEqual(environmentProxies(env), { httpProxy: url, httpsProxy: url });
  const { f } = follower(env);
  await f.sync();
  assert.deepEqual(f.inUse(), { source: 'env', url: masked });
  assert.deepEqual(env, { ALL_PROXY: url });
  const mixed = { ALL_PROXY: 'http://other', all_proxy: 'http://fallback', HTTPS_PROXY: 'http://upper', https_proxy: url };
  assert.deepEqual(environmentProxies(mixed), { httpProxy: 'http://fallback', httpsProxy: url });
  assert.deepEqual(follower(mixed).f.inUse(), { source: 'env', url: masked });
  assert.deepEqual(follower({}, 'custom', url).f.inUse(), { source: 'custom', url: masked });
  for (const malformed of ['user:secret@proxy.test', 'http://user:secret#tail@proxy.test', 'http://user:secret@']) {
    assert.equal(maskProxy(malformed), '••••••');
  }
});

test('a failed system lookup preserves the last route; a successful disabled result clears it', async (t) => {
  const env: NodeJS.ProcessEnv = {};
  const system = { url: 'http://user:secret@system.test:3128', noProxy: ['localhost'] };
  const warn = t.mock.method(console, 'warn', () => {});
  let calls = 0, changes = 0;
  const f = new SystemProxyFollower(() => ({ proxy: { mode: 'env' } }) as Settings, {
    env, read: async () => {
      if (++calls === 1) return system;
      if (calls === 2) throw new Error('settings unavailable');
      return undefined;
    },
  });
  f.onChange = () => changes++;
  await f.sync();
  await f.sync();
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(changes, 1);
  assert.equal(env.HTTP_PROXY, system.url);
  assert.equal(env.NO_PROXY, 'localhost');
  assert.deepEqual(f.inUse(), { source: 'system', url: 'http://user:••••••@system.test:3128' });
  await f.sync();
  assert.deepEqual(env, {});
  assert.equal(changes, 2);
});

test('fresh callers await a pending lookup; switching off during it cannot reapply stale settings', async () => {
  const env: NodeJS.ProcessEnv = {};
  const settings = { proxy: { mode: 'env' } } as Settings;
  let finish!: (route: SystemProxy) => void;
  const reading = new Promise<SystemProxy>((resolve) => { finish = resolve; });
  let calls = 0;
  const f = new SystemProxyFollower(() => settings, { env, read: () => { calls++; return reading; } });
  const pending = f.sync();
  let resolved = false;
  const second = f.fresh().then(() => { resolved = true; });
  await Promise.resolve();
  assert.equal(resolved, false);
  assert.equal(calls, 1);
  settings.proxy.mode = 'none';
  await f.sync();
  finish({ url: 'http://proxy.test:3128', noProxy: [] });
  await Promise.all([pending, second]);
  assert.deepEqual(env, {});
});
