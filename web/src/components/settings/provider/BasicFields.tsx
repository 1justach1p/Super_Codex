// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Name (with the icon button in front of it), notes and website (port of BasicFormFields).
import { useT } from '../../../i18n/index.ts';
import { Field } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import type { Draft, Errors } from './draft.ts';
import { ProviderIconBox } from './ProviderIcon.tsx';

export function BasicFields({ d, errors, placeholderName, onChange, onPickIcon }: { d: Draft; errors: Errors; placeholderName: string; onChange: (p: Partial<Draft>) => void; onPickIcon: () => void }) {
  const t = useT();
  return (
    <>
      <div className="st-grid2">
        <Field label={<label htmlFor="pv-name" className="pv-required">{t('pv.f.name')}</label>} hint={errors.name ? <span className="st-err">{errors.name}</span> : undefined}>
          <div className="pv-name-row">
            <button type="button" className="pv-icon-btn" onClick={onPickIcon} title={d.icon ? t('pv.f.iconChange') : t('pv.f.iconSelect')} aria-label={d.icon ? t('pv.f.iconChange') : t('pv.f.iconSelect')}>
              <ProviderIconBox icon={d.icon || undefined} name={d.name || placeholderName || '?'} color={d.color || undefined} exact={!!d.icon} />
            </button>
            <input id="pv-name" className={cx('input', errors.name && 'invalid')} value={d.name} placeholder={placeholderName || t('pv.f.namePh')} aria-required aria-invalid={!!errors.name} onChange={(e) => onChange({ name: e.target.value })} />
          </div>
        </Field>
        <Field label={<label htmlFor="pv-notes">{t('pv.f.notes')}</label>}>
          <input id="pv-notes" className="input" value={d.notes} placeholder={t('pv.f.notesPh')} onChange={(e) => onChange({ notes: e.target.value })} />
        </Field>
      </div>
      <Field label={<label htmlFor="pv-website">{t('pv.f.website')}</label>} hint={errors.website ? <span className="st-err">{errors.website}</span> : undefined}>
        <input id="pv-website" className={cx('input', errors.website && 'invalid')} value={d.website} placeholder={t('pv.f.websitePh')} type="url" inputMode="url" spellCheck={false} autoCapitalize="off" onChange={(e) => onChange({ website: e.target.value })} />
      </Field>
    </>
  );
}
