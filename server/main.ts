import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import https from 'node:https';
import os from 'node:os';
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
import { Store } from './store.ts';
import { SystemProxyFollower } from './sysproxy.ts';
import type { ProxyInUse } from './sysproxy.ts';
import { UsageLog } from './usage.ts';
import { HttpError, errMessage, isWindows, localIPs } from './util.ts';

interface Args {
  port?: number;
  host?: string;
  lan?: boolean;
  open: boolean;
  dataDir?: string;
  requireAuth: boolean;
  cert?: string;
  key?: string;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const a: Args = { open: false, requireAuth: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    const next = () => argv[++i];
    if (v === '--port' || v === '-p') a.port = Number(next());
    else if (v.startsWith('--port=')) a.port = Number(v.slice(7));
    else if (v === '--host') a.host = next();
    else if (v === '--lan') a.lan = true;
    else if (v === '--no-lan' || v === '--local') a.lan = false;
    else if (v === '--open') a.open = true;
    else if (v === '--data-dir') a.dataDir = next();
    else if (v === '--require-auth') a.requireAuth = true;
    else if (v === '--cert') a.cert = next();
    else if (v === '--key') a.key = next();
    else if (v === '--help' || v === '-h') a.help = true;
  }
  return a;
}

const HELP = `Super Codex ${appVersion()}

Usage: super-codex [options]

  -p, --port <n>      Port to listen on (default: 4680, or the saved setting)
      --lan           Accept connections from other devices on the network
      --no-lan        Listen on this computer only
      --host <addr>   Bind to a specific address
      --open          Open the app in a browser window when ready
      --require-auth  Require pairing even for connections from this computer
      --cert/--key    TLS certificate and key (PEM files) to serve over HTTPS
      --data-dir <d>  Where to keep settings and conversations (default: ~/.super-codex)
`;

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(HELP);
    return;
  }
  if (args.dataDir) setDataHome(args.dataDir);
  ensureDataDirs();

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

  const sse = new SseHub(store.bus);
  const tls = args.cert && args.key ? { cert: fs.readFileSync(args.cert), key: fs.readFileSync(args.key) } : undefined;
  let listeningPort = 0;
  let server: http.Server | https.Server;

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
    proxy: async () => {
      await sysProxy.fresh(3000);
      return sysProxy.inUse();
    },
    relisten: async () => {
      await listen();
    },
  });

  const handler = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    try {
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
          const buf = await readBody(req);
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

  const listen = async (): Promise<void> => {
    const want = args.port ?? store.settings.lan.port ?? 4680;
    const host = args.host ?? (store.settings.lan.enabled ? '0.0.0.0' : '127.0.0.1');
    if (server) {
      sse.closeAll();
      await new Promise<void>((r) => server.close(() => r()));
      (server as http.Server).closeAllConnections?.();
    }
    for (let port = want; port < want + 30; port++) {
      const s = tls ? https.createServer(tls, handler) : http.createServer(handler);
      // Long-lived event streams must not be cut by idle timers.
      s.requestTimeout = 0;
      s.headersTimeout = 60_000;
      s.keepAliveTimeout = 75_000;
      const ok = await new Promise<boolean>((resolve) => {
        s.once('error', (e: NodeJS.ErrnoException) => {
          if (e.code !== 'EADDRINUSE') console.error('[server]', e.message);
          resolve(false);
        });
        s.listen(port, host, () => resolve(true));
      });
      if (ok) {
        server = s;
        listeningPort = port;
        banner(port, host, !!tls, auth.currentCode().code, store.settings.lan.enabled || !!args.host, args.requireAuth, sysProxy.inUse());
        return;
      }
    }
    throw new Error(`No free port found between ${want} and ${want + 29}.`);
  };

  await listen();
  void engines.sync();

  if (args.open) openBrowser(`${tls ? 'https' : 'http'}://localhost:${listeningPort}`);

  let closing = false;
  const shutdown = async (code = 0) => {
    if (closing) return;
    closing = true;
    console.log('\nShutting down…');
    scheduler.stop();
    providerAccounts.shutdown();
    try {
      await Promise.race([Promise.all([runtime.shutdown(), mcp.shutdown()]), new Promise((r) => setTimeout(r, 5000))]);
      killAllJobs();
      await Promise.all([store.flush(), registry.flush()]);
    } catch (e) {
      console.error(errMessage(e));
    }
    store.flushSync();
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));
  process.on('SIGHUP', () => void shutdown(0));
  process.on('uncaughtException', (e) => console.error('[uncaught]', e));
  process.on('unhandledRejection', (e) => console.error('[unhandled]', e));
  // A parent (desktop shell, launcher) can ask us to stop by closing our stdin.
  if (process.env.SUPER_CODEX_EXIT_ON_STDIN_CLOSE === '1') process.stdin.on('end', () => void shutdown(0)).resume();
}

function banner(port: number, host: string, tls: boolean, code: string, lan: boolean, requireAuth = false, route: ProxyInUse = { source: 'none' }): void {
  const scheme = tls ? 'https' : 'http';
  const lines = [`\n  Super Codex ${appVersion()}  ·  ${os.hostname()}`, `  Data: ${dataDir()}`];
  if (route.source === 'system') lines.push(`  Proxy: ${route.url} (the system setting; no proxy variables were set)`);
  lines.push('', `  This computer:   ${scheme}://localhost:${port}`);
  if (lan && host !== '127.0.0.1') {
    for (const ip of localIPs()) lines.push(`  Phone / tablet:  ${scheme}://${ip}:${port}`);
    lines.push(`  Pairing code:    ${code}   (also shown, with a QR code, under Remote access in the app)`);
  } else {
    lines.push('  Network access is off (start with --lan or enable it under Remote access).');
    // With --require-auth even this computer must pair, so the code has to be shown somewhere.
    if (requireAuth) lines.push(`  Pairing code:    ${code}`);
  }
  console.log(lines.join('\n') + '\n');
}

function openBrowser(url: string): void {
  try {
    if (isWindows) spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    else spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  } catch {
    /* the URL is printed in the banner */
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
