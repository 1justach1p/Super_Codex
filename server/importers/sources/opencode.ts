// Parsing logic adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// opencode keeps conversations in SQLite (`$XDG_DATA_HOME/opencode/opencode.db`, override with
// `OPENCODE_DB`): V1 tables `session` / `message` / `part`, V2 tables `session_v2` /
// `session_message`. Older versions wrote JSON files under `storage/` (`session/<project>/<id>.json`,
// `message/<session>/<id>.json`, `part/<message>/<id>.json`). The database is only ever opened
// read-only; child (sub-agent) sessions are not listed on their own.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { UsageInfo } from '../../../shared/types.ts';
import { readDatabase } from '../worker-client.ts';
import { databaseStamp } from '../sqlite.ts';
import { ConvBuilder } from '../builder.ts';
import type { Candidate, ImportEnv, Importer, ParsedConversation, SessionMeta } from '../types.ts';
import { envDir, imageFromDataUrl, num, parseJson, str, titleLine, toMs, walkFiles } from '../util.ts';
import { contentParts, genericCall, genericResult, outcomeStatus } from './common.ts';

type Sqlite = typeof import('node:sqlite');

export function opencodeBase(env: ImportEnv): string {
  return path.join(envDir(env.env, 'XDG_DATA_HOME') ?? path.join(env.home, '.local', 'share'), 'opencode');
}

export function opencodeDb(env: ImportEnv): string {
  const custom = envDir(env.env, 'OPENCODE_DB');
  if (custom) return path.isAbsolute(custom) ? custom : path.join(opencodeBase(env), custom);
  return path.join(opencodeBase(env), 'opencode.db');
}

function tables(db: InstanceType<Sqlite['DatabaseSync']>): Set<string> {
  return new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
}

function usageOf(t: any): Partial<UsageInfo> | undefined {
  if (!t || typeof t !== 'object') return undefined;
  const read = num(t.cache?.read) ?? 0;
  const write = num(t.cache?.write) ?? 0;
  return { inputTokens: (num(t.input) ?? 0) + read + write, outputTokens: num(t.output) ?? 0, cachedTokens: read || undefined, cacheWriteTokens: write || undefined, reasoningTokens: num(t.reasoning) || undefined };
}

/** One opencode tool part / content item (V1 `part` and V2 `content[]` share most of the shape). */
function toolPart(b: ConvBuilder, cwd: string | undefined, p: any, ts?: number): void {
  const id = String(p.callID ?? p.id ?? '');
  const name = String(p.tool ?? p.name ?? 'tool');
  const st = p.state ?? {};
  const args = st.input && typeof st.input === 'object' ? st.input : {};
  const tool = genericCall(b, cwd, { callId: id, name, args, ts: toMs(p.time?.start ?? p.time?.created) ?? ts });
  const status = String(st.status ?? '');
  if (status === 'pending' || status === 'running') return;
  const text = typeof st.output === 'string' ? st.output : st.content !== undefined ? contentParts(st.content).text : typeof st.error === 'string' ? st.error : '';
  const failed = status === 'error';
  const start = toMs(p.time?.start ?? p.time?.ran ?? p.time?.created);
  const end = toMs(p.time?.end ?? p.time?.completed);
  genericResult(b, tool.callId, failed && typeof st.error === 'string' && !text ? st.error : text, failed, end ?? ts, {
    exitCode: typeof st.metadata?.exit === 'number' ? st.metadata.exit : undefined,
    durationMs: start && end && end >= start ? end - start : undefined,
    error: failed ? (typeof st.error === 'string' ? st.error : undefined) : undefined,
  });
}

