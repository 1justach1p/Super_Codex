// Private playground for the "Import conversations" dialog (web/dev-importer.html).
// Answers /api/* from an in-page fake backend unless "real backend" is on.
// URL: ?lang=zh-CN|fr|en&theme=dark|light&latency=fast|normal|slow&source=<id>&closed=1
import '../styles/base.css';
import '../styles/shell.css';
import '../styles/chat.css';
import '../i18n/core.ts';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { ExternalSession, ExternalSessionPage, ExternalTranscript, ImportSessionsRequest, ImportSessionsResult, ImportSource } from '../../../shared/import-types.ts';
import type { FileDiff, Item, Session, Thread, Workspace } from '../../../shared/types.ts';
import { ImportSessionsModal } from '../components/importer/ImportSessions.tsx';
import { LOCALES } from '../i18n/index.ts';
import type { Locale } from '../i18n/index.ts';
import { actions, useStore } from '../store.ts';
import { ConfirmModal, PromptModal, Toasts } from '../ui.tsx';

// ───────────────────────────── knobs ─────────────────────────────

const params = new URLSearchParams(location.search);
const cfg = {
  real: params.get('real') === '1',
  latency: (params.get('latency') as 'fast' | 'normal' | 'slow' | null) ?? 'normal',
  listError: false,
  previewError: false,
  importFailures: true,
  offline: false,
  noRoute: false,
};
type Cfg = typeof cfg;

// ───────────────────────────── fake data ─────────────────────────────

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
const pick = <T,>(r: () => number, a: T[]) => a[Math.floor(r() * a.length)];

const HOME = 'C:\\Users\\Computer';
const FOLDERS = [
  'I:\\Super_Codex',
  `${HOME}\\Documents\\Projets\\application-de-gestion-des-réservations-pour-le-cabinet-médical`,
  `${HOME}\\source\\repos\\very-long-enterprise-monorepo-name\\packages\\billing-service\\src\\handlers`,
  'D:\\工作\\数据分析平台\\前端',
  'D:\\work\\blog',
  `${HOME}\\Desktop\\scratch`,
  '\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\projects\\kernel-patches',
  '/home/dev/projects/rust-tui',
  'E:\\clients\\Société Générale d’Ingénierie\\portail-fournisseurs',
  `${HOME}\\OneDrive\\文档\\毕业论文\\代码`,
  'D:\\games\\godot\\platformer',
  `${HOME}\\dotfiles`,
];
const TITLES = [
  'Fix the flaky login test on CI',
  'Refactor the billing service to use the new pricing tables and remove the legacy discount code paths that nobody calls anymore',
  'Add dark mode to the settings page',
  '修复移动端侧边栏在横屏时闪烁的问题',
  '把数据导出改成流式写入，避免大文件时内存溢出，并补上对应的单元测试和文档说明',
  '为什么 Vite 构建后的 chunk 这么大？',
  'Corriger l’affichage des dates dans le calendrier des rendez-vous',
  'Ajouter l’export PDF des factures avec la TVA détaillée par ligne et le récapitulatif mensuel pour le cabinet',
  'Pourquoi le serveur renvoie-t-il une erreur 502 ?',
  'Write a migration for the orders table',
  'Explain this regex',
  'Port the CLI to Windows (paths, quoting, CRLF)',
  'Investigate memory leak in the websocket gateway',
  '升级 React 19 并处理所有弃用警告',
  'Mettre à jour les dépendances et corriger les avertissements',
  'Set up GitHub Actions for release builds',
  'Benchmark the JSON parser against simdjson',
  '整理一下这个仓库的 README，写得更清楚一些',
  'Réécrire le module d’authentification en TypeScript strict',
  '',
];
const PREVIEWS = [
  'The login test fails about one run in five on CI but never locally. Can you look at tests/auth/login.spec.ts and figure out why?',
  '帮我看一下 src/export/csv.ts，导出 50 万行的时候 Node 进程直接 OOM 了。',
  'Le calendrier affiche les rendez-vous du lendemain quand le fuseau est Europe/Paris. Regarde src/calendar/format.ts.',
  'Here is the stack trace from production:\n  at Gateway.onMessage (gateway.ts:211)\n  at WebSocket.emit (events.js:400)',
];
const MODELS: Record<string, string[]> = {
  codex: ['gpt-5.1-codex', 'gpt-5.1', 'gpt-5-codex-mini', 'o4-mini'],
  'claude-code': ['claude-opus-4-5', 'claude-sonnet-4-5', 'claude-haiku-4-5'],
  'gemini-cli': ['gemini-3-pro-preview', 'gemini-2.5-flash'],
  'kimi-code': ['kimi-k2-thinking', 'kimi-k2-turbo-preview'],
  opencode: ['qwen3-coder-plus'],
  'qwen-code': ['qwen3-coder-plus'],
  dsh: ['deepseek-v3.2-exp', 'deepseek-reasoner'],
  'copilot-cli': ['gpt-5.1'],
  pi: ['claude-sonnet-4-5'],
};

