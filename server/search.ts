import type { SearchHit } from '../shared/types.ts';
import type { Store } from './store.ts';

function snippet(text: string, idx: number, len: number): string {
  const start = Math.max(0, idx - 50);
  const end = Math.min(text.length, idx + len + 90);
  return `${start > 0 ? '…' : ''}${text.slice(start, end).replace(/\s+/g, ' ')}${end < text.length ? '…' : ''}`;
}

/** Case-insensitive search over session titles and the text of user / assistant messages. */
export async function searchTranscripts(store: Store, query: string, limit = 60): Promise<SearchHit[]> {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hits: SearchHit[] = [];
  const sessions = [...store.sessions.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  for (const se of sessions) {
    if (hits.length >= limit) break;
    if (se.title.toLowerCase().includes(q)) {
      hits.push({ sessionId: se.id, threadId: se.activeThreadId ?? se.threadIds[0], workspaceId: se.workspaceId, sessionTitle: se.title, threadTitle: '', snippet: se.title, ts: se.updatedAt, role: 'title' });
    }
    for (const tid of se.threadIds) {
      const th = store.threads.get(tid);
      if (!th) continue;
      let perThread = 0;
      const items = await store.peekItems(tid);
      for (let i = items.length - 1; i >= 0 && perThread < 4 && hits.length < limit; i--) {
        const it = items[i];
        if (it.type !== 'user' && it.type !== 'assistant') continue;
        const idx = it.text.toLowerCase().indexOf(q);
        if (idx < 0) continue;
        perThread++;
        hits.push({ sessionId: se.id, threadId: tid, workspaceId: se.workspaceId, sessionTitle: se.title, threadTitle: th.title, itemId: it.id, snippet: snippet(it.text, idx, q.length), ts: it.ts, role: it.type });
      }
    }
  }
  return hits;
}
