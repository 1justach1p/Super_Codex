import type { ID, Item, Thread, Workspace } from '../../shared/types.ts';
import { api, http } from './api.ts';
import { getLocale, t } from './i18n/index.ts';
import { actions, allModels, draftIdOf, projectOf, run, toast, useStore } from './store.ts';
import { findModel } from './modelPicker.ts';
import { copyText, modelLabel } from './util.ts';
import { handOff } from './components/Worktree.tsx';

// Slash commands that act on the app rather than going to the model — Codex's set, as far as
// they make sense outside a terminal: /rename, /fork, /side, /copy, /export, /status… The ones
// that are prompts (/init, /review, /recap) and /side's first message go to the server.

export interface CommandHost {
  thread: Thread;
  workspace: Workspace;
  items: Item[];
  chatOnly: boolean;
  setText(text: string): void;
  openMenu(menu: 'model' | 'perm', query?: string): void;
  showStatus(): void;
  /** Put "@" in the field with the file / conversation list open. */
  startMention(): void;
  /** The model offers fast mode. */
  fastAvailable: boolean;
}

/** The URL of a conversation as Markdown (download, or the text to copy). */
export function exportUrl(threadId: ID, download: boolean): string {
  return `/api/threads/${threadId}/export?lang=${encodeURIComponent(getLocale())}${download ? '&download=1' : ''}`;
}

export function downloadMarkdown(threadId: ID): void {
  const a = document.createElement('a');
  a.href = exportUrl(threadId, true);
  a.download = '';
  document.body.appendChild(a);
  a.click();
  a.remove();
}

export async function copyMarkdown(threadId: ID): Promise<void> {
  const md = await run(() => http.get<string>(exportUrl(threadId, false), { responseType: 'text' }));
  if (md === undefined) return;
  if (await copyText(md)) toast(t('cmd.copiedMarkdown'), 'success', 1800);
  else toast(t('common.copyFailed'), 'error');
}

/** The agent's last answer in the conversation (its final words, not the commentary on the way). */
function lastAnswer(items: Item[]): string | undefined {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.type === 'assistant' && it.text.trim() && it.phase !== 'commentary') return it.text.trim();
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.type === 'assistant' && it.text.trim()) return it.text.trim();
  }
  return undefined;
}

async function forkAndOpen(thread: Thread): Promise<Thread | undefined> {
  const th = await run(() => api.fork(thread.id));
  if (!th) return undefined;
  useStore.setState((s) => ({ threads: { ...s.threads, [th.id]: th } }));
  await actions.openSession(th.sessionId, th.id);
  return th;
}