const SOURCES: ImportSource[] = [
  { id: 'codex', label: 'Codex', icon: 'openai', location: `${HOME}\\.codex\\sessions`, available: true, count: 3000 },
  { id: 'claude-code', label: 'Claude Code', icon: 'anthropic', location: `${HOME}\\.claude\\projects`, available: true, count: 420 },
  { id: 'gemini-cli', label: 'Gemini CLI', icon: 'gemini', location: `${HOME}\\.gemini\\tmp`, available: true },
  { id: 'kimi-code', label: 'Kimi Code', icon: 'kimi', location: `${HOME}\\.kimi\\sessions`, available: true, count: 12 },
  { id: 'opencode', label: 'opencode', location: `${HOME}\\.local\\share\\opencode\\storage`, available: true, count: 0 },
  { id: 'qwen-code', label: 'Qwen Code', icon: 'qwen', location: `${HOME}\\.qwen\\tmp`, available: true, error: 'EBUSY: resource busy or locked, open \'C:\\Users\\Computer\\.qwen\\tmp\\logs.db\'' },
  { id: 'dsh', label: 'DeepSeek (dsh)', icon: 'deepseek', location: `${HOME}\\AppData\\Roaming\\dsh\\history.sqlite`, available: true, count: 33 },
  { id: 'copilot-cli', label: 'Copilot CLI', location: `${HOME}\\.copilot\\history-session-state`, available: false },
  { id: 'pi', label: 'pi', location: `${HOME}\\.pi\\agent\\sessions`, available: false },
];
const SIZES: Record<string, number> = { codex: 3000, 'claude-code': 420, 'gemini-cli': 57, 'kimi-code': 12, opencode: 0, dsh: 33 };

const WORKSPACES: Workspace[] = [
  { id: 'ws_sc', name: 'Super_Codex', path: 'I:\\Super_Codex', color: '#5aa8f5', createdAt: 1, order: 0 },
  { id: 'ws_blog', name: 'blog', path: 'D:\\work\\blog', color: '#3fb950', createdAt: 2, order: 1 },
  { id: 'ws_data', name: '前端', path: 'D:\\工作\\数据分析平台\\前端', color: '#e3a23c', createdAt: 3, order: 2 },
  { id: 'ws_cab', name: 'application-de-gestion-des-réservations-pour-le-cabinet-médical', path: FOLDERS[1], color: '#a882f7', createdAt: 4, order: 3 },
];

let db: Record<string, ExternalSession[]> = {};
const storeSessions: Record<string, Session> = {};
const storeThreads: Record<string, Thread> = {};

function mkStoreSession(id: string, title: string, workspaceId: string, origin?: Session['origin']): void {
  const th: Thread = {
    id: `th_${id}`,
    sessionId: id,
    workspaceId,
    title,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    status: 'idle',
    model: null,
    effort: null,
    permissionMode: 'auto',
    fast: false,
    planMode: false,
    stats: { added: 0, removed: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0, contextTokens: 0, contextWindow: 0, costUsd: 0, turns: 0 },
    queued: [],
  };
  storeThreads[th.id] = th;
  storeSessions[id] = { id, workspaceId, title, kind: 'coding', createdAt: Date.now(), updatedAt: Date.now(), threadIds: [th.id], activeThreadId: th.id, origin };
}