/** V1 messages with their parts (database rows or JSON files). */
function v1Conversation(msgs: { id: string; data: any }[], parts: Map<string, any[]>, cwd: string | undefined): ConvBuilder {
  const b = new ConvBuilder();
  for (const m of msgs) {
    const d = m.data ?? {};
    const ts = toMs(d.time?.created);
    if (d.role === 'user') {
      const texts: string[] = [];
      const images = [];
      for (const p of parts.get(m.id) ?? []) {
        if (p.type === 'text' && typeof p.text === 'string' && !p.synthetic) texts.push(p.text);
        else if (p.type === 'file' && /^image\//.test(String(p.mime ?? ''))) {
          const img = imageFromDataUrl(p.url, p.filename);
          if (img) images.push(img);
        }
      }
      b.user({ ts, text: texts.join('\n').trim(), images: images.length ? images : undefined });
      continue;
    }
    if (d.role !== 'assistant') continue;
    b.noteModel(str(d.modelID));
    for (const p of parts.get(m.id) ?? []) {
      if (p.type === 'reasoning' && typeof p.text === 'string') b.reasoning(p.text, toMs(p.time?.start) ?? ts, p.time?.start && p.time?.end ? p.time.end - p.time.start : undefined);
      else if (p.type === 'text' && typeof p.text === 'string' && !p.synthetic) b.assistant(p.text, ts);
      else if (p.type === 'tool') toolPart(b, cwd, p, ts);
      else if (p.type === 'compaction') b.compaction(undefined, ts);
    }
    const u = usageOf(d.tokens);
    if (u) b.addUsage({ ...u, costUsd: num(d.cost) || undefined });
    if (d.error) b.mark(/abort/i.test(String(d.error.name ?? '')) ? 'interrupted' : 'failed', String(d.error.data?.message ?? d.error.name ?? 'error'));
  }
  return b;
}

