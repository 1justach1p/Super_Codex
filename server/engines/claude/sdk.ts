import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Options, Query, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { APP_ROOT } from '../../paths.ts';
import { isWindows } from '../../util.ts';

// The Claude Agent SDK is an optional dependency: it is loaded on demand so that a missing
// package only marks the runtime as "not installed". Everything the engine needs from the SDK
// goes through the narrow `ClaudeSdk` surface below, which tests replace with a fake.

export type SdkOptions = Options;
export type SdkUserMessage = SDKUserMessage;

/** The subset of the SDK's `Query` the engine relies on. */
export type QueryLike = Pick<Query, 'interrupt' | 'setPermissionMode' | 'setModel' | 'applyFlagSettings' | 'initializationResult' | 'close'> & AsyncIterable<SdkMessage>;

/**
 * Messages are consumed structurally: the CLI adds fields faster than the published types
 * (for example `unifiedWindows` on rate-limit events), so the mapper guards what it reads.
 */
export type SdkMessage = { type: string; subtype?: string; [key: string]: any };

export interface ClaudeSdk {
  query(params: { prompt: AsyncIterable<SdkUserMessage>; options?: SdkOptions }): QueryLike;
}

export type SdkLoader = () => Promise<ClaudeSdk>;

const SDK_PACKAGE = '@anthropic-ai/claude-agent-sdk';
let cached: Promise<ClaudeSdk> | undefined;

/** Import the real SDK (once). Rejects when the optional dependency is not installed. */
export const loadRealSdk: SdkLoader = () => {
  cached ??= import(SDK_PACKAGE).then((m) => ({ query: (m as { query: ClaudeSdk['query'] }).query }));
  cached.catch(() => {
    cached = undefined;
  });
  return cached;
};

const require_ = createRequire(import.meta.url);

/** Where the SDK package lives, or undefined when it is not installed. */
export function sdkPackageDir(): string | undefined {
  try {
    return path.dirname(require_.resolve(`${SDK_PACKAGE}/package.json`));
  } catch {
    const guess = path.join(APP_ROOT, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
    return fs.existsSync(path.join(guess, 'package.json')) ? guess : undefined;
  }
}

export function sdkPackageInfo(): { version?: string; claudeCodeVersion?: string } {
  const dir = sdkPackageDir();
  if (!dir) return {};
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')) as { version?: string; claudeCodeVersion?: string };
    return { version: pkg.version, claudeCodeVersion: pkg.claudeCodeVersion };
  } catch {
    return {};
  }
}

/** The Claude Code binary that ships with the SDK for this platform (a per-platform optional package). */
export function bundledExecutable(): string | undefined {
  const dir = sdkPackageDir();
  if (!dir) return undefined;
  const exe = isWindows ? 'claude.exe' : 'claude';
  const base = `claude-agent-sdk-${process.platform}-${process.arch}`;
  const names = process.platform === 'linux' ? [base, `${base}-musl`] : [base];
  for (const name of names) {
    const candidates = [path.join(path.dirname(dir), name, exe)];
    try {
      candidates.unshift(path.join(path.dirname(require_.resolve(`@anthropic-ai/${name}/package.json`)), exe));
    } catch {
      /* not installed for this platform */
    }
    for (const c of candidates) if (fs.existsSync(c)) return c;
  }
  return undefined;
}
