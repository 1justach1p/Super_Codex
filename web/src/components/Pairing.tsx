import '../i18n/settings.ts';
import '../styles/settings.css';
import { Languages, Monitor, ScanLine } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import { api } from '../api.ts';
import { LOCALES, useT } from '../i18n/index.ts';
import type { Locale } from '../i18n/index.ts';
import { actions, useStore } from '../store.ts';
import { Dropdown } from '../ui.tsx';
import { cx } from '../util.ts';

const LEN = 6;

/** Shown on a device that has not been paired with the host yet. */
export function PairingScreen() {
  const t = useT();
  const locale = useStore((s) => s.locale);
  const [host, setHost] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(0);
  const [focused, setFocused] = useState(false);
  const [tooMany, setTooMany] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let alive = true;
    api.authStatus().then(
      (s) => alive && setHost(s.hostname),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, []);

  const submit = async (value: string) => {
    if (busy) return;
    setBusy(true);
    const ok = await actions.pair(value);
    if (ok) return;
    // The store reports the reason as a toast, which this screen does not show: surface a lockout inline.
    setTooMany(useStore.getState().toasts.some((x) => x.text === t('pair.tooMany')));
    setBusy(false);
    setCode('');
    setFailed((n) => n + 1);
    window.setTimeout(() => inputRef.current?.focus(), 30);
  };

  const onChange = (raw: string) => {
    const digits = raw.replace(/\D/g, '').slice(0, LEN);
    setCode(digits);
    if (digits.length === LEN) void submit(digits);
  };

  const label = LOCALES.find((l) => l.id === locale)?.label ?? locale;
  const caret = Math.min(code.length, LEN - 1);

  return (
    <div className="pr-screen">
      <div className="pr-top">
        <Dropdown
          placement="bottom-end"
          width={170}
          items={LOCALES.map((l) => ({ label: l.label, checked: l.id === locale, onClick: () => actions.setLocale(l.id as Locale) }))}
        >
          {({ ref, toggle, open }) => (
            <button ref={ref} type="button" className={cx('pr-lang', open && 'open')} onClick={toggle} aria-label={t('pairing.language')}>
              <Languages size={14} strokeWidth={1.8} />
              <span>{label}</span>
            </button>
          )}
        </Dropdown>
      </div>

      <div className="pr-card">
        <img src="/icon.svg" alt="" width={64} height={64} className="pr-icon" />
        <h1 className="pr-title">{t('pairing.title')}</h1>
        <p className="pr-text">{t('pairing.text')}</p>

        <div className={cx('pr-code', busy && 'busy')} onClick={() => inputRef.current?.focus()}>
          <input
            ref={inputRef}
            className="pr-input"
            value={code}
            onChange={(e) => onChange(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]*"
            maxLength={LEN}
            autoFocus
            disabled={busy}
            aria-label={t('pairing.codeLabel')}
            enterKeyHint="go"
          />
          {/* Remounted after a wrong code so the shake plays again. */}
          <div key={failed} className={cx('pr-boxes', failed > 0 ? 'shake' : 'intro')} aria-hidden>
            {Array.from({ length: LEN }, (_, i) => (
              <span key={i} className={cx('pr-box', i < code.length && 'filled', focused && !busy && i === caret && 'active', i === 3 && 'gap')} style={{ '--i': i } as CSSProperties}>
                {code[i] ? <span className="pr-digit">{code[i]}</span> : null}
              </span>
            ))}
          </div>
        </div>

        <div className="pr-status" aria-live="polite">
          {busy ? (
            <span className="pr-checking">
              <span className="spinner" />
              {t('pairing.checking')}
            </span>
          ) : failed > 0 ? (
            <span key={failed} className="pr-error">
              {tooMany ? t('pair.tooMany') : t('pairing.wrong')}
            </span>
          ) : (
            <span className="pr-hint">
              <ScanLine size={13} strokeWidth={1.8} />
              {t('pairing.qrHint')}
            </span>
          )}
        </div>

        {host ? (
          <div className="pr-host">
            <Monitor size={13} strokeWidth={1.8} />
            <span>{t('pairing.host', { host })}</span>
          </div>
        ) : null}
      </div>
    </div>
  );
}