function v2Conversation(rows: Iterable<{ type: string; time_created: number; data: string }>, cwd: string | undefined): ConvBuilder {
  const b = new ConvBuilder();
  for (const r of rows) {
    const d = parseJson<any>(r.data) ?? {};
    const ts = toMs(d.time?.created) ?? Number(r.time_created);
    switch (r.type) {
      case 'user': {
        const images = [];
        for (const f of Array.isArray(d.files) ? d.files : []) {
          if (!/^image\//.test(String(f?.mime ?? ''))) continue;
          const data = typeof f.data === 'string' ? f.data : undefined;
          const img = data?.startsWith('data:') ? imageFromDataUrl(data, f.name) : data ? { mediaType: String(f.mime), data, name: f.name } : undefined;
          if (img) images.push(img);
        }
        const text = typeof d.text === 'string' ? d.text : contentParts(d.content).text;
        b.user({ ts, text: text.trim(), images: images.length ? images : undefined });
        break;
      }
      case 'assistant': {
        b.noteModel(str(d.model?.id) ?? str(d.modelID));
        for (const p of Array.isArray(d.content) ? d.content : []) {
          if (p?.type === 'reasoning' && typeof p.text === 'string') b.reasoning(p.text, toMs(p.time?.created) ?? ts, p.time?.created && p.time?.completed ? p.time.completed - p.time.created : undefined);
          else if (p?.type === 'text' && typeof p.text === 'string') b.assistant(p.text, ts);
          else if (p?.type === 'tool') toolPart(b, cwd, p, ts);
        }
        const u = usageOf(d.tokens);
        if (u) b.addUsage({ ...u, costUsd: num(d.cost) || undefined });
        if (d.finish === 'error' && d.error) b.mark('failed', String(d.error.message ?? d.error));
        break;
      }
      case 'compaction':
        b.compaction(str(d.summary), ts, d.reason !== 'manual');
        break;
      case 'idle':
        b.endTurn({ status: outcomeStatus(d.outcome), ts });
        break;
      case 'model-switched':
        b.noteModel(str(d.model?.id));
        break;
      default:
        break; // system prompts and synthetic nudges are plumbing
    }
  }
  return b;
}

function finish(b: ConvBuilder, meta: { cwd?: string; createdAt?: number; updatedAt?: number; title?: string; nativeId: string }): ParsedConversation {
  const turns = b.finish();
  return { session: { source: 'opencode', id: '', title: meta.title ?? '', cwd: meta.cwd, createdAt: meta.createdAt, updatedAt: meta.updatedAt ?? Date.now(), model: b.model }, nativeId: meta.nativeId, cwd: meta.cwd, model: b.model, protocol: 'openai-chat', turns };
}

function sessionMeta(row: any, messages?: number): SessionMeta {
  const cwd = str(row.directory);
  return {
    title: titleLine(str(row.title), 200) || (cwd ? path.basename(cwd) : 'opencode conversation'),
    cwd,
    createdAt: toMs(row.time_created),
    updatedAt: toMs(row.updated ?? row.time_updated) ?? 0,
    messages,
    archived: row.time_archived ? true : undefined,
    nativeId: String(row.id),
  };
}

/** These synchronous queries run only on the import worker. */
export function listOpencode(db: InstanceType<Sqlite['DatabaseSync']>, file: string): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  const t = tables(db);
  if (t.has('session_v2') && t.has('session_message')) {
    const rows = db
      .prepare(
        `SELECT s.id, s.title, s.directory, s.time_created, s.time_archived, s.parent_id,
           MAX(s.time_updated, COALESCE(MAX(m.time_updated), s.time_updated)) AS updated,
           SUM(CASE WHEN m.type IN ('user', 'assistant') THEN 1 ELSE 0 END) AS n
         FROM session_v2 s LEFT JOIN session_message m ON m.session_id = s.id GROUP BY s.id`,
      )
      .iterate() as Iterable<any>;
    for (const r of rows) {
      seen.add(String(r.id));
      out.push({ ref: `db:v2:${r.id}`, path: file, stamp: String(r.updated), meta: r.parent_id ? null : sessionMeta(r, num(r.n)), extra: { v: 2, id: String(r.id) } });
    }
  }
  if (t.has('session') && t.has('message')) {
    const rows = db.prepare('SELECT s.id, s.title, s.directory, s.time_created, s.time_updated, s.time_archived, s.parent_id, COUNT(m.session_id) AS n FROM session s LEFT JOIN message m ON m.session_id = s.id GROUP BY s.id').iterate() as Iterable<any>;
    for (const r of rows) {
      if (seen.has(String(r.id))) continue;
      seen.add(String(r.id));
      out.push({ ref: `db:v1:${r.id}`, path: file, stamp: String(r.time_updated), meta: r.parent_id ? null : sessionMeta(r, num(r.n)), extra: { v: 1, id: String(r.id) } });
    }
  }
  return out;
}

export function loadOpencode(db: InstanceType<Sqlite['DatabaseSync']>, v: 1 | 2, id: string): ParsedConversation {
  const row = (v === 2 ? db.prepare('SELECT id, title, directory, time_created, time_updated FROM session_v2 WHERE id = ?') : db.prepare('SELECT id, title, directory, time_created, time_updated FROM session WHERE id = ?')).get(id) as any;
  if (!row) throw new Error('The conversation is no longer in the opencode database.');
  const cwd = str(row.directory);
  let b: ConvBuilder;
  if (v === 2) {
    const rows = db.prepare('SELECT type, time_created, data FROM session_message WHERE session_id = ? ORDER BY seq ASC, rowid ASC').iterate(id);
    b = v2Conversation(rows as Iterable<{ type: string; time_created: number; data: string }>, cwd);
  } else {
    const msgs = (db.prepare('SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC').all(id) as any[]).map((r) => ({ id: String(r.id), data: parseJson(String(r.data)) }));
    const parts = new Map<string, any[]>();
    for (const r of db.prepare('SELECT message_id, data FROM part WHERE session_id = ? ORDER BY id ASC').iterate(id)) {
      const list = parts.get(String(r.message_id)) ?? [];
      const p = parseJson(String(r.data));
      if (p) list.push(p);
      parts.set(String(r.message_id), list);
    }
    b = v1Conversation(msgs, parts, cwd);
  }
  return finish(b, { cwd, createdAt: toMs(row.time_created), updatedAt: toMs(row.time_updated), title: str(row.title), nativeId: id });
}

