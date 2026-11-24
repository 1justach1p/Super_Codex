// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// The provider's models: per-model rows (name, context window, efforts, capabilities,
// hidden), manual add, the default model, and CC Switch's fetch flow (ModelInputWithFetch +
// FetchedModelPicker) working on the unsaved draft.
import { ChevronRight, Download, Eye, EyeOff, Image, ListChecks, Plus, X, Zap } from 'lucide-react';
import { useState } from 'react';
import type { CSSProperties } from 'react';
import type { ModelInfo } from '../../../../../shared/types.ts';
import { effortLabel } from '../../../i18n/core.ts';
import { useT } from '../../../i18n/index.ts';
import { Button, Collapse, Field, IconButton, Switch } from '../../../ui.tsx';
import { compact, cx, modelLabel } from '../../../util.ts';
import { ChipsInput, CommitInput, Row, Section, StatusIcon } from '../shared.tsx';

export function parseTokens(v: string): number | undefined {
  const m = v.trim().toLowerCase().replace(/[\s,_]/g, '').match(/^(\d+(?:\.\d+)?)([km]?)$/);
  if (!m) return undefined;
  const n = Number(m[1]) * (m[2] === 'k' ? 1000 : m[2] === 'm' ? 1_000_000 : 1);
  return n > 0 ? Math.round(n) : undefined;
}

export type FetchState = { state: 'idle' } | { state: 'busy' } | { state: 'ok'; text: string } | { state: 'fail'; text: string };

export function ModelsSection(props: {
  models: ModelInfo[];
  defaultModel: string;
  onChange: (models: ModelInfo[], defaultModel: string) => void;
  allowAdd: boolean;
  /** API providers: fetch from the draft's endpoint. */
  canFetch: boolean;
  fetched: ModelInfo[] | null;
  fetch: FetchState;
  onFetch: () => void;
  onOpenPicker: () => void;
  onDismissFetch: () => void;
  hint: string;
}) {
  const t = useT();
  const { models, defaultModel } = props;
  const busy = props.fetch.state === 'busy';
  const setModels = (next: ModelInfo[]) => props.onChange(next, next.some((m) => m.id === defaultModel) ? defaultModel : '');
  return (
    <Section
      title={t('provider.models')}
      hint={props.hint}
      actions={
        props.canFetch ? (
          <Button size="sm" icon={props.fetched?.length ? ListChecks : Download} busy={busy} onClick={props.fetched?.length ? props.onOpenPicker : props.onFetch}>
            {busy ? t('pv.m.fetching') : props.fetched?.length ? t('pv.m.select') : t('pv.m.fetch')}
          </Button>
        ) : null
      }
    >
      <Collapse open={props.fetch.state === 'ok' || props.fetch.state === 'fail'}>
        <div className={cx('st-banner', props.fetch.state === 'ok' ? 'ok' : 'fail')}>
          <StatusIcon state={props.fetch.state === 'ok' ? 'ok' : 'fail'} />
          <span className="grow st-banner-text">{'text' in props.fetch ? props.fetch.text : ''}</span>
          <IconButton size="sm" icon={X} label={t('common.close')} onClick={props.onDismissFetch} />
        </div>
      </Collapse>
      <ModelsEditor models={models} onChange={setModels} allowAdd={props.allowAdd} />
      {models.length ? (
        <Row label={t('provider.defaultModel')} desc={t('provider.defaultModel.desc')}>
          <select className="select" value={defaultModel} onChange={(e) => props.onChange(models, e.target.value)} aria-label={t('provider.defaultModel')}>
            <option value="">{t('provider.defaultModel.auto')}</option>
            {models
              .filter((m) => !m.hidden || m.id === defaultModel)
              .map((m) => (
                <option key={m.id} value={m.id}>
                  {modelLabel(m)}
                </option>
              ))}
          </select>
        </Row>
      ) : null}
    </Section>
  );
}

