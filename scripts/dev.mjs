// Development mode: the server (restarting on change) and the Vite dev server with hot reload.
//
//   npm run dev            → UI on http://127.0.0.1:5173, API on http://127.0.0.1:4680
//   npm run dev -- --port 4700

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
// The port options are this script's (the UI's proxy needs the port); everything else goes to the server.
let apiPort = 4680;
const serverArgs = [];
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if ((a === '--port' || a === '-p') && i + 1 < args.length) apiPort = Number(args[++i]);
  else if (a.startsWith('--port=')) apiPort = Number(a.slice(7));
  else serverArgs.push(a);
}
const isWin = process.platform === 'win32';

const children = [];
function start(name, command, commandArgs, env = {}, pipeStdout = false) {
  const child = spawn(command, commandArgs, { cwd: root, stdio: ['inherit', pipeStdout ? 'pipe' : 'inherit', 'inherit'], env: { ...process.env, ...env }, shell: false });
  child.on('exit', (code) => {
    console.log(`[dev] ${name} exited${code === null ? '' : ` with code ${code}`}`);
    shutdown(code ?? 0);
  });
  children.push(child);
  return child;
}

let closing = false;
function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  for (const c of children) if (c.exitCode === null) c.kill();
  setTimeout(() => process.exit(code), 300);
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const server = start('server', process.execPath, ['--watch', 'server/main.ts', '--port', String(apiPort), ...serverArgs], {}, true);
const vite = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
// The server moves to the next free port when its own is taken: the UI's /api proxy is pointed
// at the port it really listens on, read from its banner, so it never talks to another server.
let webPort;
let out = '';
server.stdout.setEncoding('utf8');
server.stdout.on('data', (s) => {
  process.stdout.write(s);
  out = (out + s).slice(-4000);
  if (/Super Codex is already running at /.test(out)) {
    // (`node --watch` would just wait for a change.)
    console.error('[dev] another server holds this data directory: stop it, or pass --data-dir <dir>');
    out = '';
    shutdown(1);
    return;
  }
  const m = /This computer:\s+https?:\/\/localhost:(\d+)\s/.exec(out);
  if (!m) return;
  out = '';
  const port = Number(m[1]);
  if (webPort === undefined) {
    if (closing) return;
    webPort = port;
    if (port !== apiPort) console.log(`[dev] port ${apiPort} is taken: the server listens on ${port}, and the UI's /api proxy with it`);
    start('web', process.execPath, [vite, '--config', 'web/vite.config.ts'], { SC_API: `http://127.0.0.1:${port}` });
  } else if (port !== webPort) {
    console.log(`[dev] the server now listens on ${port}, the UI's /api proxy still on ${webPort}: restart npm run dev`);
  }
});
if (isWin) process.stdin.resume();
