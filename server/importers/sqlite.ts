// Scans only stat the source files. SQLite itself runs in the worker and can create a shared
// memory file even with readOnly set, so it must never open a live WAL in its original directory.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import type { DatabaseSync } from 'node:sqlite';

export function databaseStamp(file: string): string {
  return [file, file + '-wal'].map((p) => {
    const st = fs.statSync(p, { bigint: true, throwIfNoEntry: false });
    return st ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':') : '';
  }).join('|');
}

/** An immutable connection cannot see committed WAL frames. If there is a WAL, let SQLite
 * rebuild its index in a private copy. A stamp on both sides detects concurrent writes. */
export function readSnapshot<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const sqlite = process.getBuiltinModule('node:sqlite') as typeof import('node:sqlite') | undefined;
  if (!sqlite) throw new Error('Reading this database requires Node.js with SQLite support.');
  for (let n = 0; n < 3; n++) {
    const stamp = databaseStamp(file);
    let dir: string | undefined;
    try {
      let src: string;
      if (stamp.endsWith('|')) {
        src = pathToFileURL(file).href + '?mode=ro&immutable=1';
      } else {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sc-import-db-'));
        src = path.join(dir, 'copy.db');
        for (const suffix of ['', '-wal']) fs.copyFileSync(file + suffix, src + suffix, fs.constants.COPYFILE_FICLONE);
        if (databaseStamp(file) !== stamp) continue;
      }
      const db = new sqlite.DatabaseSync(src, { readOnly: true });
      try {
        const result = fn(db);
        if (dir || databaseStamp(file) === stamp) return result;
      } finally {
        db.close();
      }
    } catch (err) {
      if (databaseStamp(file) === stamp) throw err;
    } finally {
      if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  throw new Error('The source database is changing. Try again when the agent is idle.');
}
