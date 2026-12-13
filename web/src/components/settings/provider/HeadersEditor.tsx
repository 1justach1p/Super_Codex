// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Request headers (port of RequestHeadersEditor): a new row keeps a placeholder key until its
// name is typed; renaming refuses a name that exists already (case-insensitive). Values the
// server sends back masked are stored secrets: they stay masked (and are sent back unchanged)
// until the user types a replacement.
import { KeyRound, Plus, Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useT } from '../../../i18n/index.ts';
import { MASKED_VALUE } from '../../../providerTools.ts';
import { toast } from '../../../store.ts';
import { Button } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import { HEADER_DRAFT_PREFIX } from './draft.ts';

function NameInput({ name, onRename, readOnly, label }: { name: string; onRename: (n: string) => boolean; readOnly?: boolean; label: string }) {
  const isDraft = name.startsWith(HEADER_DRAFT_PREFIX);
  const shown = isDraft ? '' : name;
  const [local, setLocal] = useState(shown);
  useEffect(() => setLocal(shown), [shown]);
  return (
    <input
      className="input mono"
      value={local}
      readOnly={readOnly}
      placeholder="X-Title"
      aria-label={label}
      spellCheck={false}
      autoCapitalize="off"
      autoComplete="off"
      autoFocus={isDraft}
      onChange={(e) => setLocal(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.currentTarget.blur();
        }
      }}
      onBlur={() => {
        const v = local.trim();
        if (!v) return setLocal(shown);
        if (v === name) return;
        if (!onRename(v)) setLocal(shown);
      }}
    />
  );
}

function SecretValue({ value, onChange, label }: { value: string; onChange: (v: string) => void; label: string }) {
  const t = useT();
  const masked = value === MASKED_VALUE;
  return (
    <span className={cx('pv-h-secret', masked && 'masked')}>
      {masked ? <KeyRound size={12} strokeWidth={2} aria-hidden /> : null}
      <input
        className="input mono"
        type="password"
        value={masked ? '' : value}
        placeholder={masked ? t('pv.h.secret') : 'Super Codex'}
        aria-label={label}
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        onChange={(e) => onChange(e.target.value)}
      />
    </span>
  );
}

export function HeadersEditor({ headers, original, onChange }: { headers: Record<string, string>; original?: Record<string, string>; onChange: (h: Record<string, string>) => void }) {
  const t = useT();
  const entries = Object.entries(headers);
  const storedSecrets = new Set(Object.entries(original ?? {}).filter(([, v]) => v === MASKED_VALUE).map(([k]) => k.toLowerCase()));
  const add = () => {
    let n = Date.now();
    while (`${HEADER_DRAFT_PREFIX}${n}` in headers) n++;
    onChange({ ...headers, [`${HEADER_DRAFT_PREFIX}${n}`]: '' });
  };
  const rename = (oldKey: string, newKey: string): boolean => {
    const low = newKey.toLowerCase();
    if (Object.keys(headers).some((k) => k !== oldKey && k.toLowerCase() === low)) {
      toast(t('pv.h.dup'), 'warn');
      return false;
    }
    const next: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) next[k === oldKey ? newKey : k] = v;
    onChange(next);
    return true;
  };
  const setValue = (k: string, v: string) => {
    // Clearing a replaced secret brings the stored value back.
    const restore = !v && storedSecrets.has(k.trim().toLowerCase());
    onChange({ ...headers, [k]: restore ? MASKED_VALUE : v });
  };
  const remove = (k: string) => {
    const next = { ...headers };
    delete next[k];
    onChange(next);
  };
  return (
    <div className="pv-h">
      <div className="pv-h-head">
        <div className="grow">
          <div className="st-row-label">{t('pv.h.label')}</div>
          <div className="hint">{t('pv.h.hint')}</div>
        </div>
        <Button size="sm" icon={Plus} onClick={add}>
          {t('pv.h.add')}
        </Button>
      </div>
      {entries.length === 0 ? (
        <div className="pv-h-none">{t('pv.h.none')}</div>
      ) : (
        <div className="pv-h-rows" aria-live="polite">
          {entries.map(([k, v]) => (
            <div key={k} className="pv-h-row">
              <NameInput name={k} onRename={(n) => rename(k, n)} readOnly={v === MASKED_VALUE} label={t('pv.h.name')} />
              {v === MASKED_VALUE || storedSecrets.has(k.trim().toLowerCase()) ? <SecretValue value={v} onChange={(x) => setValue(k, x)} label={t('pv.h.value')} /> : <input className="input mono" value={v} placeholder="Super Codex" aria-label={t('pv.h.value')} spellCheck={false} autoCapitalize="off" autoComplete="off" onChange={(e) => setValue(k, e.target.value)} />}
              <button type="button" className="icon-btn sm pv-h-remove" title={t('pv.h.remove')} aria-label={t('pv.h.remove')} onClick={() => remove(k)}>
                <Trash2 size={13} strokeWidth={1.8} />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