function buildDb(): void {
  db = {};
  const now = Date.now();
  for (const src of SOURCES) {
    const n = SIZES[src.id] ?? 0;
    const r = rng(hash(src.id));
    const out: ExternalSession[] = [];
    let ts = now - r() * 3_600_000;
    for (let i = 0; i < n; i++) {
      ts -= 60_000 * (5 + r() * (i < 40 ? 180 : 900));
      const title = pick(r, TITLES);
      const big = r() < 0.04;
      const id = src.id === 'claude-code' ? `C--Users-Computer-proj ${i % 7}/${(hash(`${src.id}${i}`) >>> 0).toString(16)}.jsonl` : `rollout-${new Date(ts).toISOString().slice(0, 19)}-${(hash(`${src.id}${i}`) >>> 0).toString(16)}`;
      const s: ExternalSession = {
        source: src.id,
        id,
        title,
        cwd: r() < 0.08 ? undefined : pick(r, FOLDERS),
        createdAt: ts - r() * 7_200_000,
        updatedAt: ts,
        messages: r() < 0.06 ? undefined : r() < 0.03 ? 0 : Math.floor(2 + r() * (big ? 1800 : 160)),
        model: r() < 0.1 ? undefined : pick(r, MODELS[src.id] ?? ['gpt-5.1']),
        preview: title ? pick(r, PREVIEWS) : pick(r, PREVIEWS),
        sizeBytes: big ? Math.floor(9e6 + r() * 1.8e8) : Math.floor(4e3 + r() * 9e5),
        archived: r() < 0.03,
      };
      if (r() < 0.08) {
        s.importedAs = `se_old_${src.id}_${i}`;
        mkStoreSession(s.importedAs, title || 'Imported earlier', 'ws_sc', { source: src.id, id, importedAt: now - 86_400_000 });
      }
      out.push(s);
    }
    db[src.id] = out;
  }
}
buildDb();

// ───────────────────────────── transcripts ─────────────────────────────

const DIFF = `@@ -12,7 +12,11 @@ export function loadConfig(file: string) {
   const raw = fs.readFileSync(file, 'utf8');
-  return JSON.parse(raw);
+  try {
+    return JSON.parse(raw) as Config;
+  } catch (e) {
+    throw new ConfigError(\`Invalid JSON in \${file}\`, { cause: e });
+  }
 }

 export function saveConfig(file: string, cfg: Config) {`;

const ANSWERS = [
  'The test is racing the session cookie. `login.spec.ts` clicks **Sign in** before the CSRF token request resolves, so one run in five posts an empty token.\n\nI changed the test to wait for the token:\n\n```ts\nawait page.waitForResponse((r) => r.url().endsWith(\'/csrf\'));\nawait page.getByRole(\'button\', { name: \'Sign in\' }).click();\n```\n\n- `src/auth/csrf.ts` now caches the token\n- the retry in `playwright.config.ts` is gone',
  '问题出在 `src/export/csv.ts` 一次性把所有行拼成字符串。改成流式写入后，内存峰值从 **3.1 GB** 降到 **80 MB**：\n\n1. 用 `Readable.from()` 逐批读取\n2. 每 1000 行 `write()` 一次\n3. 结束时 `await finished(stream)`\n\n测试 `export.test.ts` 已覆盖 50 万行的场景。',
  'Le décalage vient de `new Date(dateString)` qui interprète la date en UTC. J’ai remplacé l’analyse par `Temporal.PlainDate.from()` ; les rendez-vous s’affichent maintenant au bon jour.\n\n> Pensez à vérifier les exports iCal, ils utilisaient la même fonction.',
];

