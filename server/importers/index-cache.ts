// Listing metadata cache: one entry per conversation file, keyed by its path and stamp
// (size + mtime + parser version), kept in memory and persisted to `import-index.json`.

import fs from 'node:fs';
import { dataDir } from '../paths.ts';
import { debounce, writeFileAtomic } from '../util.ts';
import type { SessionMeta } from './types.ts';

interface Entry {
  /** Stamp the metadata was read for. */
  s: string;
  /** `null`: the file is not a conversation of its own (sub-agent log…). */
  m: SessionMeta | null;
}

interface FileShape {
  v: number;
  sources: Record<string, Record<string, Entry>>;
}

const VERSION = 1;

export class ImportIndex {
  private data: FileShape | null = null;
  private dirty = false;
  private readonly file: string;
  private readonly save = debounce(() => this.write(), 1000);

  constructor(file = dataDir('import-index.json')) {
    this.file = file;
  }

  private load(): FileShape {
    if (this.data) return this.data;
    let parsed: FileShape | null = null;
    try {
      parsed = JSON.parse(fs.readFileSync(this.file, 'utf8')) as FileShape;
    } catch {
      /* first run */
    }
    this.data = parsed && parsed.v === VERSION && parsed.sources && typeof parsed.sources === 'object' ? parsed : { v: VERSION, sources: {} };
    return this.data;
  }

  /** Cached metadata for this stamp; `undefined` on a miss. */
  get(source: string, ref: string, stamp: string): SessionMeta | null | undefined {
    const e = this.load().sources[source]?.[ref];
    return e && e.s === stamp ? e.m : undefined;
  }

  set(source: string, ref: string, stamp: string, meta: SessionMeta | null): void {
    const d = this.load();
    (d.sources[source] ??= {})[ref] = { s: stamp, m: meta };
    this.dirty = true;
    this.save();
  }

  /** Forget files that are gone. */
  prune(source: string, live: Set<string>): void {
    const map = this.load().sources[source];
    if (!map) return;
    for (const ref of Object.keys(map)) {
      if (!live.has(ref)) {
        delete map[ref];
        this.dirty = true;
      }
    }
    if (this.dirty) this.save();
  }

  /** Conversations known for a source (from the last scan, possibly in an earlier run). */
  count(source: string): number | undefined {
    const map = this.load().sources[source];
    if (!map) return undefined;
    let n = 0;
    for (const e of Object.values(map)) if (e.m) n++;
    return n;
  }

  private async write(): Promise<void> {
    if (!this.dirty || !this.data) return;
    this.dirty = false;
    await writeFileAtomic(this.file, JSON.stringify(this.data));
  }

  async flush(): Promise<void> {
    if (this.save.pending()) await this.save.flush();
    else await this.write();
  }
}