let listing: { file: string; stamp: string; candidates: Candidate[] } | undefined;

export const opencodeImporter: Importer = {
  id: 'opencode',
  label: 'opencode',
  icon: 'opencode',
  protocol: 'openai-chat',
  version: 1,
  locate: (env) => (fs.existsSync(opencodeDb(env)) ? opencodeDb(env) : opencodeBase(env)),
  async discover(env) {
    const out: Candidate[] = [];
    const file = opencodeDb(env);
    if (fs.existsSync(file)) {
      const stamp = databaseStamp(file);
      if (!listing || listing.file !== file || listing.stamp !== stamp) {
        const candidates = await readDatabase({ kind: 'opencode-list', file });
        // A rename or a changed part need not advance the session's own time_updated.
        for (const cand of candidates) cand.stamp = stamp;
        listing = { file, stamp, candidates };
      }
      for (const cand of listing.candidates) out.push(cand);
    }
    const seen = new Set(out.map((c) => String(c.extra?.id)));
    const storage = path.join(opencodeBase(env), 'storage', 'session');
    for (const f of await walkFiles(storage, (n) => n.endsWith('.json'), { maxDepth: 2 })) {
      const id = path.basename(f.path, '.json');
      if (seen.has(id)) continue;
      out.push({ ref: f.path, path: f.path, stamp: `${f.size}:${Math.floor(f.mtimeMs)}`, size: f.size, mtimeMs: f.mtimeMs, extra: { v: 0, id } });
    }
    return out;
  },
  async meta(_env, cand) {
    const s = parseJson<any>(await fsp.readFile(cand.path, 'utf8'));
    if (!s?.id || s.parentID) return null;
    return { ...sessionMeta({ id: s.id, title: s.title, directory: s.directory, time_created: s.time?.created, time_updated: s.time?.updated }), updatedAt: toMs(s.time?.updated) ?? cand.mtimeMs ?? 0 };
  },
  async load(env, cand) {
    const id = String(cand.extra?.id ?? '');
    const v = Number(cand.extra?.v ?? 0);
    if (v === 2 || v === 1) return readDatabase({ kind: 'opencode-load', file: opencodeDb(env), version: v, id });
    const s = parseJson<any>(await fsp.readFile(cand.path, 'utf8')) ?? {};
    const storage = path.dirname(path.dirname(path.dirname(cand.path)));
    const msgFiles = await walkFiles(path.join(storage, 'message', id), (n) => n.endsWith('.json'), { maxDepth: 0 });
    const msgs = (await Promise.all(msgFiles.map(async (f) => ({ id: path.basename(f.path, '.json'), data: parseJson(await fsp.readFile(f.path, 'utf8')) })))).sort((a, b) => (toMs(a.data?.time?.created) ?? 0) - (toMs(b.data?.time?.created) ?? 0) || a.id.localeCompare(b.id));
    const parts = new Map<string, any[]>();
    for (const m of msgs) {
      const files = (await walkFiles(path.join(storage, 'part', m.id), (n) => n.endsWith('.json'), { maxDepth: 0 })).sort((a, b) => a.path.localeCompare(b.path));
      parts.set(m.id, (await Promise.all(files.map(async (f) => parseJson(await fsp.readFile(f.path, 'utf8'))))).filter(Boolean));
    }
    const cwd = str(s.directory);
    return { ...finish(v1Conversation(msgs, parts, cwd), { cwd, createdAt: toMs(s.time?.created), updatedAt: toMs(s.time?.updated), title: str(s.title), nativeId: id }), path: cand.path };
  },
};
