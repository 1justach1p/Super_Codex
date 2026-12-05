'use strict';

// Starting, finding and stopping the Super Codex server. Shared by the Electron shell
// (main.cjs) and the browser-window fallback (browser-app.mjs).

const { execFile, spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const { serverEntryAsync } = require('../bin/server-entry.cjs');
const { ensureWebAsync } = require('../bin/web-entry.cjs');

const ROOT = path.resolve(__dirname, '..');
const IS_WIN = process.platform === 'win32';

function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Same rule as server/paths.ts: SUPER_CODEX_HOME or ~/.super-codex. */
function dataHome() {
  return path.resolve(expandHome(process.env.SUPER_CODEX_HOME || path.join(os.homedir(), '.super-codex')));
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
  } catch {
    return fallback;
  }
}

function writeJson(file, value) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
    fs.renameSync(tmp, file);
  } catch {
    try {
      fs.writeFileSync(file, JSON.stringify(value, null, 1));
    } catch {
      /* preferences are best-effort */
    }
  }
}

/**
 * The data directory of a server started with `args`: its --data-dir (the last one, as the
 * server reads them), otherwise dataHome() — the same rule as server/main.ts and server/paths.ts.
 */
function serverHome(args = []) {
  let dir;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--data-dir') dir = args[++i];
    else if (String(args[i]).startsWith('--data-dir=')) dir = String(args[i]).slice('--data-dir='.length);
  }
  return dir ? path.resolve(expandHome(String(dir))) : dataHome();
}

function readSettings(home = dataHome()) {
  return readJson(path.join(home, 'settings.json'), {});
}

/** Port given through SUPER_CODEX_PORT, if valid. */
function envPort() {
  const env = Number(process.env.SUPER_CODEX_PORT);
  return Number.isInteger(env) && env > 0 && env < 65536 ? env : undefined;
}

function configuredPort(home = dataHome()) {
  const env = envPort();
  if (env) return env;
  const p = Number(readSettings(home)?.lan?.port);
  return Number.isInteger(p) && p > 0 && p < 65536 ? p : 4680;
}

/** How far the server moves up from its port when that one is taken (server/main.ts: `want + 30`). */
const PORT_SPAN = 30;

/** Resolves to the server's status object when a Super Codex server answers on `port`. */
function probe(port, timeoutMs = 900) {
  return probeUrl(`http://127.0.0.1:${port}`, timeoutMs);
}

/** Resolves to the server's status object when a Super Codex server answers at `base` (scheme://host:port). */
function probeUrl(base, timeoutMs = 900) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL('/api/auth/status', base);
    } catch {
      resolve(null);
      return;
    }
    let req;
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      req?.destroy();
      resolve(v);
    };
    // A deadline of its own: the socket's idle timeout never fires while something keeps
    // sending, and a body cut off after the headers ends in neither 'end' nor 'error'.
    const deadline = setTimeout(() => finish(null), timeoutMs);
    const mod = u.protocol === 'https:' ? https : http;
    try {
      req = mod.get(u, { timeout: timeoutMs, headers: { accept: 'application/json' }, rejectUnauthorized: false }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (d) => {
          body += d;
          if (body.length > 4096) finish(null);
        });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            // Make sure it is our server and not something else that happens to listen here.
            finish(res.statusCode === 200 && typeof j.version === 'string' && 'authorized' in j ? j : null);
          } catch {
            finish(null);
          }
        });
        res.on('error', () => finish(null));
        res.on('close', () => finish(null));
      });
    } catch {
      finish(null);
      return;
    }
    req.on('timeout', () => finish(null));
    req.on('error', () => finish(null));
  });
}

