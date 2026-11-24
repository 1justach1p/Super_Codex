import { Check, FolderSearch, KeyRound, RefreshCw, TriangleAlert } from 'lucide-react';
import { useEffect, useState } from 'react';
import type { CSSProperties } from 'react';
import type { ImportCandidate } from '../../api.ts';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { reportError, toast, useStore } from '../../store.ts';
import { Button, EmptyState, Modal, ModelGlyph } from '../../ui.tsx';
import { cx, familyOf } from '../../util.ts';
import { Checkbox, TypeBadge, errText, hostOf, upsertProvider } from './shared.tsx';
import { beneath, popModal } from './stack.ts';

type State = { phase: 'loading' } | { phase: 'error'; text: string } | { phase: 'ready'; found: boolean; error?: string; candidates: ImportCandidate[] };

const APP_LABEL: Record<string, string> = { claude: 'Claude Code', 'claude-desktop': 'Claude Desktop', codex: 'Codex', gemini: 'Gemini CLI', kimi: 'Kimi CLI', opencode: 'opencode', dsh: 'DeepSeek' };

export function ImportModal() {
  const modal = useStore((s) => s.modal);
  const top = modal?.type === 'import' ? modal : undefined;
  const st = top ?? beneath('import');
  if (!st) return null;
  return <ImportDialog under={!top} />;
}

