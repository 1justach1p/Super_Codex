import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expandHome } from './util.ts';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Repository root (the folder holding `server/`, `web/`, `node_modules/`). */
export const APP_ROOT = path.resolve(here, '..');

let dataHome = path.resolve(expandHome(process.env.SUPER_CODEX_HOME || path.join(os.homedir(), '.super-codex')));

export function setDataHome(dir: string): void {
  dataHome = path.resolve(expandHome(dir));
}

export function dataDir(...parts: string[]): string {
  return path.join(dataHome, ...parts);
}

export function ensureDataDirs(): void {
  // Owner-only on POSIX: the folder holds API keys and conversation history (ignored on Windows).
  for (const d of ['', 'threads', 'attachments', 'logs', 'runtime']) {
    fs.mkdirSync(dataDir(d), { recursive: true, mode: 0o700 });
  }
}

export function threadDir(threadId: string): string {
  return dataDir('threads', threadId);
}

export const WEB_DIST = path.join(APP_ROOT, 'web', 'dist');

export function appVersion(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(APP_ROOT, 'package.json'), 'utf8')).version as string;
  } catch {
    return '0.0.0';
  }
}

/** Builds from different revisions can share a package version. The web launcher
 * stamps a content hash, not a timestamp, so a no-op rebuild is not an upgrade. */
export function webBuildId(): string | undefined {
  try {
    const { sources } = JSON.parse(fs.readFileSync(path.join(WEB_DIST, '.build.json'), 'utf8'));
    return typeof sources === 'string' ? sources : undefined;
  } catch {
    return undefined; // Vite development or an unstamped distribution
  }
}