/** The lowest port in [from, from + count) where a Super Codex server answers, all asked at once. */
async function scanPorts(from, count = PORT_SPAN, timeoutMs = 900) {
  // In parallel: on Windows a refused connection to this computer takes about as long as the timeout.
  const ports = [];
  for (let p = from; p < from + count && p < 65536; p++) ports.push(p);
  const hits = await Promise.all(ports.map((p) => probe(p, timeoutMs).then((j) => (j ? p : 0))));
  return hits.find(Boolean);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** Where this computer reaches the server described in a server.json. */
function localUrl(info) {
  const scheme = /^https:/i.test(String(info.url || '')) ? 'https' : 'http';
  const h = String(info.host || '');
  const host = !h || h === '0.0.0.0' || h === '::' || h === 'localhost' ? '127.0.0.1' : h.includes(':') ? `[${h}]` : h;
  return `${scheme}://${host}:${info.port}`;
}

/**
 * The server that holds data directory `home`, as it says in `<home>/server.json` (written by
 * the server once it listens, again after every change of port, removed when it stops), if
 * that process is still alive and answers. `url` is the address to use from this computer,
 * `advertised` the one the server wrote.
 */
async function runningServer(home = dataHome()) {
  const info = readJson(path.join(home, 'server.json'), null);
  if (!info || typeof info !== 'object' || !Number.isInteger(info.port) || !pidAlive(info.pid)) return null;
  const url = localUrl(info);
  if (!(await probeUrl(url))) return null;
  return { url, port: info.port, pid: info.pid, advertised: typeof info.url === 'string' ? info.url : url };
}

/** A server this process did not start: used as it is, and left running. */
function external(url, port, pid) {
  return { url, port, pid, owned: false, stop: async () => {}, logTail: () => '', onExit: () => {} };
}

function versionAtLeast(v, major, minor) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(v));
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a > major || (a === major && b >= minor);
}

/** Node can run the server's TypeScript sources directly from 22.18 (and 23.6+). */
function runsTypeScript(version) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(version));
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major === 22) return minor >= 18;
  if (major === 23) return minor >= 6;
  return major >= 24;
}

function which(cmd) {
  const exts = IS_WIN ? ['.exe', '.cmd', ''] : [''];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch {
        /* keep looking */
      }
    }
  }
  return undefined;
}

/** Asynchronous: the desktop shell's main process must not stall while a Node starts up. */
function nodeVersion(file) {
  return new Promise((resolve) => {
    try {
      execFile(file, ['-p', 'process.versions.node'], { encoding: 'utf8', windowsHide: true, timeout: 10_000 }, (err, stdout) => resolve(err ? undefined : String(stdout).trim() || undefined));
    } catch {
      resolve(undefined);
    }
  });
}

/** The built server is plain JavaScript: any Node 22 runs it. */
function runsBuild(version) {
  return versionAtLeast(version, 22, 0);
}

/**
 * The Node binary that will run the server: SUPER_CODEX_NODE, then `node` on PATH, then
 * (inside Electron) Electron's own Node. `accept` says which versions will do: by default
 * those that run the TypeScript sources, for the built server any Node 22.
 */
async function findNode(accept = runsTypeScript, versions = new Map()) {
  const tried = [];
  const candidates = [];
  if (process.env.SUPER_CODEX_NODE) candidates.push(process.env.SUPER_CODEX_NODE);
  // Outside Electron we are already running in a suitable Node.
  if (!process.versions.electron) candidates.push(process.execPath);
  const onPath = which('node');
  if (onPath && !/\.cmd$/i.test(onPath)) candidates.push(onPath);
  for (const file of candidates) {
    if (!versions.has(file)) versions.set(file, file === process.execPath && !process.versions.electron ? process.versions.node : await nodeVersion(file));
    const v = versions.get(file);
    tried.push(`${file} (${v ?? 'not runnable'})`);
    if (v && accept(v)) return { file, version: v, env: {}, tried };
  }
  if (process.versions.electron && accept(process.versions.node)) {
    return { file: process.execPath, version: process.versions.node, env: { ELECTRON_RUN_AS_NODE: '1' }, tried };
  }
  return { file: undefined, version: undefined, env: {}, tried };
}

