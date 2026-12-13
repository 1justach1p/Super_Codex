import { on } from 'node:events';
import { Worker } from 'node:worker_threads';
import { HttpError } from '../util.ts';
import type { Candidate, ParsedConversation } from './types.ts';
import type { UploadedConversation } from './files.ts';

export type DatabaseJob =
  | { kind: 'codex-titles'; file: string }
  | { kind: 'opencode-list'; file: string }
  | { kind: 'opencode-load'; file: string; id: string; version: 1 | 2 };
export type UploadJob = { kind: 'upload'; name: string; file: string };
export type UploadResult = Omit<UploadedConversation, 'conv'> & ({ value: ParsedConversation } | { error: string });

/** One worker per operation. No polling, open agent databases or retained parse buffers at idle.
 * Pull one result at a time: a large export must not fill the main thread's message queue. */
async function* results<T>(job: DatabaseJob | UploadJob, signal?: AbortSignal): AsyncGenerator<T> {
  if (signal?.aborted) return;
  const script = new URL(import.meta.url.endsWith('.ts') ? './import-worker.ts' : './import-worker.mjs', import.meta.url);
  const worker = new Worker(script, { workerData: job, resourceLimits: { maxOldGenerationSizeMb: 256 } });
  try {
    for await (const [message] of on(worker, 'message', { close: ['exit'], signal })) {
      if (message.done) return;
      if ('error' in message) throw new HttpError(message.status ?? 400, message.error);
      yield message.value as T;
      if (signal?.aborted) return;
      worker.postMessage('next');
    }
    throw new Error('The import worker stopped unexpectedly.');
  } catch (e) {
    if (signal?.aborted) return;
    if ((e as NodeJS.ErrnoException).code === 'ERR_WORKER_OUT_OF_MEMORY') {
      throw new HttpError(413, 'The conversation is too large to parse. Split it into smaller files.');
    }
    throw e;
  } finally {
    await worker.terminate();
  }
}

export function readDatabase(job: DatabaseJob & { kind: 'codex-titles' }): Promise<Map<string, string>>;
export function readDatabase(job: DatabaseJob & { kind: 'opencode-list' }): Promise<Candidate[]>;
export function readDatabase(job: DatabaseJob & { kind: 'opencode-load' }): Promise<ParsedConversation>;
export async function readDatabase(job: DatabaseJob): Promise<unknown> {
  for await (const value of results(job)) return value;
  throw new Error('The import worker produced no result.');
}

export function uploadedConversations(name: string, file: string, signal?: AbortSignal) {
  return results<UploadResult>({ kind: 'upload', name, file }, signal);
}
