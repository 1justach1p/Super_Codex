// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// The provider as editable JSON (CC Switch's JSON editor idea): the draft without its key,
// validated field by field on "Apply", which updates the form (saving stays with the form).
import { CircleAlert, Undo2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useT } from '../../../i18n/index.ts';
import { toast } from '../../../store.ts';
import { Button } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import type { Draft } from './draft.ts';
import { fromJson, toJson } from './draft.ts';

export function JsonView({ draft, onApply }: { draft: Draft; onApply: (d: Draft) => void }) {
  const t = useT();
  const text = useMemo(() => JSON.stringify(toJson(draft), null, 2), [draft]);
  const [local, setLocal] = useState(text);
  const [error, setError] = useState<string | null>(null);
  const edited = useRef(false);
  // Follow the form while the JSON has not been touched.
  useEffect(() => {
    if (!edited.current) setLocal(text);
  }, [text]);
  const changed = local !== text;
  const apply = () => {
    const r = fromJson(local, draft, t);
    if ('error' in r) {
      setError(r.error);
      return;
    }
    setError(null);
    edited.current = false;
    onApply(r.draft);
    toast(t('pv.json.applied'), 'success');
  };
  return (
    <div className="pv-json">
      <div className="hint">{t('pv.json.desc')}</div>
      <textarea
        className={cx('textarea mono pv-json-text', error && 'invalid')}
        value={local}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        rows={Math.min(22, Math.max(8, local.split('\n').length))}
        aria-label={t('pv.json.title')}
        aria-invalid={!!error}
        onChange={(e) => {
          edited.current = true;
          setLocal(e.target.value);
          if (error) setError(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            apply();
          }
        }}
      />
      {error ? (
        <div className="st-error">
          <CircleAlert size={14} strokeWidth={1.9} />
          <span>{error}</span>
        </div>
      ) : null}
      <div className="pv-json-actions">
        <Button
          size="sm"
          variant="ghost"
          icon={Undo2}
          disabled={!changed}
          onClick={() => {
            edited.current = false;
            setLocal(text);
            setError(null);
          }}
        >
          {t('pv.json.revert')}
        </Button>
        <Button size="sm" disabled={!changed} onClick={apply}>
          {t('pv.json.apply')}
        </Button>
      </div>
    </div>
  );
}