function transcriptFor(s: ExternalSession): ExternalTranscript {
  const r = rng(hash(s.id));
  const items: Item[] = [];
  let n = 0;
  const base = { threadId: 'preview' };
  const id = () => `p${n++}`;
  const turns = Math.max(1, Math.min(60, Math.round((s.messages ?? 12) / 4)));
  let ts = (s.createdAt ?? s.updatedAt - 3_600_000) + 0;
  for (let k = 0; k < turns; k++) {
    const turnId = `t${k}`;
    ts += 60_000 + r() * 600_000;
    const text = k === 0 && s.preview ? s.preview : pick(r, ['Continue.', 'Now run the tests.', '继续，把剩下的也改掉。', 'Peux-tu aussi mettre à jour la documentation ?', 'Looks good — can you also handle the Windows path case like C:\\Users\\Computer\\AppData\\Local\\Temp\\very\\deep\\folder\\structure\\file.txt?', 'Try again with the other approach.\n\nKeep the public API unchanged.']);
    items.push({ ...base, id: id(), turnId, ts, type: 'user', text, attachments: k === 0 && r() < 0.3 ? [{ id: 'a1', kind: 'file', name: 'stacktrace-production-2026-11-19.log', mediaType: 'text/plain', size: 18_000 }] : undefined });
    if (r() < 0.6) items.push({ ...base, id: id(), turnId, ts: ts + 1000, type: 'reasoning', text: r() < 0.8 ? '**Looking at the failing path**\n\nThe cookie is set after the redirect, so the first POST can miss it. I should check `csrf.ts` and the test setup.' : '', durationMs: 1000 + r() * 40_000 });
    const tools = Math.floor(r() * 5);
    for (let j = 0; j < tools; j++) {
      const kind = pick(r, ['shell', 'shell', 'read', 'edit', 'search', 'web_search', 'mcp', 'patch'] as const);
      const failed = r() < 0.12;
      const declined = !failed && r() < 0.05;
      const diffs: FileDiff[] | undefined = kind === 'edit' || kind === 'patch' ? [{ path: 'C:\\Users\\Computer\\source\\repos\\very-long-enterprise-monorepo-name\\packages\\config\\src\\load.ts', kind: 'update', diff: DIFF, added: 5, removed: 1 }] : undefined;
      items.push({
        ...base,
        id: id(),
        turnId,
        ts: ts + 2000 + j,
        type: 'tool',
        kind,
        name: kind === 'mcp' ? 'browser_navigate' : kind,
        source: kind === 'mcp' ? 'playwright' : undefined,
        title: kind === 'shell' ? pick(r, ['npm test -- tests/auth/login.spec.ts', 'git status --short', 'node --test "tests/**/*.test.ts"', 'rg -n "parseDate" src']) : kind === 'read' ? 'src/auth/csrf.ts' : kind === 'search' ? '"new Date(" in src/calendar' : kind === 'web_search' ? 'Temporal.PlainDate browser support 2026' : kind === 'mcp' ? 'https://localhost:5173/login' : 'packages/config/src/load.ts',
        status: failed ? 'failed' : declined ? 'declined' : 'completed',
        input: kind === 'shell' ? { command: 'npm test -- tests/auth/login.spec.ts --reporter=line' } : undefined,
        output: kind === 'shell' ? (failed ? 'FAIL tests/auth/login.spec.ts\n  ✕ signs in with a valid account (2312 ms)\n\nError: expect(received).toBe(expected)\n  Expected: 200\n  Received: 403' : '  ✓ 42 tests passed (3.1 s)') : kind === 'read' ? 'export async function token(): Promise<string> {\n  return (await fetch(\'/csrf\')).text();\n}' : undefined,
        exitCode: kind === 'shell' ? (failed ? 1 : 0) : undefined,
        diffs,
        durationMs: 300 + r() * 9000,
      });
    }
    if (k === 1 && r() < 0.7)
      items.push({ ...base, id: id(), turnId, ts: ts + 3000, type: 'todo', todos: [{ text: 'Reproduce the failure locally', status: 'completed' }, { text: 'Wait for the CSRF token before submitting', status: 'completed' }, { text: 'Remove the CI retry', status: 'in_progress' }, { text: 'Mettre à jour le changelog', status: 'pending' }] });
    if (k === 2 && r() < 0.5) items.push({ ...base, id: id(), turnId, ts: ts + 3500, type: 'notice', level: pick(r, ['info', 'warn', 'error'] as const), text: 'Rate limited by the provider; retried after 12 s.' });
    if (k === 3 && r() < 0.6) items.push({ ...base, id: id(), turnId, ts: ts + 3600, type: 'compaction', auto: true, summary: 'Earlier: fixed the CSRF race, removed the retry, started on the changelog.' });
    items.push({ ...base, id: id(), turnId, ts: ts + 4000, type: 'assistant', text: pick(r, ANSWERS) });
    const status = r() < 0.06 ? 'interrupted' : r() < 0.05 ? 'failed' : 'completed';
    items.push({ ...base, id: id(), turnId, ts: ts + 5000, type: 'turn_end', status, durationMs: 4000 + r() * 400_000, error: status === 'failed' ? 'stream disconnected before completion: error sending request for url (https://api.openai.com/v1/responses)' : undefined, model: s.model });
  }
  const MAX = 160;
  const truncated = items.length > MAX;
  return { session: s, items: truncated ? items.slice(-MAX) : items, truncated, totalItems: items.length };
}

