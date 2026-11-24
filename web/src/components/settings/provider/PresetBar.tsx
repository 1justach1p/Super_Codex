// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Step 2's "preset bar" (port of ProviderPresetSelector's PresetBar + VersionSwitch): the
// chosen vendor, "Change" to go back to step 1, and the edition switch when the vendor has
// several protocol / plan / region editions.
import { SlidersHorizontal } from 'lucide-react';
import type { ProviderPreset } from '../../../../../shared/types.ts';
import { useT } from '../../../i18n/index.ts';
import { Button, Segmented } from '../../../ui.tsx';
import type { Dim } from './presetGroups.ts';
import { dimLabel, dimValue, editionLabel, editionLayout, editionShortLabel, presetDomain } from './presetGroups.ts';
import { ProviderIconBox } from './ProviderIcon.tsx';
import { localName } from '../../../presetNames.ts';

export function PresetBar({ preset, editions, onChange, onEdition }: { preset?: ProviderPreset; editions: ProviderPreset[]; onChange?: () => void; onEdition: (p: ProviderPreset) => void }) {
  const t = useT();
  const multi = editions.length > 1;
  const name = preset ? localName(multi ? (preset.vendorName ?? preset.name) : preset.name) : t('pv.bar.custom');
  const domain = preset ? presetDomain(preset) : '';
  return (
    <div className="pv-bar">
      <div className="pv-bar-top">
        {preset ? (
          <ProviderIconBox icon={preset.icon} name={localName(preset.vendorName ?? preset.name)} color={preset.iconColor} />
        ) : (
          <span className="pv-ibox" style={{ width: 32, height: 32, borderRadius: 9 }}>
            <SlidersHorizontal size={15} strokeWidth={1.7} />
          </span>
        )}
        <div className="grow pv-bar-main">
          <div className="pv-bar-name ellipsis" title={name}>
            {name}
          </div>
          {domain ? <div className="pv-bar-domain ellipsis">{domain}</div> : null}
        </div>
        {onChange ? (
          <Button size="sm" variant="ghost" onClick={onChange}>
            {t('pv.bar.change')}
          </Button>
        ) : null}
      </div>
      {preset && multi ? <EditionSwitch preset={preset} editions={editions} onEdition={onEdition} /> : null}
    </div>
  );
}

function EditionSwitch({ preset, editions, onEdition }: { preset: ProviderPreset; editions: ProviderPreset[]; onEdition: (p: ProviderPreset) => void }) {
  const t = useT();
  const layout = editionLayout(editions);
  const pick = (id: string) => {
    const next = editions.find((e) => e.id === id);
    if (next && next.id !== preset.id) onEdition(next);
  };
  // In a grid, switching one dimension keeps the others.
  const pickCell = (dim: Dim, value: string) => {
    const want = (e: ProviderPreset, d: Dim) => (d === dim ? value : dimValue(preset, d));
    const next = editions.find((e) => (['protocol', 'plan', 'region'] as Dim[]).every((d) => (dimValue(e, d) ?? '') === (want(e, d) ?? '')));
    if (next) pick(next.id);
  };
  const dimTitle = (d: Dim | null) => t(`pv.dim.${d ?? 'version'}`);
  if (layout.kind === 'grid')
    return (
      <div className="pv-ed">
        {layout.dims.map((dim) => (
          <div key={dim} className="pv-ed-row">
            <span className="pv-ed-label">{dimTitle(dim)}</span>
            <Segmented
              value={dimValue(preset, dim) ?? ''}
              onChange={(v) => pickCell(dim, v)}
              options={layout.values[dim].map((v) => {
                const sample = editions.find((e) => dimValue(e, dim) === v)!;
                return { value: v, label: dimLabel(sample, dim, t) };
              })}
            />
          </div>
        ))}
      </div>
    );
  if (layout.kind === 'single')
    return (
      <div className="pv-ed">
        <div className="pv-ed-row">
          <span className="pv-ed-label">{dimTitle(layout.dim)}</span>
          <Segmented value={preset.id} onChange={pick} options={editions.map((e) => ({ value: e.id, label: editionShortLabel(e, layout.dim, t) }))} />
        </div>
      </div>
    );
  return (
    <div className="pv-ed">
      <div className="pv-ed-row">
        <span className="pv-ed-label">{dimTitle(null)}</span>
        <select className="select pv-ed-select" value={preset.id} onChange={(e) => pick(e.target.value)} aria-label={dimTitle(null)}>
          {editions.map((e) => (
            <option key={e.id} value={e.id}>
              {editionLabel(e, t)}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}
