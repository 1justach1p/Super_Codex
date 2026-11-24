// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Custom User-Agent with a presets menu (port of CustomUserAgentField); presets come from the
// server (`providerTools.userAgents()`), fetched once per page load.
import { ChevronDown } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useT } from '../../../i18n/index.ts';
import type { UserAgentPreset } from '../../../providerTools.ts';
import { providerTools } from '../../../providerTools.ts';
import { Dropdown } from '../../../ui.tsx';
import { cx } from '../../../util.ts';

let cache: Promise<UserAgentPreset[]> | null = null;
function loadUserAgents(): Promise<UserAgentPreset[]> {
  if (!cache)
    cache = providerTools.userAgents().catch((e) => {
      cache = null;
      throw e;
    });
  return cache;
}

/** Same rule as CC Switch's isValidUserAgentHeader: no control characters. */
// eslint-disable-next-line no-control-regex
export const isValidUserAgent = (v: string) => !/[\u0000-\u001f\u007f]/.test(v);

export function UserAgentField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();
  const [presets, setPresets] = useState<UserAgentPreset[] | null>(null);
  useEffect(() => {
    let alive = true;
    loadUserAgents().then(
      (x) => alive && setPresets(x),
      () => alive && setPresets([]),
    );
    return () => {
      alive = false;
    };
  }, []);
  const valid = isValidUserAgent(value);
  return (
    <div className="field pv-ua">
      <span className="field-label">
        <label htmlFor="pv-ua">{t('pv.ua.label')}</label>
      </span>
      <div className="st-inline">
        <input id="pv-ua" className={cx('input mono', !valid && 'invalid')} value={value} placeholder="Mozilla/5.0 …" spellCheck={false} autoCapitalize="off" autoComplete="off" onChange={(e) => onChange(e.target.value)} />
        <Dropdown
          placement="bottom-end"
          width={380}
          items={(close) => (
            <div className="popover-scroll pv-ua-menu" role="menu">
              {presets === null ? (
                <div className="menu-label">{t('pv.ua.loading')}</div>
              ) : presets.length === 0 ? (
                <div className="menu-label">—</div>
              ) : (
                presets.map((p) => (
                  <button
                    key={p.value}
                    type="button"
                    role="menuitem"
                    className="menu-item pv-ua-item"
                    onClick={() => {
                      close();
                      onChange(p.value);
                    }}
                  >
                    <span className="grow">
                      <span className="pv-ua-label">{p.label}</span>
                      <span className="pv-ua-value mono">{p.value}</span>
                    </span>
                  </button>
                ))
              )}
            </div>
          )}
        >
          {({ ref, toggle, open }) => (
            <button ref={ref} type="button" className={cx('btn', open && 'active')} onClick={toggle} aria-expanded={open}>
              {t('pv.ua.presets')}
              <ChevronDown size={13} strokeWidth={2} />
            </button>
          )}
        </Dropdown>
      </div>
      <span className={cx('hint', !valid && 'st-err')}>{valid ? t('pv.ua.help') : t('pv.ua.invalid')}</span>
    </div>
  );
}
