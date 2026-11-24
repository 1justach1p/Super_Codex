// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// API key input with show / hide and the "Get API Key ↗" link (ports of ApiKeyInput,
// ApiKeySection and useApiKeyLink). The key never comes back from the server: a saved key is
// shown as a placeholder and can be replaced or removed.
import { ExternalLink, Eye, EyeOff, Undo2 } from 'lucide-react';
import { useState } from 'react';
import type { ProviderPreset } from '../../../../../shared/types.ts';
import { useT } from '../../../i18n/index.ts';
import { Button } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import { openUrl } from '../shared.tsx';
import { normUrl } from './draft.ts';

/** Categories whose "Get API Key" link may fall back to the website (CC Switch: cn_official, aggregator, third_party). */
const LINK_CATEGORIES: ProviderPreset['category'][] = ['cn', 'aggregator', 'third_party', 'global', 'official'];

/**
 * Where "Get API Key" points: the provider's own `keyUrl`, then the preset's, then a preset
 * found by the request address (only when every preset with that address agrees), then — for
 * vendor and relay categories — the website.
 */
export function apiKeyLink(opts: { keyUrl: string; website: string; baseUrl: string; preset?: ProviderPreset; presets: ProviderPreset[] | null }): string {
  if (opts.keyUrl.trim()) return opts.keyUrl.trim();
  let p = opts.preset;
  if (!p && opts.baseUrl.trim() && opts.presets) {
    const target = normUrl(opts.baseUrl).toLowerCase();
    const matches = opts.presets.filter((x) => x.baseUrl && normUrl(x.baseUrl).toLowerCase() === target);
    const link = (x: ProviderPreset) => x.keyUrl ?? '';
    if (matches.length && link(matches[0]) && matches.every((x) => link(x) === link(matches[0]))) p = matches[0];
  }
  if (p?.keyUrl) return p.keyUrl;
  const cat = p?.category;
  if (cat && LINK_CATEGORIES.includes(cat)) return p?.website || opts.website.trim();
  return '';
}

export function ApiKeyField(props: {
  value: string;
  onChange: (v: string) => void;
  hasKey: boolean;
  clearKey: boolean;
  onClearKey: (v: boolean) => void;
  link: string;
  /** Local server: a key is optional. */
  local?: boolean;
  invalid?: boolean;
}) {
  const t = useT();
  const [show, setShow] = useState(false);
  const { value, hasKey, clearKey } = props;
  const hint = clearKey ? t('provider.key.willRemove') : hasKey ? t('provider.key.savedHint') : props.local ? t('pv.key.local') : t('provider.key.hint');
  return (
    <div className="field">
      <span className="field-label st-label-row">
        <label htmlFor="pv-api-key">{t('pv.key.label')}</label>
        {props.link ? (
          <button type="button" className="st-link sm pv-key-link" onClick={() => openUrl(props.link)} title={props.link}>
            {t('pv.key.get')}
            <ExternalLink size={11} strokeWidth={2} />
          </button>
        ) : null}
      </span>
      <div className="st-inline">
        <div className="st-secret grow">
          <input
            id="pv-api-key"
            className={cx('input mono', props.invalid && 'invalid')}
            type={show ? 'text' : 'password'}
            value={value}
            placeholder={hasKey && !clearKey ? t('provider.key.saved') : clearKey ? t('provider.key.removed') : t('pv.key.placeholder')}
            autoComplete="new-password"
            autoCorrect="off"
            autoCapitalize="off"
            spellCheck={false}
            data-1p-ignore
            data-lpignore="true"
            onChange={(e) => props.onChange(e.target.value)}
          />
          {value ? (
            <button type="button" className="icon-btn sm st-secret-eye" title={show ? t('pv.key.hide') : t('pv.key.show')} aria-label={show ? t('pv.key.hide') : t('pv.key.show')} onClick={() => setShow(!show)}>
              {show ? <EyeOff size={14} strokeWidth={1.8} /> : <Eye size={14} strokeWidth={1.8} />}
            </button>
          ) : null}
        </div>
        {hasKey && !value ? (
          clearKey ? (
            <Button size="sm" variant="ghost" icon={Undo2} onClick={() => props.onClearKey(false)}>
              {t('provider.key.keep')}
            </Button>
          ) : (
            <Button size="sm" variant="ghost" className="st-danger-ghost" onClick={() => props.onClearKey(true)}>
              {t('provider.key.remove')}
            </Button>
          )
        ) : null}
      </div>
      <span className="hint">{hint}</span>
    </div>
  );
}
