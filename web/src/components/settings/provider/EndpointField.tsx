// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// The request address with its "⚡ Manage & Test" entry (port of shared/EndpointField), the
// protocol's filling hint and the non-blocking address warnings.
import { TriangleAlert, Zap } from 'lucide-react';
import type { ProviderType } from '../../../../../shared/types.ts';
import { useT } from '../../../i18n/index.ts';
import { cx } from '../../../util.ts';

const PLACEHOLDER: Record<string, string> = {
  'openai-responses': 'https://your-api-endpoint.com/v1',
  'openai-chat': 'https://your-api-endpoint.com/v1',
  anthropic: 'https://your-api-endpoint.com',
  gemini: 'https://generativelanguage.googleapis.com',
};

export function EndpointField(props: { value: string; onChange: (v: string) => void; type: ProviderType; error?: string; warning?: string | null; alternatives: number; onManage: () => void }) {
  const t = useT();
  return (
    <div className="field">
      <span className="field-label st-label-row">
        <label htmlFor="pv-base-url" className="pv-required">
          {t('pv.ep.label')}
        </label>
        <button type="button" className="pv-manage" onClick={props.onManage}>
          <Zap size={12} strokeWidth={2} />
          {t('pv.ep.manage')}
          {props.alternatives > 1 ? <span className="pv-manage-n tnum">{props.alternatives}</span> : null}
        </button>
      </span>
      <input
        id="pv-base-url"
        className={cx('input mono', props.error && 'invalid')}
        value={props.value}
        placeholder={PLACEHOLDER[props.type]}
        type="url"
        inputMode="url"
        spellCheck={false}
        autoCapitalize="off"
        autoComplete="off"
        aria-required
        aria-invalid={!!props.error}
        onChange={(e) => props.onChange(e.target.value)}
      />
      {props.error ? (
        <span className="hint st-err">{props.error}</span>
      ) : props.warning ? (
        <span className="hint pv-warn">
          <TriangleAlert size={12} strokeWidth={2} />
          {t(props.warning)}
        </span>
      ) : (
        <span className="hint">{t(`pv.ep.hint.${props.type}`)}</span>
      )}
    </div>
  );
}