// ───────────────────────────── fake HTTP ─────────────────────────────

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));
const delay = (mult = 1) => {
  const [a, b] = cfg.latency === 'fast' ? [60, 160] : cfg.latency === 'slow' ? [1500, 3000] : [250, 750];
  return sleep((a + Math.random() * (b - a)) * mult);
};
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
const notFound = () => json({ error: 'Not found' }, 404);

function workspaceFor(cwd: string | undefined, req: ImportSessionsRequest, source: string): string {
  if (req.target === 'workspace' && req.workspaceId) return req.workspaceId;
  const ws = useStore.getState().workspaces;
  const hit = cwd ? ws.find((w) => w.path.toLowerCase() === cwd.toLowerCase()) : undefined;
  if (hit) return hit.id;
  if (!cwd && req.workspaceId) return req.workspaceId;
  const path = cwd ?? `${HOME}\\Super Codex\\${source}`;
  const name = path.split(/[\\/]/).filter(Boolean).pop() ?? source;
  const id = `ws_${hash(path).toString(36)}`;
  // Like the server's `workspace` event.
  const w: Workspace = { id, name, path, color: '#ef5d8f', createdAt: Date.now(), order: ws.length };
  useStore.setState((s) => ({ workspaces: s.workspaces.some((x) => x.id === id) ? s.workspaces : [...s.workspaces, w] }));
  return id;
}

