import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { buildApi } from './api.ts';
import { Auth } from './auth.ts';
import { EngineManager } from './engines/manager.ts';
import { NativeEngine } from './engines/native/engine.ts';
import { McpManager } from './mcp/manager.ts';
import { listModels } from './engines/native/protocols/index.ts';
import { killAllJobs } from './engines/native/tools/shell.ts';
import { HANDLED, SseHub, readBody, sendError, sendJson, serveStatic } from './http.ts';
import { resetEnvRoute } from './net.ts';
import type { Ctx } from './http.ts';
import { WEB_DIST, appVersion, dataDir, ensureDataDirs, setDataHome } from './paths.ts';
import { ProviderAccountManager } from './providers/accounts/manager.ts';
import { ProviderRegistry } from './providers/registry.ts';
import { Runtime } from './runtime.ts';
import { Scheduler } from './scheduler.ts';
import { scheduleSweep } from './cleanup.ts';
import { Store } from './store.ts';
import { SystemProxyFollower } from './sysproxy.ts';
import type { ProxyInUse } from './sysproxy.ts';
import { UsageLog } from './usage.ts';
import { HttpError, errMessage, localIPs, readJsonSync, writeFileAtomic } from './util.ts';

interface Args {
  port?: number;
  host?: string;
  lan?: boolean;
  dataDir?: string;
  requireAuth: boolean;
  cert?: string;
  key?: string;
  help: boolean;
}

class ArgError extends Error {}

/**
 * Options as `--name value` or `--name=value`. Anything not understood stops the start: a
 * mistyped `--require-auth` or a `--cert` without its `--key` must not quietly give a server
 * that is more open than the one asked for.
 */
function parseArgs(argv: string[]): Args {
  const a: Args = { requireAuth: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
    const value = (): string => {
      const v = inline ?? argv[++i];
      if (v === undefined || v === '' || (inline === undefined && v.startsWith('-'))) throw new ArgError(`${name} needs a value`);
      return v;
    };
    const flag = () => {
      if (inline !== undefined) throw new ArgError(`${name} takes no value`);
    };
    switch (name) {
      case '--port':
      case '-p': {
        const v = value();
        if (!/^\d+$/.test(v) || Number(v) > 65535) throw new ArgError(`Not a port number: ${v}`);
        a.port = Number(v);
        break;
      }
      case '--host':
        a.host = value();
        break;
      case '--lan':
        flag();
        a.lan = true;
        break;
      case '--no-lan':
      case '--local':
        flag();
        a.lan = false;
        break;
      case '--data-dir':
        a.dataDir = value();
        break;
      case '--require-auth':
        flag();
        a.requireAuth = true;
        break;
      case '--cert':
        a.cert = value();
        break;
      case '--key':
        a.key = value();
        break;
      case '--help':
      case '-h':
        a.help = true;
        break;
      default:
        throw new ArgError(`Unknown option: ${arg}`);
    }
  }
  if (!!a.cert !== !!a.key) throw new ArgError('--cert and --key are given together (HTTPS needs both)');
  return a;
}

/** Exit code when another server already holds the data directory (the launchers know it). */
const ALREADY_RUNNING = 3;

// Publish a nonempty directory in one rename. A contender may remove only the marker
// of a dead owner, never the marker of the process that won a concurrent recovery.
function claimDirectory(): boolean {
  const lock = dataDir('server.lock');
  const stage = fs.mkdtempSync(dataDir('starting-'));
  const owner = String(process.pid);
  const marker = path.join(stage, owner);
  try {
    fs.writeFileSync(marker, '');
    for (let i = 0; i < 3; i++) {
      try {
        fs.renameSync(stage, lock);
        process.once('exit', () => {
          try { fs.unlinkSync(path.join(lock, owner)); fs.rmdirSync(lock); } catch { /* stale lock recovered on startup */ }
        });
        return true;
      } catch (e) {
        let entries: string[];
        try { entries = fs.readdirSync(lock); }
        catch (err) {
          // The previous owner (or another contender) removed it after the rename failed.
          if ((err as NodeJS.ErrnoException).code === 'ENOENT' && i < 2) continue;
          throw e;
        }
        for (const id of entries) {
          if (!/^\d+$/.test(id)) return false;
          // Our own PID can only be a stale marker left before the OS reused that PID.
          if (id !== owner) {
            try { process.kill(Number(id), 0); return false; }
            catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') return false; }
          }
          fs.rmSync(path.join(lock, id), { force: true });
        }
        try { fs.rmdirSync(lock); } catch { /* another starter won */ }
      }
    }
    return false;
  } finally {
    if (fs.existsSync(stage)) { fs.rmSync(marker, { force: true }); fs.rmdirSync(stage); }
  }
}

