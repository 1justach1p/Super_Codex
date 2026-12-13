import { once } from 'node:events';
import { parentPort, workerData } from 'node:worker_threads';
import { errMessage, HttpError } from '../util.ts';
import { readSnapshot } from './sqlite.ts';
import type { DatabaseJob, UploadJob, UploadResult } from './worker-client.ts';

async function run(job: DatabaseJob | UploadJob): Promise<void> {
  const port = parentPort!;
  if (job.kind === 'upload') {
    const { parseUploadFile } = await import('./files.ts');
    for await (const item of parseUploadFile(job.name, job.file)) {
      const { conv, ...meta } = item;
      let value: UploadResult;
      try {
        value = { ...meta, value: await conv() };
      } catch (e) {
        if (e instanceof HttpError) throw e;
        value = { ...meta, error: errMessage(e) };
      }
      const next = once(port, 'message');
      port.postMessage({ value });
      await next;
    }
    return;
  }
  if (job.kind !== 'codex-titles') {
    const { listOpencode, loadOpencode } = await import('./sources/opencode.ts');
    const value = readSnapshot(job.file, (db) => job.kind === 'opencode-list' ? listOpencode(db, job.file) : loadOpencode(db, job.version, job.id));
    port.postMessage({ value });
    return;
  }
  const value = readSnapshot(job.file, (db) => {
    const rows = db.prepare("SELECT id, title FROM threads WHERE title <> '' AND (first_user_message IS NULL OR TRIM(title) <> TRIM(first_user_message))").iterate();
    const titles = new Map<string, string>();
    for (const { id, title } of rows) {
      if (typeof id === 'string' && typeof title === 'string' && title.trim()) titles.set(id, title.trim());
    }
    return titles;
  });
  port.postMessage({ value });
}

void run(workerData).then(
  () => parentPort!.postMessage({ done: true }),
  (e) => parentPort!.postMessage({ error: errMessage(e), status: e instanceof HttpError ? e.status : 400 }),
);
