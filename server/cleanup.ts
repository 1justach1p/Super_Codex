// Clears files nothing refers to any more: uploaded and imported attachments, and the image
// copies kept for model requests (tool screenshots, MCP images). They are never removed while
// a conversation still mentions them (transcript, model history, queued messages), and only
// once they are a few weeks old, so a draft's fresh upload is never touched.
import fsp from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from './paths.ts';
import { errMessage } from './util.ts';

const MIN_AGE = 14 * 86_400_000;
/** Separators as they appear in JSON text: `/`, `\` or an escaped `\\`. */
const SEP = String.raw`(?:\\\\|\\|/)+`;
const ATTACHMENT_REF = new RegExp(String.raw`attachments${SEP}(at_[A-Za-z0-9_-]+)`, 'g');
const TMP_REF = new RegExp(String.raw`tmp${SEP}(images|mcp)${SEP}([A-Za-z0-9._-]+)`, 'g');

const pause = () => new Promise((r) => setImmediate(r));

async function filesUnder(dir: string): Promise<string[]> {
  const out: string[] = [];
  const entries = await fsp.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...(await filesUnder(p)));
    else out.push(p);
  }
  return out;
}

/** Names of attachments (`at_…`) and tmp image files that some saved text mentions. */
async function references(): Promise<{ attachments: Set<string>; tmp: Set<string> }> {
  const attachments = new Set<string>();
  const tmp = new Set<string>();
  const files = [dataDir('state.json'), ...(await filesUnder(dataDir('threads')))];
  for (const f of files) {
    let text: string;
    try {
      text = await fsp.readFile(f, 'utf8');
    } catch {
      continue;
    }
    for (const m of text.matchAll(ATTACHMENT_REF)) attachments.add(m[1]);
    for (const m of text.matchAll(TMP_REF)) tmp.add(`${m[1]}/${m[2]}`);
    await pause();
  }
  return { attachments, tmp };
}

async function oldEnough(p: string, t: number): Promise<boolean> {
  const st = await fsp.stat(p).catch(() => null);
  return !!st && t - st.mtimeMs > MIN_AGE;
}

export async function sweepUnusedFiles(): Promise<{ removed: number }> {
  const refs = await references();
  const t = Date.now();
  let removed = 0;
  for (const id of await fsp.readdir(dataDir('attachments')).catch(() => [] as string[])) {
    if (!id.startsWith('at_') || refs.attachments.has(id)) continue;
    const dir = dataDir('attachments', id);
    if (!(await oldEnough(dir, t))) continue;
    await fsp.rm(dir, { recursive: true, force: true }).then(() => removed++, () => {});
  }
  for (const sub of ['images', 'mcp'] as const) {
    for (const name of await fsp.readdir(dataDir('tmp', sub)).catch(() => [] as string[])) {
      if (refs.tmp.has(`${sub}/${name}`)) continue;
      const file = dataDir('tmp', sub, name);
      if (!(await oldEnough(file, t))) continue;
      await fsp.rm(file, { force: true }).then(() => removed++, () => {});
    }
  }
  return { removed };
}

/** Run the sweep once, a while after start, in the background. */
export function scheduleSweep(delayMs = 120_000): void {
  const timer = setTimeout(() => {
    sweepUnusedFiles()
      .then(({ removed }) => removed && console.log(`[cleanup] removed ${removed} unused attachment(s) and image cop(ies)`))
      .catch((e) => console.error('[cleanup]', errMessage(e)));
  }, delayMs);
  timer.unref();
}
