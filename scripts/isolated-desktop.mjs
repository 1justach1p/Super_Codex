// Run tests outside the interactive desktop. Compile only the test helper; the app never needs it.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const args = process.argv.slice(2);
if (!args.length) throw new Error('Expected a Node script or a Node test command.');
let program = process.execPath;
if (process.platform === 'win32') {
  const source = path.join(import.meta.dirname, 'IsolatedDesktop.cs');
  const cache = path.resolve(import.meta.dirname, '..', 'node_modules', '.cache', 'super-codex');
  fs.mkdirSync(cache, { recursive: true });
  const id = createHash('sha256').update(fs.readFileSync(source)).digest('hex').slice(0, 16);
  program = path.join(cache, `desktop-qa-${id}.exe`);
  if (!fs.existsSync(program)) {
    const fx = process.arch === 'ia32' ? 'Framework' : 'Framework64';
    const csc = path.join(process.env.SystemRoot, 'Microsoft.NET', fx, 'v4.0.30319', 'csc.exe');
    const result = spawnSync(csc, ['/nologo', '/target:exe', '/optimize+', `/out:${program}`, source], { stdio: 'inherit', windowsHide: true });
    if (result.error || result.status) throw result.error || new Error('Failed to build the desktop test helper.');
  }
  args.unshift(process.execPath);
}
const run = spawnSync(program, args, { stdio: 'inherit', windowsHide: true });
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
