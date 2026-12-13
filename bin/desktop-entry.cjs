'use strict';

// npm run build:desktop -- --outdir .tmp-wpf-test
// SUPER_CODEX_DESKTOP_OUTDIR selects the same build for --app and --start.
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const root = path.resolve(__dirname, '..');
const src = path.join(root, 'desktop');
const build = path.join(root, 'scripts', 'build-desktop.ps1');

function sourceHash() {
  const sources = fs.readdirSync(src, { withFileTypes: true })
    .filter(f => f.isFile() && /\.cs$/i.test(f.name))
    .map(f => f.name).sort();
  const hash = crypto.createHash('sha256');
  for (const name of [...sources, 'Theme.xaml', 'app.manifest', 'icon.ico']) {
    hash.update(name).update('\0').update(fs.readFileSync(path.join(src, name))).update('\0');
  }
  return hash.update(fs.readFileSync(build)).digest('hex');
}

function ensureDesktop(outdir = process.env.SUPER_CODEX_DESKTOP_OUTDIR || 'desktop-wpf') {
  if (process.platform !== 'win32') throw new Error('The Windows desktop host requires Windows. Use npm run server for server-only mode.');
  if (!outdir.trim()) throw new Error('Expected a desktop output directory.');
  const dist = path.resolve(root, outdir);
  const exe = path.join(dist, 'Super Codex.exe');
  const stamp = path.join(dist, '.build');
  const digest = sourceHash();
  const fresh = () => fs.existsSync(exe) && fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === digest;
  if (fresh()) return exe;
  const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // Do not import PowerShell 7 modules into the system PowerShell 5.1 process.
  const env = { ...process.env, PSModulePath: path.join(path.dirname(ps), 'Modules') };
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', build, '-OutDir', dist, '-SourceHash', digest];
  const child = spawnSync(ps, args, { cwd: root, env, windowsHide: true, stdio: 'inherit' });
  if (child.error) throw child.error;
  if (child.status !== 0 || !fresh()) throw new Error('Windows app could not be built. See the build error above.');
  return exe;
}

module.exports = { ensureDesktop };
if (require.main === module) {
  try {
    const { values } = parseArgs({ options: { required: { type: 'boolean' }, outdir: { type: 'string' }, 'print-stamp': { type: 'boolean' } } });
    if (values['print-stamp']) console.log(sourceHash());
    else if (process.platform === 'win32' || values.required) ensureDesktop(values.outdir);
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
