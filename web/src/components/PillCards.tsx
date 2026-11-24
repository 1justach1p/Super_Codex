import '../i18n/pills.ts';
import '../styles/panel.css';
import { ChevronRight, Square } from 'lucide-react';
import { useMemo, useRef, useState } from 'react';
import type { GitStatus, ID, Item, ToolItem, Workspace } from '../../../shared/types.ts';
import { useT } from '../i18n/index.ts';
import { toolErrorText } from '../servertext.ts';
import { ApiError, api } from '../api.ts';
import { actions, reportError, toast } from '../store.ts';
import { Button, IconButton, Popover, useNow } from '../ui.tsx';
import { compact, cx, duration } from '../util.ts';
import { Counts } from './panel/ChangesTab.tsx';
import { FileGlyph, StatusLetter, splitName, statusOf, statusOfLetter } from './panel/common.tsx';
import { toolLabel } from './Transcript.tsx';

// The pills above the message box open, as in Codex: the calls that failed, run or wait list
// themselves (each one jumps to its row in the conversation), and the change counts list the
// files behind them (each one opens its diff).

type Tone = 'failed' | 'waiting' | 'running';

/** The last line a command printed (colour codes left out), for a one-line preview. */
function lastLine(s: string | undefined): string | undefined {
  if (!s) return undefined;
  // eslint-disable-next-line no-control-regex
  const lines = s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (l) return l.slice(0, 400);
  }
  return undefined;
}

/** The calls of the last turn that failed, and those waiting or running now: what the counts pill counts. */
export function activityOf(items: Item[]): { tone: Tone; item: ToolItem }[] {
  const lastTurn = items.length ? items[items.length - 1].turnId : undefined;
  const out: { tone: Tone; item: ToolItem }[] = [];
  for (const it of items) {
    if (it.type !== 'tool') continue;
    if (it.status === 'running') out.push({ tone: 'running', item: it });
    else if (it.status === 'pending' && it.approval?.state === 'pending') out.push({ tone: 'waiting', item: it });
    else if (it.status === 'failed' && it.turnId === lastTurn) out.push({ tone: 'failed', item: it });
  }
  const order: Record<Tone, number> = { failed: 0, waiting: 1, running: 2 };
  return out.sort((a, b) => order[a.tone] - order[b.tone] || a.item.ts - b.item.ts);
}

function show(id: ID, close: () => void) {
  close();
  actions.revealItem(id);
}

// ───────────────────────────── failed / waiting / running ─────────────────────────────

export function ActivityPill({ list }: { list: { tone: Tone; item: ToolItem }[] }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  /** Calls whose stop was asked for: their button waits for the row to change. */
  const [stopping, setStopping] = useState<ReadonlySet<ID>>(new Set());
  const stopCall = (item: ToolItem) => {
    setStopping((s) => new Set(s).add(item.id));
    const done = () =>
      setStopping((s) => {
        const next = new Set(s);
        next.delete(item.id);
        return next;
      });
    api.stopItem(item.threadId, item.id).then(
      (r) => {
        // Over already: what this page shows of the conversation is out of date.
        if (!r.stopped) void actions.loadThread(item.threadId, true);
        done();
      },
      (e) => {
        if (e instanceof ApiError && e.code === 'STOP_UNSUPPORTED') toast(t('pill.stopUnsupported'), 'info', 4000);
        else reportError(e);
        done();
      },
    );
  };
  const n = (tone: Tone) => list.filter((x) => x.tone === tone).length;
  const failed = n('failed');
  const waiting = n('waiting');
  const running = n('running');
  // The clock ticks only while the list is open; it reads the time as soon as it opens.
  const tick = useNow(1000, open && running > 0);
  const now = open ? Math.max(tick, Date.now()) : tick;
  const segs: { tone: Tone; dot: string; text: string }[] = [];
  if (failed) segs.push({ tone: 'failed', dot: 'red', text: t('pill.failed', { n: failed }) });
  if (waiting) segs.push({ tone: 'waiting', dot: 'orange', text: t('pill.waiting', { n: waiting }) });
  if (running) segs.push({ tone: 'running', dot: 'ring', text: t('pill.running', { n: running }) });
  return (
    <>
      <button ref={ref} type="button" className={cx('pill clickable', open && 'open')} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}>
        {segs.map((s) => (
          <span key={s.tone} className="pill-seg">
            <span className={cx('dot', s.dot)} />
            {s.text}
          </span>
        ))}
      </button>
      <Popover open={open} onClose={close} anchor={ref} placement="top-start" width={420} className="pill-pop">
        <div className="pill-card">
          <div className="pill-card-head">{segs.map((s) => s.text).join(' · ')}</div>
          <div className="pill-card-list">
            {list.map(({ tone, item }) => {
              const sub = tone === 'failed' ? (item.error ? toolErrorText(item.error, t) : lastLine(item.output)) : tone === 'running' ? lastLine(item.output) : undefined;
              const meta =
                tone === 'running'
                  ? duration(now - item.ts)
                  : tone === 'waiting'
                    ? t('approval.waiting')
                    : typeof item.exitCode === 'number'
                      ? t('tool.exit', { code: item.exitCode })
                      : t('pill.failedShort');
              const row = (
                <button key={item.id} type="button" className={cx('pill-card-row', tone)} title={t('pill.show')} onClick={() => show(item.id, close)}>
                  <span className="pill-card-mark">
                    <span className={cx('dot', tone === 'failed' ? 'red' : tone === 'waiting' ? 'orange' : 'ring')} />
                  </span>
                  <span className="pill-card-main">
                    <span className="pill-card-line">
                      <span className="pill-card-kind">{toolLabel(item, t)}</span>
                      <span className="pill-card-title ellipsis">{item.title || item.name}</span>
                    </span>
                    {sub ? <span className="pill-card-sub ellipsis">{sub}</span> : null}
                  </span>
                  <span className={cx('pill-card-meta tnum', tone === 'running' && 'shimmer')}>{meta}</span>
                  <ChevronRight className="pill-card-go" size={13} strokeWidth={2} />
                </button>
              );
              if (tone !== 'running') return row;
              // A running call can be stopped from here, on its own.
              return (
                <div key={item.id} className="pill-card-item">
                  {row}
                  <IconButton icon={Square} size="sm" iconSize={11} className="pill-card-stop" label={t('pill.stop')} disabled={stopping.has(item.id)} onClick={() => stopCall(item)} />
                </div>
              );
            })}
          </div>
        </div>
      </Popover>
    </>
  );
}