/**
 * What to start and with which Node: the built server when it is up to date (building it
 * first when it is not), otherwise the TypeScript sources, which need a newer Node.
 */
async function serverCommand() {
  const versions = new Map();
  const any = await findNode(runsBuild, versions);
  let entry = { file: path.join(ROOT, 'server', 'main.ts'), built: false };
  if (any.file) {
    // The web UI is brought up to date alongside the server (both builds take a second or two).
    const [server, web] = await Promise.all([
      serverEntryAsync(ROOT, { node: any.file, env: any.env }).catch((e) => ({ ...entry, note: e.message })),
      ensureWebAsync(ROOT, { node: any.file, env: any.env }),
    ]);
    entry = server;
    if (web.note) entry.note = [entry.note, web.note].filter(Boolean).join('; ');
  }
  if (entry.built) return { node: any, entry };
  return { node: await findNode(runsTypeScript, versions), entry };
}

const LOG_LIMIT = 5 * 1024 * 1024;

/** Move a log over `limit` bytes to `<file>.1` (replacing the previous one). */
function rotateLog(file, limit = LOG_LIMIT) {
  try {
    if (fs.statSync(file).size > limit) fs.renameSync(file, `${file}.1`);
  } catch {
    /* no log yet, or it is busy: try again next time */
  }
}

/**
 * Find a running server or start one.
 * @returns {Promise<{url: string, port: number, pid?: number, owned: boolean, stop(): Promise<void>, logTail(): string, onExit(cb: (code: number|null) => void): void}>}
 */
