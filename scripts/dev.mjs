// Development mode: the server (restarting on change) and the Vite dev server with hot reload.
//
//   npm run dev            → UI on http://127.0.0.1:5173, API on http://127.0.0.1:4680
//   npm run dev -- --port 4700

import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const apiPort = portArg >= 0 ? Number(args[portArg + 1]) : 4680;
const isWin = process.platform === 'win32';

const children = [];
function start(name, command, commandArgs, env = {}) {
  const child = spawn(command, commandArgs, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env }, shell: false });
  child.on('exit', (code) => {
    console.log(`[dev] ${name} exited${code === null ? '' : ` with code ${code}`}`);
    shutdown(code ?? 0);
  });
  children.push(child);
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

start('server', process.execPath, ['--watch', 'server/main.ts', '--port', String(apiPort), ...args.filter((a, i) => !(i === portArg || i === portArg + 1))]);
const vite = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');
start('web', process.execPath, [vite, '--config', 'web/vite.config.ts'], { SC_API: `http://127.0.0.1:${apiPort}` });
if (isWin) process.stdin.resume();