/** True when something answers HTTP at `url` within `timeoutMs` (any status will do). */
function answers(url: string, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let req: http.ClientRequest | undefined;
    const finish = (v: boolean) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req?.destroy();
      resolve(v);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    try {
      req = (url.startsWith('https:') ? https : http).get(url, { rejectUnauthorized: false, headers: { accept: 'application/json' } }, (res) => {
        res.resume();
        finish(true);
      });
      req.on('error', () => finish(false));
    } catch {
      finish(false);
    }
  });
}

/** The server `<dataDir>/server.json` names, if that process is alive and answers; a stale file is ignored. */
async function runningServer(): Promise<{ url: string; pid: number } | undefined> {
  const info = readJsonSync<{ pid?: unknown; port?: unknown; host?: unknown; url?: unknown } | null>(dataDir('server.json'), null);
  if (!info || typeof info.pid !== 'number' || info.pid === process.pid || typeof info.port !== 'number') return undefined;
  try {
    process.kill(info.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EPERM') return undefined;
  }
  const advertised = typeof info.url === 'string' ? info.url : '';
  const scheme = /^https:/i.test(advertised) ? 'https' : 'http';
  const h = typeof info.host === 'string' ? info.host : '';
  const host = !h || h === '0.0.0.0' || h === '::' || h === 'localhost' ? '127.0.0.1' : h.includes(':') ? `[${h}]` : h;
  const local = `${scheme}://${host}:${info.port}`;
  return (await answers(`${local}/api/auth/status`, 1500)) ? { url: advertised || local, pid: info.pid } : undefined;
}

const HELP = `Super Codex ${appVersion()}

Usage: super-codex [options]

  -p, --port <n>      Port to listen on (default: 4680, or the saved setting)
      --lan           Accept connections from other devices on the network
      --no-lan        Listen on this computer only
      --host <addr>   Bind to a specific address
      --require-auth  Require pairing even for connections from this computer
      --cert/--key    TLS certificate and key (PEM files) to serve over HTTPS
      --data-dir <d>  Where to keep settings and conversations (default: ~/.super-codex)
`;

async function main(): Promise<void> {
  let args: Args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (e) {
    if (!(e instanceof ArgError)) throw e;
    console.error(`${e.message}\n\n${HELP}`);
    process.exit(2);
  }
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.dataDir) setDataHome(args.dataDir);
  ensureDataDirs();
  const startedAt = Date.now();

  // One server per data directory: a second one would write the same files as the first.
  const other = await runningServer();
  if (other) {
    console.log(`Super Codex is already running at ${other.url} (pid ${other.pid})`);
    process.exit(ALREADY_RUNNING);
  }
  if (!claimDirectory()) {
    console.error('Super Codex is already starting or running in this data directory.');
    process.exit(ALREADY_RUNNING);
  }

  const store = new Store();
  store.load();
  if (args.lan !== undefined && args.lan !== store.settings.lan.enabled) store.updateSettings({ lan: { ...store.settings.lan, enabled: args.lan } });

  // Started from a shortcut there are no proxy variables: follow the system's proxy setting then.
  const sysProxy = new SystemProxyFollower(() => store.settings);
  sysProxy.onChange = resetEnvRoute;
  await sysProxy.sync();
  // No timer: an idle app does not start a program every minute to ask whether the proxy
  // changed. It looks again when something is about to go out (a turn, a provider check) and
  // its last look is more than half a minute old.
  store.bus.on((ev) => {
    if (ev.t === 'settings') void sysProxy.sync();
  });

  const auth = new Auth();
  auth.load();
  auth.requireAuth = args.requireAuth;

  const registry = new ProviderRegistry(store);
  registry.load();
  registry.setLister((p) => listModels(p, store.settings));
  const providerAccounts = new ProviderAccountManager(registry, () => store.settings);

  const usage = new UsageLog(store);
  usage.load();

  const runtime = new Runtime(store, registry, usage);
  // Worktrees deleted outside the app, and those beyond the limit (after the start-up rush).
  setTimeout(() => void runtime.tidyWorktrees(), 15_000).unref();
  // Snapshot repositories of folders that are gone or long unused.
  setTimeout(() => void runtime.tidySnapshots(), 20_000).unref();
  const native = new NativeEngine(store);
  runtime.registerEngine(native);

  const mcp = new McpManager(store);
  mcp.load();
  native.useMcp(mcp);
  runtime.mcp = mcp;
  runtime.beforeTurn = () => sysProxy.fresh();

  // Conversations run in the built-in engine. Other vendors' clients (Codex, Claude Code, Gemini
  // CLI…) are bridges the user may switch on one by one; until then their code is not even
  // loaded, and nothing on this computer is looked for or started.
  const engines = new EngineManager(store);
  // Spelled out one by one so that a bundler can see them (each becomes a file of its own that
  // is only read when its client is switched on).
  const bridges = {
    codex: () => import('./engines/codex/engine.ts'),
    claude: () => import('./engines/claude/engine.ts'),
    acp: () => import('./engines/acp/engine.ts'),
  };
  engines.setLoader(async (module) => {
    const m = await bridges[module]();
    await m.register({ runtime, manager: engines });
  });
  let runtimesOn = JSON.stringify(store.settings.externalRuntimes ?? []);
  store.bus.on((ev) => {
    if (ev.t !== 'settings') return;
    const next = JSON.stringify(ev.settings.externalRuntimes ?? []);
    if (next === runtimesOn) return;
    runtimesOn = next;
    // Which providers can run changed with it.
    registry.announce();
    void engines.sync({ probe: true });
  });

  const scheduler = new Scheduler(runtime);
  scheduler.start();
  // Attachments and image copies no conversation refers to any more.
  scheduleSweep();

  const sse = new SseHub(store.bus);
  const tls = args.cert && args.key ? { cert: fs.readFileSync(args.cert), key: fs.readFileSync(args.key) } : undefined;
  let listeningPort = 0;
  let listeningHost = '';
  /** The port asked for when the server last bound (it may have moved up from there). */
  let boundWant = -1;
  let server: http.Server | https.Server | undefined;
  /** A server being replaced: what it still answers closes its connection afterwards. */
  let retiring: http.Server | https.Server | undefined;
  /** Changes of address, one at a time. */
  let relistening: Promise<void> = Promise.resolve();

  const api = buildApi({
    runtime,
    auth,
    sse,
    engines,
    scheduler,
    mcp,
    providerAccounts,
    port: () => listeningPort,
    https: !!tls,
    pinnedAddress: args.port !== undefined || args.host !== undefined,
    proxy: async () => {
      await sysProxy.fresh(3000);
      return sysProxy.inUse();
    },
    relisten: () => (relistening = relistening.catch(() => {}).then(listen)),
  });

  const handler = async (req: IncomingMessage, res: ServerResponse, from?: http.Server | https.Server): Promise<void> => {
    try {
      // Being replaced: answer, then let go of the connection instead of keeping it alive.
      if (from && from === retiring) res.setHeader('connection', 'close');
      const url = new URL(req.url || '/', 'http://local');
      const access = auth.check(req);
      if (!access.hostOk) {
        res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('Forbidden: unrecognised Host header.');
        return;
      }
      res.setHeader('referrer-policy', 'no-referrer');
      res.setHeader('x-frame-options', 'SAMEORIGIN');

      if (url.pathname.startsWith('/api/')) {
        const match = api.match(req.method || 'GET', url.pathname);
        if (!match) throw new HttpError(404, 'Not found');
        if (!match.route.open && !access.authorized) throw new HttpError(401, 'This device is not paired yet', 'UNAUTHORIZED');
        auth.assertSameOrigin(req);
        let body: unknown;
        if (!match.route.raw && req.method !== 'GET' && req.method !== 'HEAD') {
          // Routes open to unpaired devices take small bodies only.
          const buf = await readBody(req, match.route.open ? 64 * 1024 : undefined);
          if (buf.length) {
            try {
              body = JSON.parse(buf.toString('utf8'));
            } catch {
              throw new HttpError(400, 'Request body must be JSON');
            }
          }
        }
        const ctx: Ctx = { req, res, url, params: match.params, query: url.searchParams, body, local: access.local, device: access.device, ip: access.ip };
        // Requests that make the server call out (testing a provider, listing its models…).
        if (req.method !== 'GET' && url.pathname.startsWith('/api/provider')) await sysProxy.fresh();
        const out = await match.route.handler(ctx);
        if (out !== HANDLED) sendJson(req, res, 200, out ?? { ok: true });
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
      if (await serveStatic(req, res, WEB_DIST, url.pathname)) return;
      if (!fs.existsSync(WEB_DIST)) {
        res.writeHead(503, { 'content-type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><meta charset="utf-8"><title>Super Codex</title><body style="font:16px system-ui;padding:40px;background:#171717;color:#eee"><h2>The web interface has not been built yet.</h2><p>Run <code>npm run build</code> in the Super Codex folder, then reload this page.</p>');
        return;
      }
      throw new HttpError(404, 'Not found');
    } catch (e) {
      if (!res.headersSent) sendError(req, res, e);
      else res.end();
    }
  };

  const serverFile = dataDir('server.json');
  /** Where this server is, for the launchers (`<dataDir>/server.json`). */
  const advertise = () => {
    const h = listeningHost;
    const shown = !h || h === '0.0.0.0' || h === '::' || h === '127.0.0.1' || h === '::1' ? 'localhost' : h.includes(':') ? `[${h}]` : h;
    const info = { pid: process.pid, port: listeningPort, host: listeningHost, url: `${tls ? 'https' : 'http'}://${shown}:${listeningPort}`, startedAt };
    void writeFileAtomic(serverFile, JSON.stringify(info, null, 1)).catch((e) => console.error('[server] could not write server.json:', errMessage(e)));
  };

  /** Bind to `host` on port `want` or the next free one; false when there is none. */
  const bind = async (want: number, host: string): Promise<boolean> => {
    for (let port = want; port < Math.min(want + 30, 65536); port++) {
      const s: http.Server | https.Server = tls ? https.createServer(tls, (q, r) => void handler(q, r, s)) : http.createServer((q, r) => void handler(q, r, s));
      // The time to receive a request (an upload included); event streams are responses, which it does not limit.
      s.requestTimeout = 10 * 60_000;
      s.headersTimeout = 60_000;
      s.keepAliveTimeout = 75_000;
      const code = await new Promise<string | undefined>((resolve) => {
        s.once('error', (e: NodeJS.ErrnoException) => {
          if (e.code !== 'EADDRINUSE') console.error('[server]', e.message);
          resolve(e.code ?? 'ERROR');
        });
        try {
          s.listen(port, host, () => resolve(undefined));
        } catch (e) {
          console.error('[server]', errMessage(e));
          resolve('ERROR');
        }
      });
      if (code === undefined) {
        server = s;
        const addr = s.address();
        listeningPort = addr && typeof addr === 'object' ? addr.port : port;
        listeningHost = host;
        boundWant = want;
        banner(listeningPort, host, !!tls, args.requireAuth ? auth.currentCode().code : '', store.settings.lan.enabled || !!args.host, args.requireAuth, sysProxy.inUse());
        advertise();
        return true;
      }
      // Only a taken port is worth moving up from (and port 0 is any port already).
      if (code !== 'EADDRINUSE' || want === 0) return false;
    }
    return false;
  };

  const listen = async (): Promise<void> => {
    const saved = store.settings.lan.port;
    const want = args.port ?? (Number.isInteger(saved) && saved > 0 && saved < 65536 ? saved : 4680);
    const host = args.host ?? (store.settings.lan.enabled ? '0.0.0.0' : '127.0.0.1');
    const old = server;
    if (old) {
      if ((want === boundWant || want === listeningPort) && host === listeningHost) {
        // Saving the fallback port we already occupy must not close the PATCH socket.
        boundWant = want;
        // A --port or --host given at start-up wins over the setting.
        if (args.port !== undefined || args.host !== undefined) console.log('[server] Started with --port/--host: the network setting applies when the server is started without them.');
        return;
      }
      // Port changes can be bound first. Let the PATCH response on the old socket
      // deliver the actual port even when the requested one was already taken.
      if (want !== listeningPort && want !== boundWant) {
        if (!(await bind(want, host))) throw new HttpError(409, 'Could not open the requested port.');
        retiring = old;
        sse.closeAll();
        old.close(() => { if (retiring === old) retiring = undefined; });
        old.closeIdleConnections();
        const cut = setTimeout(() => old.closeAllConnections(), 5000);
        cut.unref();
        old.once('close', () => clearTimeout(cut));
        return;
      }
      const before = { port: listeningPort, host: listeningHost };
      retiring = old;
      sse.closeAll();
      const closed = new Promise<void>((r) => old.close(() => r()));
      // Requests under way get their answer (their connection closes after it); whatever is
      // still open after a moment (a browser's idle connection, an event stream) is cut.
      const cut = setTimeout(() => old.closeAllConnections(), 2000);
      old.closeIdleConnections();
      await closed;
      clearTimeout(cut);
      retiring = undefined;
      server = undefined;
      if (await bind(want, host)) return;
      // The old address is better than none at all.
      if (await bind(before.port, before.host)) {
        console.error(`[server] Could not listen on ${host}:${want}; still on ${before.host}:${listeningPort}.`);
        return;
      }
      throw new Error(`No free port found between ${want} and ${want + 29}.`);
    }
    if (!(await bind(want, host))) throw new Error(`No free port found between ${want} and ${want + 29}.`);
  };

  await listen();
  // Only this process's own file goes, and only when it stops.
  process.prependOnceListener('exit', () => {
    try {
      if (JSON.parse(fs.readFileSync(serverFile, 'utf8'))?.pid === process.pid) fs.rmSync(serverFile, { force: true });
    } catch {
      /* already gone */
    }
  });
  void engines.sync();

  let closing = false;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    console.log('\nShutting down…');
    // Drain independent writes even if another component fails while stopping.
    const report = (e: unknown) => console.error(errMessage(e));
    const schedulesSaved = scheduler.stop().catch(report);
    providerAccounts.shutdown();
    await Promise.race([Promise.all([runtime.shutdown().catch(report), mcp.shutdown().catch(report)]), new Promise((r) => setTimeout(r, 5000))]);
    await killAllJobs().catch(report);
    await Promise.all([schedulesSaved, store.flush().catch(report), registry.flush().catch(report), auth.flush().catch(report)]);
    store.flushSync();
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGHUP', () => void shutdown(0));
  // One stray error must not take the running conversations down with it, but state is saved at
  // once in case the process is in a bad way, and a server that keeps failing stops cleanly
  // instead of limping on.
  let failures: number[] = [];
  process.on('uncaughtException', (e) => {
    console.error('[uncaught]', e);
    try {
      store.flushSync();
    } catch {
      /* nothing more to do */
    }
    const t = Date.now();
    failures = [...failures.filter((x) => t - x < 60_000), t];
    if (failures.length >= 20) {
      console.error('[fatal] 20 unexpected errors within a minute: stopping the server.');
      void shutdown(1);
    }
  });
  process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
  // A parent launcher can ask us to stop by closing our stdin.
  if (process.env.SUPER_CODEX_EXIT_ON_STDIN_CLOSE === '1') process.stdin.on('end', () => void shutdown(0)).resume();
}

function banner(port: number, host: string, tls: boolean, code: string, lan: boolean, requireAuth = false, route: ProxyInUse = { source: 'none' }): void {
  const scheme = tls ? 'https' : 'http';
  const lines = [`\n  Super Codex ${appVersion()}  ·  ${os.hostname()}`, `  Data: ${dataDir()}`];
  if (route.source === 'system') lines.push(`  Proxy: ${route.url} (the system setting; no proxy variables were set)`);
  lines.push('', `  This computer:   ${scheme}://localhost:${port}`);
  if (lan && host !== '127.0.0.1') {
    for (const ip of localIPs()) lines.push(`  Phone / tablet:  ${scheme}://${ip}:${port}`);
    lines.push(code ? `  Pairing code:    ${code}` : '  Pair a device in Settings > Remote access.');
  } else {
    lines.push('  Network access is off (start with --lan or enable it under Remote access).');
    // With --require-auth even this computer must pair, so the code has to be shown somewhere.
    if (requireAuth) lines.push(`  Pairing code:    ${code}`);
  }
  console.log(lines.join('\n') + '\n');
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