async function fakeApi(url: URL, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? 'GET').toUpperCase();
  const p = url.pathname;
  if (cfg.offline) {
    await delay(0.5);
    throw new TypeError('Failed to fetch');
  }
  if (cfg.noRoute && p.startsWith('/api/import')) {
    await delay(0.5);
    return notFound();
  }

  if (p === '/api/import/sources' && method === 'GET') {
    await delay();
    return json(SOURCES.map((s) => ({ ...s, count: s.id === 'gemini-cli' ? undefined : s.available && !s.error ? (db[s.id]?.length ?? 0) : undefined })));
  }

  if (p === '/api/import/sessions' && method === 'GET') {
    await delay();
    if (cfg.listError) return json({ error: 'Could not read C:\\Users\\Computer\\.codex\\sessions\\2026\\11\\19\\rollout-…jsonl: EPERM: operation not permitted' }, 500);
    const src = url.searchParams.get('source') ?? '';
    const q = (url.searchParams.get('q') ?? '').toLowerCase();
    const cwd = url.searchParams.get('cwd') ?? '';
    const offset = Number(url.searchParams.get('offset') ?? 0);
    const limit = Number(url.searchParams.get('limit') ?? 50);
    const all = db[src];
    if (!all) return json({ error: `Unknown source ${src}` }, 400);
    const byQ = all.filter((s) => !q || s.title.toLowerCase().includes(q) || (s.preview ?? '').toLowerCase().includes(q));
    const matches = byQ.filter((s) => !cwd || s.cwd === cwd);
    const folders = new Map<string, number>();
    for (const s of matches) if (s.cwd) folders.set(s.cwd, (folders.get(s.cwd) ?? 0) + 1);
    const page: ExternalSessionPage = { sessions: matches.slice(offset, offset + limit), total: matches.length, folders: [...folders].map(([c, count]) => ({ cwd: c, count })) };
    return json(page);
  }

  const m = /^\/api\/import\/sessions\/([^/]+)\/([^/]+)$/.exec(p);
  if (m && method === 'GET') {
    const src = decodeURIComponent(m[1]);
    const id = decodeURIComponent(m[2]);
    const s = db[src]?.find((x) => x.id === id);
    await delay(s?.sizeBytes && s.sizeBytes > 9e6 ? 2.5 : 1);
    if (!s) return json({ error: `No conversation ${id} in ${src}` }, 404);
    if (cfg.previewError || hash(id) % 23 === 0) return json({ error: `Unexpected end of JSON input at line 4127 of ${id}` }, 500);
    return json(transcriptFor(s));
  }

  if (p === '/api/import/sessions' && method === 'POST') {
    const req = JSON.parse(String(init?.body ?? '{}')) as ImportSessionsRequest;
    await delay(1.6);
    const out: ImportSessionsResult = { imported: [], skipped: [], failed: [] };
    for (const ref of req.sessions) {
      const s = db[ref.source]?.find((x) => x.id === ref.id);
      if (!s) {
        out.failed.push({ ...ref, error: 'Not found any more (was it deleted?)' });
        continue;
      }
      if (s.importedAs && !req.duplicate) {
        out.skipped.push({ ...ref, reason: 'already_imported', sessionId: s.importedAs });
        continue;
      }
      if (s.messages === 0) {
        out.skipped.push({ ...ref, reason: 'empty' });
        continue;
      }
      if (cfg.importFailures && hash(s.id) % 6 === 0) {
        out.failed.push({ ...ref, error: pick(rng(hash(s.id)), ['Unsupported log format (version 0.3)', 'EACCES: permission denied, open \'C:\\Users\\Computer\\.codex\\sessions\\2026\\11\\rollout.jsonl\'', 'Le fichier est tronqué à la ligne 812.']) });
        continue;
      }
      const sessionId = `se_${hash(`${s.id}${Date.now()}${Math.random()}`).toString(36)}`;
      const workspaceId = workspaceFor(s.cwd, req, s.source);
      const title = s.title || s.preview?.split('\n')[0] || 'Imported conversation';
      s.importedAs = sessionId;
      out.imported.push({ ...ref, sessionId, threadId: `th_${sessionId}`, workspaceId, title });
      // The session reaches the store through the event stream, a moment later.
      window.setTimeout(() => {
        mkStoreSession(sessionId, title, workspaceId, { source: s.source, id: s.id, importedAt: Date.now() });
        useStore.setState((st) => ({ sessions: { ...st.sessions, [sessionId]: storeSessions[sessionId] }, threads: { ...st.threads, [`th_${sessionId}`]: storeThreads[`th_${sessionId}`] } }));
      }, 300 + Math.random() * 500);
    }
    return json(out);
  }

  if (p === '/api/import/file' && method === 'POST') {
    const name = url.searchParams.get('name') ?? 'file';
    const size = init?.body instanceof Blob ? init.body.size : 0;
    await delay(2.5 + size / 2e7);
    if (/bad/i.test(name)) return json({ error: 'This file does not look like a Codex, Claude Code or Gemini CLI log.' }, 422);
    const sessionId = `se_file_${hash(name + Date.now()).toString(36)}`;
    const workspaceId = url.searchParams.get('workspaceId') ?? 'ws_sc';
    const title = name.replace(/\.(jsonl(\.zst)?|json)$/i, '');
    window.setTimeout(() => {
      mkStoreSession(sessionId, title, workspaceId, { source: 'file', id: name, importedAt: Date.now() });
      useStore.setState((st) => ({ sessions: { ...st.sessions, [sessionId]: storeSessions[sessionId] }, threads: { ...st.threads, [`th_${sessionId}`]: storeThreads[`th_${sessionId}`] } }));
    }, 400);
    const res: ImportSessionsResult = { imported: [{ source: 'file', id: name, sessionId, threadId: `th_${sessionId}`, workspaceId, title }], skipped: [], failed: [] };
    return json(res);
  }

  // What `actions.openSession` touches.
  if (p === '/api/events/subscribe') return json({});
  const th = /^\/api\/threads\/([^/]+)$/.exec(p);
  if (th) {
    const thread = useStore.getState().threads[decodeURIComponent(th[1])];
    return thread ? json({ thread, items: [] }) : json({ error: 'Thread not found' }, 404);
  }
  if (/^\/api\/ws\/[^/]+\/git\/status$/.test(p)) return json({ isRepo: false, files: [], added: 0, removed: 0 });
  return notFound();
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href, location.origin);
  if (cfg.real || url.origin !== location.origin || !url.pathname.startsWith('/api/')) return realFetch(input, init);
  return fakeApi(url, init);
};

// ───────────────────────────── page ─────────────────────────────