async function ensureServer(opts = {}) {
  const home = serverHome(opts.args || []);
  // The server that holds this data directory, wherever it listens: never a second one beside
  // it (both would write the same files, and the last write wins).
  const running = await runningServer(home);
  if (running) return external(running.url, running.port, running.pid);
  // A server that does not write server.json (an older version): the server moves up to the
  // next free port when its own is taken, so look as far as it goes.
  const want = configuredPort(home);
  const found = await scanPorts(want);
  if (found) return external(`http://127.0.0.1:${found}`, found);

  const { node, entry } = await serverCommand();
  if (!node.file) {
    const e = new Error(`Node.js 22.18 or newer is required to run the Super Codex server.\nLooked at: ${node.tried.join('; ') || 'nothing on PATH'}\nInstall a current Node.js, or set SUPER_CODEX_NODE to its path.`);
    e.code = 'NO_NODE';
    throw e;
  }

  const logDir = path.join(dataHome(), 'logs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, 'server.log');
  rotateLog(logFile);
  const openLog = () => {
    const s = fs.createWriteStream(logFile, { flags: 'a' });
    s.on('error', () => {});
    return s;
  };
  let log = openLog();
  let logBytes = 0;
  try {
    logBytes = fs.statSync(logFile).size;
  } catch {
    /* new file */
  }
  /** Append to server.log, which is rotated while the server runs too (a server can run for weeks). */
  const writeLog = (s) => {
    log.write(s);
    logBytes += Buffer.byteLength(s);
    if (logBytes <= LOG_LIMIT) return;
    log.end();
    rotateLog(logFile, 0);
    log = openLog();
    logBytes = 0;
  };
  writeLog(`\n===== ${new Date().toISOString()}  starting server with ${node.file} (Node ${node.version}), ${entry.built ? 'built' : 'from sources'}${entry.note ? ` — ${entry.note}` : ''} =====\n`);

  const env = { ...process.env, ...node.env, SUPER_CODEX_EXIT_ON_STDIN_CLOSE: '1' };
  // Electron's own switches must not leak into a plain Node process.
  if (!node.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;

  const args = [entry.file, ...(opts.args || [])];
  // The server itself does not read SUPER_CODEX_PORT; hand it over explicitly.
  if (envPort() && !args.some((a) => a === '--port' || a === '-p' || a.startsWith('--port='))) args.push('--port', String(envPort()));
  const child = spawn(node.file, args, { cwd: ROOT, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  child.stdin.on('error', () => {});

  let tail = '';
  let exited = false;
  let exitCode = null;
  const exitListeners = [];
  const keep = (s) => {
    tail = (tail + s).slice(-6000);
    writeLog(s);
    if (opts.onLog) opts.onLog(s);
  };

  const ready = new Promise((resolve, reject) => {
    let buf = '';
    let done = false;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poll);
      fn(v);
    };
    const timer = setTimeout(() => finish(reject, Object.assign(new Error('The server did not become ready within 45 seconds.'), { code: 'TIMEOUT' })), 45_000);
    // Belt and braces: besides reading the banner, look for this very process in server.json
    // (not just any server on the expected ports: that could be another one).
    const poll = setInterval(async () => {
      const info = readJson(path.join(home, 'server.json'), null);
      if (info && info.pid === child.pid && Number.isInteger(info.port) && (await probeUrl(localUrl(info), 500))) finish(resolve, info.port);
    }, 700);
    // Decoded as a stream: a character split between two chunks must not turn into two broken ones.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (s) => {
      keep(s);
      buf = (buf + s).slice(-4000);
      // Up to the end of the line, so that a chunk ending inside the number is not read as a port.
      const m = /This computer:\s+https?:\/\/localhost:(\d+)\s/.exec(buf);
      if (m) finish(resolve, Number(m[1]));
    });
    child.stderr.on('data', (s) => keep(s));
    child.on('error', (e) => {
      keep(`\n[spawn error] ${e.message}\n`);
      finish(reject, Object.assign(new Error(`Could not start the server: ${e.message}`), { code: 'SPAWN' }));
    });
    child.on('close', (code) => {
      exited = true;
      exitCode = code;
      log.end(`\n===== server exited with code ${code} =====\n`);
      finish(reject, Object.assign(new Error(`The server stopped while starting (exit code ${code}).`), { code: 'EXITED', exitCode: code }));
      for (const cb of exitListeners) {
        try {
          cb(code);
        } catch {
          /* listener errors are not ours */
        }
      }
    });
  });

  const stop = () =>
    new Promise((resolve) => {
      if (exited) return resolve();
      const hard = setTimeout(() => {
        try {
          if (IS_WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          else child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }, 8000);
      child.once('close', () => {
        clearTimeout(hard);
        resolve();
      });
      // Closing stdin asks the server for a graceful shutdown (it flushes its state first).
      try {
        child.stdin.end();
      } catch {
        child.kill();
      }
    });

  let port;
  try {
    port = await ready;
  } catch (e) {
    e.logTail = tail;
    e.logFile = logFile;
    if (!exited) await stop();
    // Exit code 3: another server already holds this data directory (it started in the
    // meantime, or did not answer yet when we looked). Use that one.
    if (e.exitCode === ALREADY_RUNNING) {
      for (let i = 0; i < 10; i++) {
        const other = await runningServer(home);
        if (other) return external(other.url, other.port, other.pid);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    throw e;
  }
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    pid: child.pid,
    owned: true,
    stop,
    logTail: () => tail,
    logFile,
    get exited() {
      return exited;
    },
    get exitCode() {
      return exitCode;
    },
    onExit: (cb) => {
      if (exited) cb(exitCode);
      else exitListeners.push(cb);
    },
  };
}

/** The server's exit code when another one already holds its data directory (server/main.ts). */
const ALREADY_RUNNING = 3;

module.exports = { ROOT, IS_WIN, ALREADY_RUNNING, PORT_SPAN, dataHome, serverHome, readJson, writeJson, readSettings, configuredPort, envPort, probe, probeUrl, scanPorts, runningServer, findNode, serverCommand, runsTypeScript, runsBuild, versionAtLeast, which, ensureServer };
