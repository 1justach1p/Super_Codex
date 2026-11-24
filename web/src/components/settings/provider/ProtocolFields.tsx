// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// API format (wire protocol) with its explanation, the Anthropic auth field
// (ANTHROPIC_AUTH_TOKEN / ANTHROPIC_API_KEY), the Full URL switch (port of FullUrlToggle) and
// the preset's template values (port of useTemplateValues' inputs).
import type { ProviderPreset, ProviderType } from '../../../../../shared/types.ts';
import { useT } from '../../../i18n/index.ts';
import { Field, Switch } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import { Row } from '../shared.tsx';
import { API_TYPES } from './draft.ts';
import { localName } from '../../../presetNames.ts';

export function ApiFormatField({ value, onChange }: { value: ProviderType; onChange: (v: ProviderType) => void }) {
  const t = useT();
  return (
    <Field label={<label htmlFor="pv-format">{t('pv.fmt.label')}</label>} hint={t(`provider.protocol.${value}`)}>
      <select id="pv-format" className="select" value={value} onChange={(e) => onChange(e.target.value as ProviderType)}>
        {API_TYPES.map((x) => (
          <option key={x} value={x}>
            {t(`provider.protoName.${x}`)}
          </option>
        ))}
      </select>
    </Field>
  );
}

export function AuthField({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const t = useT();
  return (
    <Field label={<label htmlFor="pv-auth">{t('pv.auth.label')}</label>} hint={t('pv.auth.hint')}>
      <select id="pv-auth" className="select" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">{t('pv.auth.auto')}</option>
        <option value="bearer">{t('pv.auth.bearer')}</option>
        <option value="x-api-key">{t('pv.auth.key')}</option>
        <option value="both">{t('pv.auth.both')}</option>
      </select>
    </Field>
  );
}

export function FullUrlToggle({ checked, onChange, gemini }: { checked: boolean; onChange: (v: boolean) => void; gemini?: boolean }) {
  const t = useT();
  return (
    <Row label={t('pv.full.label')} desc={gemini ? t('pv.full.helpGemini') : t('pv.full.help')}>
      <Switch checked={checked} onChange={onChange} label={t('pv.full.label')} />
    </Row>
  );
}

export function TemplateFields({ preset, values, errors, onChange }: { preset: ProviderPreset; values: Record<string, string>; errors: Record<string, string | undefined>; onChange: (key: string, value: string) => void }) {
  const t = useT();
  const entries = Object.entries(preset.templateValues ?? {});
  if (!entries.length) return null;
  return (
    <div className="pv-tpl">
      <div className="pv-tpl-title">
        {t('pv.tpl.title')} · {localName(preset.vendorName ?? preset.name)}
      </div>
      <div className={cx('st-grid2', entries.length === 1 && 'one')}>
        {entries.map(([key, c]) => {
          const err = errors[`tpl.${key}`];
          return (
            <Field key={key} label={<label htmlFor={`pv-tpl-${key}`} className="pv-required">{c.label}</label>} hint={err ? <span className="st-err">{err}</span> : undefined}>
              <input
                id={`pv-tpl-${key}`}
                className={cx('input mono', err && 'invalid')}
                value={values[key] ?? ''}
                placeholder={c.placeholder ?? c.defaultValue ?? ''}
                spellCheck={false}
                autoCapitalize="off"
                autoComplete="off"
                aria-required
                onChange={(e) => onChange(key, e.target.value)}
              />
            </Field>
          );
        })}
      </div>
    </div>
  );
}
