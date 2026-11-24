import type { Item, Session, Thread, Workspace } from '../shared/types.ts';

// A conversation as Markdown: for exporting it (Codex's /export), copying it, and for another
// conversation to read when the user references it (Codex's "referenced chats" + read_thread).

/** `@[title](thread:th_…)` — how a message references another conversation. */
export const THREAD_REF = /@\[([^\]\n]*)\]\(thread:([\w-]+)\)/g;

export function threadRefs(text: string): { title: string; id: string }[] {
  const out: { title: string; id: string }[] = [];
  for (const m of text.matchAll(THREAD_REF)) if (!out.some((r) => r.id === m[2])) out.push({ title: m[1], id: m[2] });
  return out;
}

/** The message with its references written as plain names ("chat “Fix the tests”"). */
export function withoutRefTokens(text: string): string {
  return text.replace(THREAD_REF, (_m, title: string) => `chat “${title || 'untitled'}”`);
}

type Lang = 'en' | 'zh-CN' | 'fr';
const WORDS: Record<Lang, Record<string, string>> = {
  en: { user: 'User', assistant: 'Assistant', workspace: 'Workspace', model: 'Model', created: 'Created', exported: 'Exported', compacted: 'The conversation was compacted here.', attachments: 'Attachments', changed: 'Changed', failed: 'failed', interrupted: 'Interrupted', plan: 'Plan', truncated: 'Earlier messages are left out', untitled: 'Untitled conversation' },
  'zh-CN': { user: '用户', assistant: '助手', workspace: '工作区', model: '模型', created: '创建于', exported: '导出于', compacted: '对话在这里压缩过。', attachments: '附件', changed: '改动', failed: '失败', interrupted: '已中断', plan: '计划', truncated: '更早的消息已省略', untitled: '未命名对话' },
  fr: { user: 'Utilisateur', assistant: 'Assistant', workspace: 'Espace de travail', model: 'Modèle', created: 'Créée le', exported: 'Exportée le', compacted: 'La conversation a été compactée ici.', attachments: 'Pièces jointes', changed: 'Modifié', failed: 'échec', interrupted: 'Interrompu', plan: 'Plan', truncated: 'Les messages plus anciens sont omis', untitled: 'Conversation sans titre' },
};

export function langOf(raw: string | null | undefined): Lang {
  return raw === 'zh-CN' || raw === 'fr' ? raw : 'en';
}

const pad = (n: number) => String(n).padStart(2, '0');
/** "2026-11-24 00:33" in this computer's time zone (the one the user reads). */
export function localTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
const date = localTime;

/** A tool call in one line: what it did, and whether it failed. */
function toolLine(it: Extract<Item, { type: 'tool' }>, w: Record<string, string>): string {
  const what = it.title ? `\`${it.title.replace(/`/g, 'ˋ').slice(0, 200)}\`` : '';
  const diff = it.diffs?.length ? ` — ${w.changed}: ${it.diffs.map((d) => `${d.path} (+${d.added} −${d.removed})`).join(', ')}` : '';
  const bad = it.status === 'failed' ? ` — ${w.failed}` : '';
  return `- ${it.name}${what ? ` ${what}` : ''}${diff}${bad}`;
}

export interface MarkdownOptions {
  lang?: Lang;
  /** Tool calls as one-line entries (export); without them only what was said (reference). */
  tools?: boolean;
  /** Keep the end of a long conversation within this many characters. */
  maxChars?: number;
}

/** The conversation as Markdown. */
export function threadMarkdown(thread: Thread, items: Item[], ctx: { session?: Session; workspace?: Workspace }, opts: MarkdownOptions = {}): string {
  const w = WORDS[opts.lang ?? 'en'];
  const title = thread.title || ctx.session?.title || w.untitled;
  const head = [`# ${title}`, ''];
  const meta: string[] = [];
  if (ctx.workspace) meta.push(`- ${w.workspace}: ${ctx.workspace.name} (\`${ctx.workspace.path}\`)`);
  if (thread.model) meta.push(`- ${w.model}: ${thread.model.modelId}`);
  meta.push(`- ${w.created}: ${date(thread.createdAt)}`);
  if (opts.tools) meta.push(`- ${w.exported}: ${date(Date.now())}`);
  head.push(...meta, '');

  // One "User" block per message; the turn's answer under one "Assistant" heading, its text and
  // (when exporting) its tool calls in the order they happened.
  const blocks: string[] = [];
  let answering = false;
  let tools: string[] = [];
  const flushTools = () => {
    if (tools.length) blocks.push(tools.join('\n'));
    tools = [];
  };
  const answer = (block?: string) => {
    if (!answering) {
      flushTools();
      blocks.push(`## ${w.assistant}`);
      answering = true;
    }
    if (block !== undefined) {
      flushTools();
      blocks.push(block);
    }
  };
  for (const it of items) {
    if (it.type === 'user') {
      flushTools();
      answering = false;
      const files = it.attachments?.length ? `\n\n_${w.attachments}: ${it.attachments.map((a) => a.name).join(', ')}_` : '';
      blocks.push(`## ${w.user}\n\n${it.text.trim()}${files}`);
    } else if (it.type === 'assistant') {
      // References keep the answers, not the running commentary.
      if (!it.text.trim() || (!opts.tools && it.phase === 'commentary')) continue;
      answer(it.text.trim());
    } else if (it.type === 'tool' && opts.tools) {
      answer();
      tools.push(toolLine(it, w));
    } else if (it.type === 'todo' && opts.tools) {
      answer(`**${w.plan}**\n\n${it.todos.map((t) => `- [${t.status === 'completed' ? 'x' : ' '}] ${t.text}`).join('\n')}`);
    } else if (it.type === 'compaction') {
      flushTools();
      blocks.push(`_${w.compacted}_`);
    } else if (it.type === 'turn_end' && it.status === 'interrupted') {
      flushTools();
      blocks.push(`_${w.interrupted}_`);
    }
  }
  flushTools();

  let body = blocks.join('\n\n');
  if (opts.maxChars && body.length > opts.maxChars) {
    // The latest exchanges matter most: keep the end, from the start of a message.
    let cut = body.slice(body.length - opts.maxChars);
    const at = cut.search(new RegExp(`^## (${w.user}|${w.assistant})`, 'm'));
    if (at > 0) cut = cut.slice(at);
    body = `_(${w.truncated})_\n\n${cut}`;
  }
  return `${head.join('\n')}\n${body}\n`;
}

/** A file name for the export: the title, without characters file systems refuse. */
export function exportFileName(title: string): string {
  const base = title.replace(/[\\/:*?"<>|\x00-\x1f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'conversation';
  return `${base}.md`;
}
