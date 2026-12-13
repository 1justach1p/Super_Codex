import '../../i18n/panel.ts';
import '../../styles/panel.css';
import { Folder, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { actions } from '../../store.ts';
import { Popover, Spinner } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { revealPath } from './FilesTab.tsx';
import { FileGlyph, splitName } from './common.tsx';

type Hit = { path: string; dir: boolean };

/** "Go to file": fuzzy search over the workspace (the panel's `+` button). */
export function QuickOpen({ open, onClose, anchor, workspaceId }: { open: boolean; onClose: () => void; anchor: RefObject<HTMLElement | null>; workspaceId: string }) {
  const t = useT();
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  // Which workspace and query the hits on screen answer; Enter never acts on older ones.
  const want = `${workspaceId}\u0000${q.trim()}`;
  const [hitsFor, setHitsFor] = useState('');
  const enterOnArrival = useRef<string | null>(null);

  useEffect(() => {
    enterOnArrival.current = null;
    if (!open) return;
    setQ('');
    setSel(0);
    setHits(null);
    setHitsFor('');
  }, [open, workspaceId]);

  useEffect(() => {
    if (!open) return;
    const my = ++seq.current;
    const key = `${workspaceId}\u0000${q.trim()}`;
    setBusy(true);
    const id = window.setTimeout(
      async () => {
        try {
          const r = await api.findFiles(workspaceId, q.trim());
          if (my === seq.current) {
            setHits(r);
            setHitsFor(key);
            setSel(0);
            if (enterOnArrival.current === key) {
              enterOnArrival.current = null;
              if (r[0]) choose(r[0]);
            }
          }
        } catch {
          if (my === seq.current) {
            enterOnArrival.current = null;
            setHits([]);
            setHitsFor(key);
          }
        } finally {
          if (my === seq.current) setBusy(false);
        }
      },
      q ? 110 : 0,
    );
    return () => {
      seq.current++;
      window.clearTimeout(id);
    };
  }, [q, open, workspaceId]);

  useEffect(() => {
    listRef.current?.querySelector('.qo-row.sel')?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const choose = (h: Hit) => {
    enterOnArrival.current = null;
    seq.current++;
    onClose();
    if (h.dir) {
      actions.setPanelTab('files');
      revealPath(workspaceId, h.path);
    } else actions.openFile(h.path);
  };

  return (
    <Popover open={open} onClose={onClose} anchor={anchor} placement="bottom-start" width={380} className="qo">
      <div className="qo-search">
        <Search size={14} strokeWidth={1.9} />
        <input
          className="qo-input"
          autoFocus
          value={q}
          placeholder={t('panel.quickOpenPlaceholder')}
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          onChange={(e) => {
            // Invalidate synchronously, before a previous request can settle or effects run.
            seq.current++;
            enterOnArrival.current = null;
            setQ(e.target.value);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
            const n = hits?.length ?? 0;
            if (e.key === 'ArrowDown') setSel((s) => (n ? (s + 1) % n : 0));
            else if (e.key === 'ArrowUp') setSel((s) => (n ? (s - 1 + n) % n : 0));
            else if (e.key === 'Enter') {
              if (hitsFor !== want) enterOnArrival.current = want;
              else {
                const h = hits?.[sel];
                if (h) choose(h);
              }
            } else return;
            e.preventDefault();
          }}
        />
        {busy ? <Spinner size={12} /> : null}
      </div>
      <div className="qo-list popover-scroll" ref={listRef} role="listbox">
        {hits && !hits.length && !busy ? <div className="qo-empty">{q ? t('panel.quickOpenEmpty') : t('panel.quickOpenHint')}</div> : null}
        {(hitsFor === want ? hits ?? [] : []).map((h, i) => {
          const { name, dir } = splitName(h.path);
          return (
            <button key={h.path} type="button" role="option" aria-selected={i === sel} className={cx('qo-row', i === sel && 'sel')} onMouseMove={() => i !== sel && setSel(i)} onClick={() => choose(h)}>
              {h.dir ? <Folder size={15} strokeWidth={1.7} className="fglyph tone-plain" /> : <FileGlyph name={name} />}
              <span className="qo-name ellipsis">{name}</span>
              {dir ? <span className="qo-dir ellipsis">{dir}</span> : null}
            </button>
          );
        })}
      </div>
    </Popover>
  );
}
