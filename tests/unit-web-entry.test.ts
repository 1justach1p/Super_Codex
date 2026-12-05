import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const { webSourceHash, webStampPath, webState, canBuildWeb, ensureWeb } = createRequire(import.meta.url)('../bin/web-entry.cjs') as {
  webSourceHash(root: string): string;
  webStampPath(root: string): string;
  webState(root: string): 'fresh' | 'stale' | 'missing';
  canBuildWeb(root: string): boolean;
  ensureWeb(root: string, opts?: { rebuild?: boolean }): { built: boolean; note?: string };
};

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-web-'));
after(() => fs.rmSync(root, { recursive: true, force: true }));
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

test('web bundle: missing, stale until stamped with the sources, stale again after an edit', () => {
  write('web/src/main.tsx', 'export {}');
  write('shared/types.ts', 'export type X = 1;');
  assert.equal(webState(root), 'missing');

  write('web/dist/index.html', '<!doctype html>');
  assert.equal(webState(root), 'stale', 'built by hand, with no record of its sources');

  fs.writeFileSync(webStampPath(root), JSON.stringify({ sources: webSourceHash(root) }));
  assert.equal(webState(root), 'fresh');

  // The bundle itself is not a source: writing into web/dist changes nothing.
  write('web/dist/assets/index-abc.js', 'console.log(1)');
  assert.equal(webState(root), 'fresh');

  write('web/src/main.tsx', 'export const edited = true;');
  assert.equal(webState(root), 'stale');
  fs.writeFileSync(webStampPath(root), JSON.stringify({ sources: webSourceHash(root) }));
  write('shared/types.ts', 'export type X = 2;');
  assert.equal(webState(root), 'stale', 'the shared types are part of the UI too');
});

test('web bundle: without the build tools nothing is built and the app still starts', () => {
  assert.equal(canBuildWeb(root), false);
  const r = ensureWeb(root);
  assert.equal(r.built, false);
  assert.equal(ensureWeb(root, { rebuild: false }).built, false);
});