// ───────────────────────────── changed files ─────────────────────────────

interface ChangedFile {
  path: string;
  letter: string;
  added: number;
  removed: number;
  binary?: boolean;
  /** The conversation's last call that changed it (outside Git, where there is no diff to open). */
  last?: ID;
}

/** A path inside the workspace as the workspace sees it; outside it, as it is. */
function relTo(root: string, p: string): string {
  const norm = p.replace(/\\/g, '/');
  const r = root.replace(/\\/g, '/').replace(/\/$/, '');
  return norm.toLowerCase().startsWith(`${r.toLowerCase()}/`) ? norm.slice(r.length + 1) : norm;
}

/** Outside Git: the files the conversation's calls changed, with their counts summed. */
function threadFiles(items: Item[], root: string): ChangedFile[] {
  const map = new Map<string, ChangedFile>();
  for (const it of items) {
    if (it.type !== 'tool' || it.status !== 'completed' || !it.diffs?.length) continue;
    for (const d of it.diffs) {
      const path = relTo(root, d.path);
      const letter = d.kind === 'add' ? 'A' : d.kind === 'delete' ? 'D' : d.kind === 'move' ? 'R' : 'M';
      const f = map.get(path);
      if (!f) map.set(path, { path, letter, added: d.added, removed: d.removed, last: it.id });
      else {
        f.added += d.added;
        f.removed += d.removed;
        f.last = it.id;
        // Made by the conversation and changed since: still new. Deleted last: deleted.
        if (letter === 'D' || f.letter === 'D') f.letter = letter === 'D' ? 'D' : 'M';
      }
    }
  }
  return [...map.values()].sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
}

export function ChangesPill({ added, removed, git, items, workspace }: { added: number; removed: number; git?: GitStatus; items: Item[]; workspace: Workspace }) {
  const t = useT();
  const ref = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const repo = !!git?.isRepo;
  const files = useMemo<ChangedFile[]>(() => {
    if (!open) return [];
    if (repo)
      return (git?.files ?? [])
        .map((f) => ({ path: f.path, letter: statusOf(f.status).letter, added: f.added, removed: f.removed, binary: f.binary }))
        .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));
    return threadFiles(items, workspace.path);
  }, [open, repo, git, items, workspace.path]);
  const tone = (f: ChangedFile) => (repo ? statusOf(git!.files.find((x) => x.path === f.path)?.status ?? ' M').tone : statusOfLetter(f.letter).tone);
  return (
    <>
      <button ref={ref} type="button" className={cx('pill clickable tnum', open && 'open')} title={t('git.viewChanges')} aria-expanded={open} aria-haspopup="dialog" onClick={() => setOpen((o) => !o)}>
        <span className="plus">+{compact(added)}</span>
        <span className="minus">-{compact(removed)}</span>
      </button>
      <Popover open={open} onClose={close} anchor={ref} placement="top-start" width={380} className="pill-pop">
        <div className="pill-card">
          <div className="pill-card-head">
            <span className="ellipsis">{files.length === 1 ? t('pill.changes.one') : t('pill.changes.many', { n: files.length })}</span>
            <span className="grow" />
            <Counts added={added} removed={removed} />
          </div>
          <div className="pill-card-note">{repo ? t('pill.changes.uncommitted') : t('pill.changes.thread')}</div>
          {files.length ? (
            <div className="pill-card-list">
              {files.map((f) => {
                const { name, dir } = splitName(f.path);
                return (
                  <button
                    key={f.path}
                    type="button"
                    className="pill-card-row file"
                    title={repo ? `${f.path}\n${t('pill.openDiff')}` : `${f.path}\n${t('pill.showEdit')}`}
                    onClick={() => {
                      if (repo) {
                        close();
                        actions.openDiff(f.path);
                      } else if (f.last) show(f.last, close);
                    }}
                  >
                    <StatusLetter letter={f.letter} tone={tone(f)} title={t(`changes.status.${f.letter}`)} />
                    <FileGlyph name={name} />
                    <span className="pill-card-file ellipsis">{name}</span>
                    {dir ? <span className="pill-card-dir ellipsis">{dir}</span> : <span className="grow" />}
                    <Counts added={f.added} removed={f.removed} binary={f.binary} />
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="pill-card-empty">{t('pill.changes.none')}</div>
          )}
          {repo ? (
            <div className="pill-card-foot">
              <Button
                size="sm"
                onClick={() => {
                  close();
                  actions.openDiff(null);
                }}
              >
                {t('pill.changes.review')}
              </Button>
            </div>
          ) : null}
        </div>
      </Popover>
    </>
  );
}