function ImportDialog({ under }: { under: boolean }) {
  const t = useT();
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const load = async () => {
    setState({ phase: 'loading' });
    try {
      const r = await api.importPreview();
      setState({ phase: 'ready', ...r });
      setSel(new Set(r.candidates.filter((c) => !c.exists && c.hasKey).map((c) => c.key)));
    } catch (e) {
      setState({ phase: 'error', text: errText(e) });
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const candidates = state.phase === 'ready' ? state.candidates : [];
  // An entry that is here already is left alone — unless it came from CC Switch and no longer
  // says what CC Switch says: that one can be ticked, to be brought in line. Never by default.
  const locked = (c: ImportCandidate) => c.exists && !c.differs;
  const selectable = candidates.filter((c) => !locked(c));
  const allOn = selectable.length > 0 && selectable.every((c) => sel.has(c.key));
  const updates = candidates.filter((c) => c.exists && sel.has(c.key)).length;
  const toggle = (key: string, on: boolean) => {
    const next = new Set(sel);
    if (on) next.add(key);
    else next.delete(key);
    setSel(next);
  };
  const apply = async () => {
    setBusy(true);
    try {
      const out = await api.importApply([...sel]);
      for (const p of out) upsertProvider(p);
      const made = Math.max(0, out.length - updates);
      toast(updates && made ? t('import.doneBoth', { n: made, u: updates }) : updates ? t('import.updated', { n: out.length }) : t('import.done', { n: out.length }), 'success');
      popModal();
    } catch (e) {
      reportError(e);
    } finally {
      setBusy(false);
    }
  };

  const appLabel = (app: string) =>
    app
      .split(/[,+\s]+/)
      .filter(Boolean)
      .map((a) => (a === 'env' ? t('import.fromEnv') : (APP_LABEL[a] ?? a)))
      .join(', ');

  return (
    <Modal
      title={t('import.title')}
      onClose={popModal}
      width={660}
      className={cx('st-import st-sheet', under && 'st-under')}
      dismissable={!under}
      footer={
        <>
          {selectable.length ? (
            <button type="button" className="st-link st-foot-left" onClick={() => setSel(allOn ? new Set() : new Set(selectable.map((c) => c.key)))}>
              {allOn ? t('import.selectNone') : t('import.selectAll')}
            </button>
          ) : null}
          <span className="grow" />
          <Button onClick={popModal}>{t('common.cancel')}</Button>
          <Button variant="primary" busy={busy} disabled={!sel.size || state.phase !== 'ready'} onClick={() => void apply()}>
            {sel.size ? t(updates ? 'import.applyMixed' : 'import.apply', { n: sel.size }) : t('import.applyNone')}
          </Button>
        </>
      }
    >
      <p className="st-lead">{t('import.desc')}</p>
      {state.phase === 'loading' ? (
        <div className="st-list">
          {[0, 1, 2].map((i) => (
            <div key={i} className="st-cand st-skel" />
          ))}
        </div>
      ) : state.phase === 'error' ? (
        <EmptyState icon={TriangleAlert} title={t('import.error')} text={state.text}>
          <Button size="sm" icon={RefreshCw} onClick={() => void load()}>
            {t('common.retry')}
          </Button>
        </EmptyState>
      ) : (
        <>
          {state.error ? (
            <div className="st-error">
              <TriangleAlert size={14} strokeWidth={1.9} />
              <span>{t('import.readError', { error: state.error })}</span>
            </div>
          ) : null}
          {!state.found && candidates.length ? <div className="st-note">{t('import.notFoundEnv')}</div> : null}
          {candidates.length === 0 ? (
            <EmptyState icon={FolderSearch} title={state.found ? t('import.empty') : t('import.notFound')} text={state.found ? t('import.emptyText') : t('import.notFoundText')}>
              <Button size="sm" icon={RefreshCw} onClick={() => void load()}>
                {t('common.retry')}
              </Button>
            </EmptyState>
          ) : (
            <div className="st-list">
              {candidates.map((c, i) => {
                const on = sel.has(c.key);
                const fixed = locked(c);
                const shown = c.models.slice(0, 3);
                return (
                  <div
                    key={c.key}
                    className={cx('st-cand', on && 'on', fixed && 'exists')}
                    style={{ '--i': i } as CSSProperties}
                    role="button"
                    tabIndex={fixed ? -1 : 0}
                    aria-disabled={fixed}
                    title={c.differs ? t('import.differsHint') : undefined}
                    onClick={() => !fixed && toggle(c.key, !on)}
                    onKeyDown={(e) => {
                      if (!fixed && (e.key === ' ' || e.key === 'Enter') && e.target === e.currentTarget) {
                        e.preventDefault();
                        toggle(c.key, !on);
                      }
                    }}
                  >
                    <Checkbox checked={on || fixed} disabled={fixed} onChange={(v) => toggle(c.key, v)} label={c.name} />
                    <span className="st-glyph">
                      <ModelGlyph family={familyOf(c.models[0], { name: c.name, type: c.type } as never)} size={16} />
                    </span>
                    <div className="grow st-cand-main">
                      <div className="st-prow-top">
                        <span className="st-prow-name ellipsis">{c.name}</span>
                        <TypeBadge type={c.type} />
                        {c.differs ? (
                          <span className="badge orange">{t('import.differs')}</span>
                        ) : c.exists ? (
                          <span className="badge green">
                            <Check size={11} strokeWidth={2.4} />
                            {t('import.exists')}
                          </span>
                        ) : null}
                        {c.current ? <span className="badge blue">{t('import.current')}</span> : null}
                      </div>
                      <div className="st-prow-meta">
                        <span className="mono ellipsis st-prow-host">{hostOf(c.baseUrl)}</span>
                        {c.app ? <span className="st-dot-sep">{appLabel(c.app)}</span> : null}
                        <span className={cx('st-key', c.hasKey ? 'ok' : 'warn')}>
                          <KeyRound size={11} strokeWidth={2} />
                          {c.hasKey ? t('import.hasKey') : t('import.noKey')}
                        </span>
                      </div>
                      {c.models.length ? (
                        <div className="st-chiprow">
                          {shown.map((m) => (
                            <span key={m.id} className="st-chip static mono">
                              {m.id}
                            </span>
                          ))}
                          {c.models.length > shown.length ? <span className="st-chip static more">+{c.models.length - shown.length}</span> : null}
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}
    </Modal>
  );
}
