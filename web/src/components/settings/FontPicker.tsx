import { ArrowDown, ArrowUp, Search } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { Button, Modal, Spinner } from '../../ui.tsx';
import { cx } from '../../util.ts';

// Choosing fonts the way Lyricify's "font selection tool" does: the installed fonts on the left,
// each written in itself, with a filter; the family being built on the right, in the order the
// fonts are tried, with remove / up / down; a line to type a preview into; OK and Cancel.

const GENERIC = new Set(['serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif', 'ui-monospace', 'ui-rounded', 'math', 'emoji', '-apple-system', 'blinkmacsystemfont']);

/** `"A", B, sans-serif` → ['A', 'B'] (generic families are added back on saving). */
export function familiesOf(css: string): string[] {
  const out: string[] = [];
  for (const part of css.split(',')) {
    const name = part.trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    if (name && !GENERIC.has(name.toLowerCase()) && !out.includes(name)) out.push(name);
  }
  return out;
}

export function cssOf(families: string[], generic: string): string {
  return families.length ? [...families.map((f) => `"${f.replace(/["\\]/g, '')}"`), generic].join(', ') : '';
}

let installed: string[] | undefined;

export function FontPicker({ title, value, generic, onSave, onClose }: { title: string; value: string; generic: 'sans-serif' | 'serif' | 'monospace'; onSave: (css: string) => void; onClose: () => void }) {
  const t = useT();
  const [fonts, setFonts] = useState<string[] | null>(installed ?? null);
  const [failed, setFailed] = useState(false);
  const [filter, setFilter] = useState('');
  const [pick, setPick] = useState<string | null>(null);
  const [family, setFamily] = useState<string[]>(() => familiesOf(value));
  const [sel, setSel] = useState<number | null>(null);
  const [sample, setSample] = useState('');
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (installed) return;
    let live = true;
    api
      .installedFonts()
      .then((r) => {
        installed = r.fonts;
        if (live) setFonts(r.fonts);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, []);

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (fonts ?? []).filter((f) => !q || f.toLowerCase().includes(q));
  }, [fonts, filter]);

  const add = (name: string | null) => {
    if (!name) return;
    setFamily((l) => (l.includes(name) ? l : [...l, name]));
    setSel(family.includes(name) ? family.indexOf(name) : family.length);
  };
  const move = (d: -1 | 1) => {
    if (sel === null) return;
    const to = sel + d;
    if (to < 0 || to >= family.length) return;
    const next = family.slice();
    [next[sel], next[to]] = [next[to], next[sel]];
    setFamily(next);
    setSel(to);
  };
  const remove = () => {
    if (sel === null) return;
    setFamily((l) => l.filter((_, i) => i !== sel));
    setSel(null);
  };
  const stack = cssOf(family, generic) || generic;

  return (
    <Modal
      title={title}
      onClose={onClose}
      width={820}
      className="fp-modal"
      footer={
        <>
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button
            variant="primary"
            onClick={() => {
              onSave(cssOf(family, generic));
              onClose();
            }}
          >
            {t('common.ok')}
          </Button>
        </>
      }
    >
      <div className="fp">
        <section className="fp-col">
          <div className="fp-h">
            {t('fontPicker.installed')}
            {fonts ? <span className="fp-count tnum">{t('fontPicker.count', { n: fonts.length })}</span> : null}
          </div>
          <div className="fp-list" ref={listRef} role="listbox" aria-label={t('fontPicker.installed')}>
            {!fonts ? (
              <div className="fp-empty">{failed ? t('fontPicker.failed') : <><Spinner size={13} /> {t('fontPicker.loading')}</>}</div>
            ) : shown.length ? (
              shown.map((f) => (
                <button
                  key={f}
                  type="button"
                  role="option"
                  aria-selected={pick === f}
                  className={cx('fp-font', pick === f && 'on', family.includes(f) && 'used')}
                  style={{ fontFamily: `"${f}", ${generic}` }}
                  title={f}
                  onClick={() => setPick(f)}
                  onDoubleClick={() => add(f)}
                >
                  {f}
                </button>
              ))
            ) : (
              <div className="fp-empty">{t('fontPicker.none')}</div>
            )}
          </div>
          <label className="fp-search">
            <Search size={15} strokeWidth={1.8} />
            <input
              value={filter}
              placeholder={t('fontPicker.filter')}
              onChange={(e) => setFilter(e.target.value)}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229 || !shown[0]) return;
                e.preventDefault();
                add(pick && shown.includes(pick) ? pick : shown[0]);
              }}
            />
          </label>
          <Button block disabled={!pick || family.includes(pick)} onClick={() => add(pick)}>
            {t('fontPicker.add')}
          </Button>
        </section>

        <section className="fp-col">
          <div className="fp-h">{t('fontPicker.family')}</div>
          <div className="fp-list fp-family" role="listbox" aria-label={t('fontPicker.family')}>
            {family.length ? (
              family.map((f, i) => (
                <button key={f} type="button" role="option" aria-selected={sel === i} className={cx('fp-font', sel === i && 'on')} style={{ fontFamily: `"${f}", ${generic}` }} title={f} onClick={() => setSel(i)} onDoubleClick={() => setSel(i)}>
                  <span className="fp-n tnum">{i + 1}</span>
                  <span className="ellipsis">{f}</span>
                </button>
              ))
            ) : (
              <div className="fp-empty wrap">{t('fontPicker.emptyFamily')}</div>
            )}
          </div>
          <div className="fp-tools">
            <Button disabled={sel === null} onClick={remove}>
              {t('fontPicker.remove')}
            </Button>
            <Button icon={ArrowUp} disabled={sel === null || sel === 0} onClick={() => move(-1)} title={t('fontPicker.up')} />
            <Button icon={ArrowDown} disabled={sel === null || sel >= family.length - 1} onClick={() => move(1)} title={t('fontPicker.down')} />
          </div>
          <div className="fp-h small">{t('fontPicker.preview')}</div>
          <input className="input" value={sample} placeholder={t('fontPicker.previewPlaceholder')} onChange={(e) => setSample(e.target.value)} />
          <div className="fp-preview" style={{ fontFamily: stack }}>
            {sample || t('fontPicker.sample')}
          </div>
        </section>
      </div>
    </Modal>
  );
}