/** Run `body` when it is one of these commands; false when it should be sent as a message. */
export function runLocalCommand(body: string, host: CommandHost): boolean {
  const m = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(body.trim());
  if (!m) return false;
  const name = m[1].toLowerCase();
  const arg = (m[2] ?? '').trim();
  const { thread } = host;
  // The field is cleared, and its saved draft at once: the command may move to another tab before
  // the field's own (delayed) save, which would leave the command waiting in this one.
  const done = () => {
    host.setText('');
    actions.setDraft(thread.id, '');
  };
  switch (name) {
    case 'new':
    case 'clear':
      done();
      void actions.newThread();
      return true;
    case 'plan':
      done();
      void actions.patchThread(thread.id, { planMode: !thread.planMode });
      return true;
    case 'fast':
      done();
      if (!host.fastAvailable && !thread.fast) {
        toast(t('composer.fastUnavailable'), 'info', 2200);
        return true;
      }
      void actions.patchThread(thread.id, { fast: !thread.fast });
      toast(t(thread.fast ? 'cmd.fastOff' : 'cmd.fastOn'), 'info', 1600);
      return true;
    case 'diff':
      done();
      actions.togglePanel(true, 'changes');
      return true;
    case 'model': {
      done();
      const match = arg && findModel(allModels(useStore.getState().providers), arg);
      if (!match) host.openMenu('model', arg);
      else void actions.patchThread(thread.id, { model: match.ref }).then(() => {
        const state = useStore.getState();
        const selected = (state.threads[thread.id] ?? state.startDraft)?.model;
        if (selected?.providerId === match.provider.id && selected.modelId === match.model.id) toast(`${match.provider.name} · ${modelLabel(match.model)}`, 'success', 1800);
      });
      return true;
    }
    case 'autocompact': {
      const settings = useStore.getState().settings;
      if (!settings || (arg && !/^(on|off)$/i.test(arg))) {
        toast('/autocompact [on|off]', 'info');
        return true;
      }
      done();
      const autoCompact = arg ? arg.toLowerCase() === 'on' : !settings.autoCompact;
      void actions.updateSettings({ autoCompact }).then(() => {
        if (useStore.getState().settings?.autoCompact === autoCompact) {
          toast(`${t('settings.autoCompact')} · ${t(autoCompact ? 'common.enabled' : 'common.disabled')}`, 'info', 2200);
        }
      });
      return true;
    }
    case 'permissions':
    case 'approvals':
      if (host.chatOnly) return false;
      done();
      host.openMenu('perm');
      return true;
    case 'status':
      done();
      host.showStatus();
      return true;
    case 'rename': {
      done();
      // The conversation is renamed: its tab, and the session too when this is its only tab
      // (that is the name the sidebar and the window show).
      const rename = async (title: string) => {
        await actions.patchThread(thread.id, { title });
        const se = useStore.getState().sessions[thread.sessionId];
        if (se && se.threadIds.length === 1) await run(() => api.updateSession(se.id, { title }));
      };
      if (arg) void rename(arg);
      else actions.prompt({ title: t('tab.rename'), value: thread.title, onSubmit: rename });
      return true;
    }
    case 'fork':
      done();
      void forkAndOpen(thread);
      return true;
    case 'side':
    case 'btw':
      // A side conversation: a fork that starts with a boundary, for a question that must not
      // steer the main work (Codex's /side).
      done();
      void forkAndOpen(thread).then((th) => {
        if (!th) return;
        if (arg) void actions.send(th.id, `/side ${arg}`);
        else actions.setDraft(th.id, '/side ');
      });
      return true;
    case 'delete':
      done();
      actions.confirm({ title: t('cmd.deleteTitle'), message: t('cmd.deleteMessage', { title: thread.title || t('tab.untitled') }), confirmLabel: t('common.delete'), danger: true, onConfirm: () => void run(() => api.deleteThread(thread.id)) });
      return true;
    case 'resume':
    case 'history':
      done();
      actions.setView('history');
      return true;
    case 'mention':
      host.startMention();
      return true;
    case 'copy': {
      done();
      const text = lastAnswer(host.items);
      if (!text) toast(t('cmd.nothingToCopy'), 'info', 1800);
      else void copyText(text).then((ok) => ok && toast(t('cmd.copiedAnswer'), 'success', 1600));
      return true;
    }
    case 'export':
      done();
      if (/^(copy|复制|copier)$/i.test(arg)) void copyMarkdown(thread.id);
      else downloadMarkdown(thread.id);
      return true;
    case 'pwd':
      done();
      void copyText(host.workspace.path);
      toast(t('cmd.pwd', { path: host.workspace.path }), 'info', 3200);
      return true;
    case 'usage':
      done();
      actions.modal({ type: 'settings', tab: 'usage' });
      return true;
    case 'mcp':
      done();
      actions.modal({ type: 'settings', tab: 'mcp' });
      return true;
    case 'settings':
    case 'config':
      done();
      actions.modal({ type: 'settings', tab: 'general' });
      return true;
    case 'import':
      done();
      actions.modal({ type: 'import' });
      return true;
    case 'worktree': {
      // Codex's /worktree: continue this conversation in a new worktree (Hand off), or with a
      // task, start a new conversation in a new worktree with it.
      done();
      if (host.chatOnly) {
        toast(t('wt.notInChat'), 'info', 2000);
        return true;
      }
      if (arg) {
        actions.showStart(host.workspace.id, 'coding', thread, { base: '' });
        // Not sent (it failed, or unsaved edits are being asked about first): the task waits in
        // the start page's message box instead of being lost.
        const project = projectOf(useStore.getState().workspaces, host.workspace.id);
        void actions.sendFromStart(arg).then((ok) => {
          if (!ok && project) actions.setDraft(draftIdOf(project.id), arg);
        });
        return true;
      }
      const se = useStore.getState().sessions[thread.sessionId];
      if (host.workspace.worktree) toast(t('wt.already'), 'info', 2000);
      else if (se) handOff(se, 'worktree');
      return true;
    }
    default:
      return false;
  }
}