const lang = params.get('lang') as Locale | null;
if (lang && LOCALES.some((l) => l.id === lang)) actions.setLocale(lang);
document.documentElement.dataset.theme = params.get('theme') === 'light' ? 'light' : 'dark';
const mq = window.matchMedia('(max-width: 760px)');
mq.addEventListener('change', (e) => useStore.setState({ isMobile: e.matches }));
useStore.setState({ phase: 'ready', connected: true, workspaces: WORKSPACES, sessions: { ...storeSessions }, threads: { ...storeThreads }, isMobile: mq.matches });
if (params.get('closed') !== '1') actions.modal({ type: 'import-sessions', source: params.get('source') ?? undefined });

function Toggle({ k, label, set }: { k: keyof Cfg; label: string; set: () => void }) {
  return (
    <button
      className={cfg[k] ? 'on' : ''}
      onClick={() => {
        (cfg as Record<string, unknown>)[k] = !cfg[k];
        set();
      }}
    >
      {label}
    </button>
  );
}

function Dev() {
  const [, force] = useState(0);
  const set = () => force((x) => x + 1);
  const [min, setMin] = useState(mq.matches);
  const locale = useStore((s) => s.locale);
  const active = useStore((s) => (s.activeSessionId ? s.sessions[s.activeSessionId] : undefined));
  const wsCount = useStore((s) => s.workspaces.length);
  const theme = document.documentElement.dataset.theme;
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__imp = { cfg, useStore, actions, db: () => db };
  }, []);
  const open = (source?: string) => actions.modal({ type: 'import-sessions', source });
  return (
    <>
      <div className="dev-bg">
        <div>
          <b>Importer playground</b>
          <br />
          active session: {active ? `${active.title} (${active.id})` : '—'} · workspaces: {wsCount}
        </div>
      </div>
      <div className={min ? 'dev-panel min' : 'dev-panel'}>
        <div className="grp">
          <button onClick={() => setMin((m) => !m)}>{min ? 'dev ▸' : '◂'}</button>
          {!min ? (
            <>
              <button onClick={() => open()}>open</button>
              <button onClick={() => open('gemini-cli')}>open gemini</button>
              <button onClick={() => open('pi')}>open pi</button>
              <button onClick={() => actions.modal(null)}>close</button>
            </>
          ) : null}
        </div>
        {!min ? (
          <>
            <div className="grp">
              <span>language / theme</span>
              {LOCALES.map((l) => (
                <button key={l.id} className={l.id === locale ? 'on' : ''} onClick={() => actions.setLocale(l.id)}>
                  {l.id}
                </button>
              ))}
              {(['dark', 'light'] as const).map((th) => (
                <button
                  key={th}
                  className={theme === th ? 'on' : ''}
                  onClick={() => {
                    document.documentElement.dataset.theme = th;
                    set();
                  }}
                >
                  {th}
                </button>
              ))}
            </div>
            <div className="grp">
              <span>latency</span>
              {(['fast', 'normal', 'slow'] as const).map((l) => (
                <button
                  key={l}
                  className={cfg.latency === l ? 'on' : ''}
                  onClick={() => {
                    cfg.latency = l;
                    set();
                  }}
                >
                  {l}
                </button>
              ))}
            </div>
            <div className="grp">
              <span>faults</span>
              <Toggle k="listError" label="list 500" set={set} />
              <Toggle k="previewError" label="preview 500" set={set} />
              <Toggle k="importFailures" label="some imports fail" set={set} />
              <Toggle k="offline" label="offline" set={set} />
              <Toggle k="noRoute" label="no importer (404)" set={set} />
              <Toggle k="real" label="real backend" set={set} />
            </div>
            <div className="grp">
              <span>data</span>
              <button
                onClick={() => {
                  buildDb();
                  useStore.setState({ sessions: { ...storeSessions }, threads: { ...storeThreads }, workspaces: WORKSPACES });
                }}
              >
                reset fake data
              </button>
            </div>
            <div className="active">active: {active?.title ?? '—'}</div>
          </>
        ) : null}
      </div>
      <ImportSessionsModal />
      <ConfirmModal />
      <PromptModal />
      <Toasts />
    </>
  );
}

createRoot(document.getElementById('root')!).render(<Dev />);