function ModelsEditor({ models, onChange, allowAdd }: { models: ModelInfo[]; onChange: (m: ModelInfo[]) => void; allowAdd: boolean }) {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  const [newId, setNewId] = useState('');
  const patch = (id: string, p: Partial<ModelInfo>) => onChange(models.map((m) => (m.id === id ? { ...m, ...p } : m)));
  const add = () => {
    const id = newId.trim();
    if (!id) return;
    setNewId('');
    setOpen(id);
    if (!models.some((m) => m.id === id)) onChange([...models, { id, custom: true }]);
  };
  return (
    <div className="st-models">
      {models.length === 0 ? <div className="st-models-empty">{t('provider.models.empty')}</div> : null}
      {models.map((m, i) => (
        <ModelRow key={m.id} m={m} i={i} open={open === m.id} onToggle={() => setOpen(open === m.id ? null : m.id)} onPatch={(p) => patch(m.id, p)} onRemove={() => onChange(models.filter((x) => x.id !== m.id))} />
      ))}
      {allowAdd ? (
        <div className="st-models-add">
          <input
            className="input mono"
            value={newId}
            placeholder={t('provider.models.addPlaceholder')}
            spellCheck={false}
            autoCapitalize="off"
            aria-label={t('provider.models.addPlaceholder')}
            onChange={(e) => setNewId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                add();
              }
            }}
          />
          <Button size="sm" icon={Plus} disabled={!newId.trim()} onClick={add}>
            {t('common.add')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

function ModelRow({ m, i, open, onToggle, onPatch, onRemove }: { m: ModelInfo; i: number; open: boolean; onToggle: () => void; onPatch: (p: Partial<ModelInfo>) => void; onRemove: () => void }) {
  const t = useT();
  const efforts = m.efforts ?? [];
  const range = efforts.length === 0 ? '' : efforts.length === 1 ? effortLabel(efforts[0]) : `${effortLabel(efforts[0])} – ${effortLabel(efforts[efforts.length - 1])}`;
  return (
    <div className={cx('st-model', open && 'open', m.hidden && 'is-hidden')} style={{ '--i': Math.min(i, 14) } as CSSProperties}>
      <div
        className="st-model-head"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={onToggle}
        onKeyDown={(e) => {
          if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) {
            e.preventDefault();
            onToggle();
          }
        }}
      >
        <ChevronRight size={13} strokeWidth={2} className="st-chev" />
        <span className="st-model-id mono ellipsis">{m.id}</span>
        {m.name && m.name !== m.id ? <span className="st-model-name ellipsis">{m.name}</span> : null}
        <span className="grow" />
        <span className="st-model-tags">
          {m.contextWindow ? <span className="badge tnum">{compact(m.contextWindow)}</span> : null}
          {range ? <span className="badge">{range}</span> : null}
          {m.vision ? <Image size={13} strokeWidth={1.8} aria-label={t('provider.model.vision')} /> : null}
          {m.fast ? <Zap size={13} strokeWidth={1.8} aria-label={t('provider.model.fast')} /> : null}
        </span>
        <span className="st-stop" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
          <IconButton size="sm" icon={m.hidden ? EyeOff : Eye} label={m.hidden ? t('provider.model.show') : t('provider.model.hide')} onClick={() => onPatch({ hidden: !m.hidden })} />
          <IconButton size="sm" icon={X} label={t('common.remove')} onClick={onRemove} />
        </span>
      </div>
      <Collapse open={open}>
        <div className="st-model-body">
          <div className="st-grid2">
            <Field label={t('provider.model.name')}>
              <input className="input" value={m.name ?? ''} placeholder={m.id} onChange={(e) => onPatch({ name: e.target.value || undefined })} />
            </Field>
            <Field label={t('provider.model.context')}>
              <CommitInput value={m.contextWindow ? String(m.contextWindow) : ''} placeholder="200k" type="number" inputMode="numeric" onCommit={(v) => onPatch({ contextWindow: parseTokens(v) })} ariaLabel={t('provider.model.context')} />
            </Field>
          </div>
          <div className="st-grid2 wide-first">
            <Field label={t('provider.model.efforts')} hint={t('provider.model.effortsHint')}>
              <ChipsInput value={efforts} onChange={(next) => onPatch({ efforts: next.length ? next : undefined, defaultEffort: m.defaultEffort && next.includes(m.defaultEffort) ? m.defaultEffort : undefined })} placeholder="low, medium, high" ariaLabel={t('provider.model.efforts')} />
            </Field>
            <Field label={t('provider.model.defaultEffort')}>
              <select className="select" value={m.defaultEffort ?? ''} disabled={!efforts.length} onChange={(e) => onPatch({ defaultEffort: e.target.value || undefined })} aria-label={t('provider.model.defaultEffort')}>
                <option value="">{t('provider.defaultModel.auto')}</option>
                {efforts.map((x) => (
                  <option key={x} value={x}>
                    {effortLabel(x)}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="st-flags">
            <label className="st-flag">
              <Switch checked={!!m.vision} onChange={(vision) => onPatch({ vision })} label={t('provider.model.vision')} />
              <span>{t('provider.model.vision')}</span>
            </label>
            <label className="st-flag">
              <Switch checked={!!m.fast} onChange={(fast) => onPatch({ fast })} label={t('provider.model.fast')} />
              <span>{t('provider.model.fast')}</span>
            </label>
            <label className="st-flag">
              <Switch checked={!!m.hidden} onChange={(hidden) => onPatch({ hidden })} label={t('provider.model.hidden')} />
              <span>{t('provider.model.hidden')}</span>
            </label>
          </div>
        </div>
      </Collapse>
    </div>
  );
}
