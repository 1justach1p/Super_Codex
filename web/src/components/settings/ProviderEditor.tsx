// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Step 2 of "Add provider" and the editor of a saved provider (port of ProviderForm, split
// into the components of ./provider/). Official-CLI and ACP providers keep their simple form.
import '../../i18n/providers.ts';
import '../../styles/providers.css';
import { BadgeCheck, ChevronRight, Plug, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { AcpAgentConfig, ModelInfo, Provider, ProviderPreset } from '../../../../shared/types.ts';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { providerTools } from '../../providerTools.ts';
import { reportError, run, toast, useStore } from '../../store.ts';
import { Button, Collapse, EmptyState, Field, IconButton, Modal, Segmented, Switch } from '../../ui.tsx';
import { cx, presetIdOf } from '../../util.ts';
import { ApiKeyField, apiKeyLink } from './provider/ApiKeyField.tsx';
import { BasicFields } from './provider/BasicFields.tsx';
import { CheckChip, runCheck } from './provider/CheckStatus.tsx';
import type { Draft, Errors } from './provider/draft.ts';
import { ACP_KEY_AGENTS, applyTemplate, canRunCli, endpointWarning, fromPreset, fromProvider, joinArgs, kindOf, MANAGED_OPTIONS, normUrl, proxyOverride, reseed, seedEdited, substitute, toPayload, toToolDraft, validate } from './provider/draft.ts';
import { EndpointField } from './provider/EndpointField.tsx';
import { EndpointSpeedTest } from './provider/EndpointSpeedTest.tsx';
import { FetchedModelPicker } from './provider/FetchedModelPicker.tsx';
import type { ModelSelection } from './provider/FetchedModelPicker.tsx';
import { HeadersEditor } from './provider/HeadersEditor.tsx';
import { IconPicker } from './provider/IconPicker.tsx';
import { JsonView } from './provider/JsonView.tsx';
import type { FetchState } from './provider/ModelsSection.tsx';
import { ModelsSection, parseTokens } from './provider/ModelsSection.tsx';
import { PresetBar } from './provider/PresetBar.tsx';
import { editionLabel, editionsOf, hostname } from './provider/presetGroups.ts';
import { ApiFormatField, AuthField, FullUrlToggle, TemplateFields } from './provider/ProtocolFields.tsx';
import { ProviderIconBox } from './provider/ProviderIcon.tsx';
import type { CheckState } from './provider/state.ts';
import { setProviderView } from './provider/state.ts';
import { UserAgentField } from './provider/UserAgentField.tsx';
import { hasProxyMask, proxyField } from './proxy.ts';
import { CommitInput, KeyValueRows, Row, errText, isLocalUrl, removeProviderLocal, upsertProvider, usePresets, useRuntimesOn } from './shared.tsx';
import { beneath, confirmOnTop, dropBeneath, patchBeneath, popModal, replaceModal } from './stack.ts';
import { localName } from '../../presetNames.ts';


const AGENTS: { id: AcpAgentConfig['agent']; label: string; command: string; args: string[] }[] = [
  { id: 'gemini', label: 'Gemini CLI', command: 'gemini', args: ['--acp'] },
  { id: 'kimi', label: 'Kimi CLI', command: 'kimi', args: ['acp'] },
  { id: 'opencode', label: 'opencode', command: 'opencode', args: ['acp'] },
  { id: 'qwen', label: 'Qwen Code', command: 'qwen', args: ['--acp'] },
  { id: 'copilot', label: 'GitHub Copilot CLI', command: 'copilot', args: ['--acp'] },
  { id: 'custom', label: '', command: '', args: [] },
];

const FIELD_IDS: Record<string, string> = { name: 'pv-name', website: 'pv-website', baseUrl: 'pv-base-url', command: 'pv-command', modelsUrl: 'pv-models-url', proxy: 'pv-proxy' };

type Sub = 'icon' | 'speed' | 'models' | null;

// ───────────────────────────── modal ─────────────────────────────

export function ProviderModal() {
  const modal = useStore((s) => s.modal);
  const top = modal?.type === 'provider' ? modal : undefined;
  const st = top ?? beneath('provider');
  if (!st) return null;
  return <ProviderEditor key={`${st.providerId ?? ''}|${st.presetId ?? ''}`} providerId={st.providerId} presetId={st.presetId} under={!top} />;
}

/** Back to step 1 (the vendor picker in Settings → Providers). */
function backToPicker(fromConfirm: boolean): void {
  setProviderView('picker');
  if (beneath('settings')) {
    patchBeneath('settings', { tab: 'providers' });
    if (fromConfirm) dropBeneath('provider');
    else popModal();
  } else if (fromConfirm) {
    dropBeneath('provider');
    // The confirmation closes itself after this returns; open Settings once it has.
    window.setTimeout(() => replaceModal({ type: 'settings', tab: 'providers' }), 0);
  } else replaceModal({ type: 'settings', tab: 'providers' });
}

function ProviderEditor({ providerId, presetId, under }: { providerId?: string; presetId?: string; under: boolean }) {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const isMobile = useStore((s) => s.isMobile);
  const locale = useStore((s) => s.locale);
  const runtimesOn = useRuntimesOn();
  const presets = usePresets();
  const [savedId, setSavedId] = useState(providerId);
  const [editionId, setEditionId] = useState(presetId);
  const orig = savedId ? providers.find((p) => p.id === savedId) : undefined;
  const origPreset = orig ? presetIdOf(orig) : undefined;
  const preset = presets?.find((p) => p.id === (editionId ?? origPreset));
  const editions = useMemo(() => (preset && presets && !savedId ? editionsOf(presets, preset) : preset ? [preset] : []), [preset, presets, savedId]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const base = useRef('');
  const [keyInput, setKeyInput] = useState('');
  const [clearKey, setClearKey] = useState(false);
  const [errors, setErrors] = useState<Errors>({});
  const [saving, setSaving] = useState(false);
  const [test, setTest] = useState<CheckState | null>(null);
  const [fetchSt, setFetchSt] = useState<FetchState>({ state: 'idle' });
  const [fetched, setFetched] = useState<ModelInfo[] | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [jsonOpen, setJsonOpen] = useState(false);
  // A collapsed JSON view unmounts. Keep unapplied edits here until Apply or Revert.
  const [pendingJson, setPendingJson] = useState<string | null>(null);
  const [sub, setSub] = useState<Sub>(null);
  // Bumped to drop the answer of a model listing / check that no longer describes the form.
  const fetchSeq = useRef(0);
  const testSeq = useRef(0);

  const isNew = !savedId;
  const snapshot = (d: Draft, o: Provider | undefined) => JSON.stringify([toPayload(d, o), d.templateValues, d.endpoints]);

  useEffect(() => {
    if (draft) return;
    let d: Draft | null = null;
    if (providerId) d = orig ? fromProvider(orig) : null;
    else if (!presetId) d = fromPreset(undefined);
    else if (presets) d = fromPreset(presets.find((p) => p.id === presetId));
    if (!d) return;
    base.current = snapshot(d, orig);
    setDraft(d);
  }, [draft, orig, presets, providerId, presetId]);

  const d = draft;
  const kind = d ? kindOf(d.type) : 'api';
  const dirty = !!d && (pendingJson !== null || snapshot(d, orig) !== base.current || !!keyInput.trim() || clearKey);
  const up = (p: Partial<Draft>) => setDraft((x) => (x ? { ...x, ...p } : x));
  const setOpt = (k: string, v: string) => setDraft((x) => (x ? { ...x, options: { ...x.options, [k]: v } } : x));
  const clearErr = (k: keyof Errors) => errors[k] && setErrors({ ...errors, [k]: undefined });
  const fallbackName = preset ? localName(preset.name) : hostname(d?.baseUrl);
  const local = isLocalUrl(d?.baseUrl) || preset?.category === 'local';

  const close = () => {
    if (saving || under || sub) return;
    if (!dirty) return popModal();
    confirmOnTop({ title: t('provider.discard.title'), message: t('provider.discard.message'), confirmLabel: t('provider.discard.confirm'), danger: true, onConfirm: () => dropBeneath('provider') });
  };

  const change = () => {
    if (!dirty) return backToPicker(false);
    confirmOnTop({ title: t('provider.discard.title'), message: t('provider.discard.message'), confirmLabel: t('provider.discard.confirm'), danger: true, onConfirm: () => backToPicker(true) });
  };

  const switchEdition = (next: ProviderPreset) => {
    if (!d) return;
    const go = () => {
      fetchSeq.current++;
      testSeq.current++;
      setDraft((x) => (x ? reseed(x, preset, next) : x));
      setEditionId(next.id);
      setPendingJson(null);
      setErrors({});
      setFetched(null);
      setFetchSt({ state: 'idle' });
      setTest(null);
    };
    if (pendingJson === null && !seedEdited(d, preset)) return go();
    confirmOnTop({ title: t('pv.switch.title', { version: editionLabel(next, t) }), message: t('pv.switch.message'), confirmLabel: t('pv.switch.confirm'), onConfirm: go });
  };

  const check = (x: Draft, fields?: (keyof Errors)[]): boolean => {
    if (pendingJson !== null) {
      setAdvanced(true);
      setJsonOpen(true);
      toast(t('pv.json.desc'), 'warn');
      window.setTimeout(() => document.getElementById('pv-json')?.focus(), 30);
      return false;
    }
    const e = validate(x, preset, t, isNew, orig);
    const first = fields ? fields.find((k) => e[k]) : (Object.keys(e)[0] as keyof Errors | undefined);
    if (!fields) setErrors(e);
    else if (first) setErrors({ ...errors, [first]: e[first] });
    if (first) {
      const id = first.startsWith('tpl.') ? `pv-tpl-${first.slice(4)}` : FIELD_IDS[first];
      if (first === 'proxy' || first === 'modelsUrl') setAdvanced(true);
      window.setTimeout(() => {
        const el = id ? document.getElementById(id) : null;
        el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
        el?.focus({ preventScroll: true });
      }, 30);
    }
    return !first;
  };

  /** Create or update the provider with what is on screen; returns the saved entry. Throws on failure. */
  const persist = async (x: Draft): Promise<Provider> => {
    // A new provider: what the preset filled in, so the fields the user emptied are cleared rather than refilled.
    const body = toPayload(x, orig, orig ? undefined : fromPreset(preset, x.templateValues));
    if (keyInput.trim()) body.apiKey = keyInput.trim();
    else if (clearKey) body.apiKey = '';
    let p: Provider;
    if (savedId) p = await api.updateProvider(savedId, body);
    else {
      const tv = preset?.templateValues ? Object.fromEntries(Object.keys(preset.templateValues).map((k) => [k, x.templateValues[k] ?? ''])) : undefined;
      p = await providerTools.createProvider({ ...body, ...(preset && !preset.id.startsWith('custom-') ? { presetId: preset.id } : {}), ...(tv ? { templateValues: tv } : {}) });
    }
    upsertProvider(p);
    setSavedId(p.id);
    setKeyInput('');
    setClearKey(false);
    base.current = snapshot(x, p);
    return p;
  };

  /** Problems that do not block saving (CC Switch's "save anyway" list). */
  const softIssues = (x: Draft): string[] => {
    const out: string[] = [];
    if (kindOf(x.type) === 'api' && !keyInput.trim() && (!orig?.hasKey || clearKey) && !local) out.push(t('pv.key.missing'));
    return out;
  };

  const save = async () => {
    if (saving || under || sub || !d || !check(d)) return;
    const commit = async (confirmed: boolean) => {
      const owner = useStore.getState().modal;
      if (owner?.type !== (confirmed ? 'confirm' : 'provider')) return;
      setSaving(true);
      try {
        const p = await persist(d);
        // An unrelated modal (possibly another provider editor) can have replaced ours.
        if (useStore.getState().modal !== owner) return;
        if (isNew) {
          toast(t('provider.created', { name: p.name }), 'success');
          setProviderView('list');
        }
        if (confirmed) dropBeneath('provider');
        else popModal();
      } catch (e) {
        reportError(e);
      } finally {
        setSaving(false);
      }
    };
    const issues = softIssues(d);
    if (issues.length) {
      confirmOnTop({
        title: t('pv.soft.title'),
        message: `${issues.map((s) => `• ${s}`).join('\n')}\n\n${t('pv.soft.hint')}`,
        confirmLabel: t('pv.soft.save'),
        onConfirm: () => commit(true),
      });
      return;
    }
    await commit(false);
  };

  const remove = () => {
    if (saving || under || sub || !savedId || !orig) return;
    const id = savedId;
    confirmOnTop({
      title: t('provider.delete.title', { name: orig.name }),
      message: t('provider.delete.message'),
      confirmLabel: t('common.delete'),
      danger: true,
      onConfirm: async () => {
        const owner = useStore.getState().modal;
        const ok = await run(() => api.deleteProvider(id));
        if (ok) {
          removeProviderLocal(id);
          if (useStore.getState().modal === owner) dropBeneath('provider');
        }
      },
    });
  };

  const runTest = async () => {
    if (!d || !check(d, ['baseUrl', 'proxy'])) return;
    const seq = ++testSeq.current;
    setTest({ state: 'busy', at: Date.now() });
    // Remember the result on the list only when it describes the saved settings.
    const r = await runCheck({ providerId: savedId, draft: toToolDraft(d, keyInput, orig, clearKey), model: d.defaultModel || d.models.find((m) => !m.hidden)?.id }, savedId && !dirty ? savedId : undefined);
    if (seq === testSeq.current) setTest(r);
  };

  const fetchModels = async () => {
    if (!d) return;
    if (!d.baseUrl.trim()) {
      setErrors({ ...errors, baseUrl: t('pv.m.needEndpoint') });
      document.getElementById('pv-base-url')?.focus();
      return;
    }
    if (!check(d, ['baseUrl', 'modelsUrl', 'proxy'])) return;
    const seq = ++fetchSeq.current;
    // From the picker (its refresh button) the answer only updates it; from the section it opens the picker.
    const fromPicker = sub === 'models';
    setFetchSt({ state: 'busy' });
    try {
      const list = await providerTools.listModels({ ...toToolDraft(d, keyInput, orig, clearKey), providerId: savedId, modelsUrl: d.modelsUrl.trim() });
      if (seq !== fetchSeq.current) return;
      setFetched(list);
      if (!list.length) return setFetchSt({ state: 'fail', text: t('pv.m.empty') });
      setFetchSt({ state: 'ok', text: t('pv.m.found', { count: list.length }) });
      // Never replace another dialog (icon, speed test) or reopen a picker the user closed meanwhile.
      if (!fromPicker) setSub((s) => s ?? 'models');
    } catch (err) {
      if (seq === fetchSeq.current) setFetchSt({ state: 'fail', text: t('pv.m.failed', { error: errText(err) }) });
    }
  };

  const applyModels = (s: ModelSelection) => {
    setSub(null);
    if (!d || !fetched || (!s.add.length && !s.remove.length)) return;
    const rm = new Set(s.remove);
    const kept = d.models.filter((m) => !rm.has(m.id));
    const adds = s.add.map((id) => {
      const m = fetched.find((x) => x.id === id)!;
      const { custom: _c, ...rest } = m;
      return rest;
    });
    const models = [...kept, ...adds];
    up({ models, defaultModel: models.some((m) => m.id === d.defaultModel) ? d.defaultModel : '' });
    setFetchSt({ state: 'ok', text: t('pv.m.updated', { added: s.add.length, removed: s.remove.length }) });
  };

  const toRuntimes = () => {
    if (beneath('settings')) {
      patchBeneath('settings', { tab: 'runtimes' });
      popModal();
    } else replaceModal({ type: 'settings', tab: 'runtimes' });
  };

  const candidates = useMemo(() => (preset?.endpointCandidates ?? []).map((u) => substitute(u, d?.templateValues ?? {}, preset)), [preset, d?.templateValues]);
  const alternatives = useMemo(() => new Set([...candidates, ...(orig?.endpoints ?? []).map((e) => e.url), ...(d?.endpoints ?? []), d?.baseUrl ?? ''].map(normUrl).filter(Boolean)).size, [candidates, orig?.endpoints, d?.endpoints, d?.baseUrl]);
  const keyLink = d ? apiKeyLink({ keyUrl: d.keyUrl, website: d.website, baseUrl: d.baseUrl, preset, presets }) : '';
  const titleName = isNew ? (preset ? localName(editions.length > 1 ? (preset.vendorName ?? preset.name) : preset.name) : '') : localName(orig?.name);
  const titleText = isNew ? (titleName ? t('provider.new', { name: titleName }) : t('provider.newCustom')) : orig?.name || t('provider.edit');
  const missing = !!providerId && !orig;
  const otherOptions = d ? Object.entries(d.options).filter(([k, v]) => !MANAGED_OPTIONS.includes(k) && v) : [];

  const footer = d ? (
    <>
      {!isNew ? (
        isMobile ? (
          <IconButton icon={Trash2} label={t('common.delete')} onClick={remove} disabled={saving} className="st-danger-icon" />
        ) : (
          <Button variant="ghost" icon={Trash2} className="st-danger-ghost" onClick={remove} disabled={saving}>
            {t('common.delete')}
          </Button>
        )
      ) : null}
      <div className="grow st-foot-status">{test ? <CheckChip c={test} detail={!isMobile} /> : null}</div>
      {kind === 'api' ? (
        <Button icon={Plug} onClick={() => void runTest()} disabled={test?.state === 'busy' || saving}>
          {isMobile ? t('provider.test.short') : t('provider.test')}
        </Button>
      ) : null}
      {isMobile ? null : <Button onClick={close} disabled={saving}>{t('common.cancel')}</Button>}
      <Button variant="primary" busy={saving} onClick={() => void save()}>
        {isNew ? t('common.add') : t('common.save')}
      </Button>
    </>
  ) : undefined;

  return (
    <>
      <Modal
        title={
          <span className="st-modal-title">
            {d ? <ProviderIconBox icon={d.icon || undefined} name={d.name || fallbackName || '?'} color={d.color || undefined} size={24} exact={!!d.icon} /> : null}
            <span className="ellipsis">{titleText}</span>
          </span>
        }
        onClose={close}
        width={720}
        className={cx('st-editor st-sheet pv-editor', (under || sub) && 'st-under')}
        dismissable={!under && !sub && !saving}
        footer={footer}
      >
        {!d ? (
          missing ? (
            <EmptyState title={t('provider.gone')} />
          ) : (
            <div className="st-form">
              <div className="st-skel-line" />
              <div className="st-skel-line" />
              <div className="st-skel-line short" />
            </div>
          )
        ) : (
          <div className="st-form pv-form" inert={saving || under || !!sub}>
            {isNew && kind === 'api' ? <PresetBar preset={preset} editions={editions} onChange={change} onEdition={switchEdition} /> : null}
            {preset?.description && isNew ? <p className="st-lead pv-lead">{preset.description[locale]}</p> : null}

            <BasicFields
              d={d}
              errors={errors}
              placeholderName={fallbackName}
              onChange={(p) => {
                up(p);
                if ('name' in p) clearErr('name');
                if ('website' in p) clearErr('website');
              }}
              onPickIcon={() => setSub('icon')}
            />

            {kind === 'api' ? (
              <>
                {preset?.templateValues && isNew ? (
                  <TemplateFields
                    preset={preset}
                    values={d.templateValues}
                    errors={errors}
                    onChange={(k, v) => {
                      setDraft((x) => (x ? applyTemplate(x, preset, k, v) : x));
                      clearErr(`tpl.${k}`);
                    }}
                  />
                ) : null}
                <ApiKeyField value={keyInput} onChange={setKeyInput} hasKey={!!orig?.hasKey} clearKey={clearKey} onClearKey={setClearKey} link={keyLink} local={local} />
                <EndpointField
                  value={d.baseUrl}
                  onChange={(v) => {
                    up({ baseUrl: v });
                    clearErr('baseUrl');
                  }}
                  type={d.type}
                  error={errors.baseUrl}
                  warning={endpointWarning(d, preset?.baseUrl ? substitute(preset.baseUrl, d.templateValues, preset) : '')}
                  alternatives={alternatives}
                  onManage={() => { if (check(d, ['proxy'])) setSub('speed'); }}
                />
                <div className={cx('st-grid2', d.type !== 'anthropic' && 'one')}>
                  <ApiFormatField value={d.type} onChange={(type) => up({ type, runner: canRunCli(type) ? d.runner : 'builtin' })} />
                  {d.type === 'anthropic' ? <AuthField value={d.options.anthropicAuth ?? ''} onChange={(v) => setOpt('anthropicAuth', v)} /> : null}
                </div>
                <div className="st-subcard">
                  <FullUrlToggle checked={d.options.fullUrl === 'on'} onChange={(on) => setOpt('fullUrl', on ? 'on' : '')} gemini={d.type === 'gemini'} />
                </div>
              </>
            ) : null}

            {kind === 'cli' ? (
              <div className="st-callout">
                <span className="st-callout-icon">
                  <BadgeCheck size={17} strokeWidth={1.7} />
                </span>
                <div className="grow">
                  <div className="st-callout-title">{t('provider.cli.title')}</div>
                  <div className="hint">{t('provider.cli.desc')}</div>
                </div>
                <Button size="sm" onClick={toRuntimes}>
                  {t('provider.cli.open')}
                  <ChevronRight size={13} strokeWidth={2} />
                </Button>
              </div>
            ) : null}

            {kind === 'acp' ? <AcpFields d={d} errors={errors} up={up} /> : null}
            {kind === 'acp' && ACP_KEY_AGENTS.includes(d.agent) ? (
              <div className="st-subcard st-acp-key">
                <div className="hint">{t(`provider.acp.key.${d.agent}`)}</div>
                <ApiKeyField value={keyInput} onChange={setKeyInput} hasKey={!!orig?.hasKey} clearKey={clearKey} onClearKey={setClearKey} link="" local />
                <Field label={t('provider.acp.baseUrl')} hint={errors.baseUrl ? <span className="st-err">{errors.baseUrl}</span> : t(`provider.acp.baseUrl.${d.agent}`)}>
                  <input
                    id="pv-base-url"
                    className={cx('input mono', errors.baseUrl && 'invalid')}
                    value={d.baseUrl}
                    placeholder={d.agent === 'qwen' ? 'https://dashscope.aliyuncs.com/compatible-mode/v1' : 'https://generativelanguage.googleapis.com'}
                    spellCheck={false}
                    autoCapitalize="off"
                    inputMode="url"
                    onChange={(e) => {
                      up({ baseUrl: e.target.value });
                      clearErr('baseUrl');
                    }}
                  />
                </Field>
              </div>
            ) : null}

            <Row label={t('provider.enabled')} desc={t('provider.enabled.desc')}>
              <Switch checked={d.enabled} onChange={(enabled) => up({ enabled })} label={t('provider.enabled')} />
            </Row>

            <ModelsSection
              models={d.models}
              defaultModel={d.defaultModel}
              onChange={(models, defaultModel) => up({ models, defaultModel })}
              allowAdd={kind !== 'cli'}
              canFetch={kind === 'api'}
              fetched={fetched}
              fetch={fetchSt}
              onFetch={() => void fetchModels()}
              onOpenPicker={() => setSub('models')}
              onDismissFetch={() => setFetchSt({ state: 'idle' })}
              hint={kind === 'api' ? t('pv.m.hint') : t('provider.models.cliHint')}
            />

            {/* ── advanced ── */}
            <div>
              <button type="button" className="st-disclosure" aria-expanded={advanced} onClick={() => setAdvanced(!advanced)}>
                <ChevronRight size={14} strokeWidth={2} className="st-chev" />
                {t('pv.adv.title')}
              </button>
              <Collapse open={advanced}>
                <div className="pv-adv">
                  {kind === 'api' ? (
                    <>
                      <HeadersEditor headers={d.headers} original={orig?.headers} onChange={(headers) => up({ headers })} />
                      <UserAgentField value={d.options.userAgent ?? ''} onChange={(v) => setOpt('userAgent', v)} />
                      <Field label={<label htmlFor="pv-models-url">{t('pv.m.modelsUrl')}</label>} hint={errors.modelsUrl ? <span className="st-err">{errors.modelsUrl}</span> : t('pv.m.modelsUrlDesc')}>
                        <input
                          id="pv-models-url"
                          className={cx('input mono', errors.modelsUrl && 'invalid')}
                          value={d.modelsUrl}
                          placeholder="https://api.example.com/v1/models"
                          type="url"
                          inputMode="url"
                          spellCheck={false}
                          autoCapitalize="off"
                          onChange={(e) => {
                            up({ modelsUrl: e.target.value });
                            clearErr('modelsUrl');
                          }}
                        />
                      </Field>
                      <div className="st-subcard pv-adv-rows">
                        {canRunCli(d.type) ? (
                          <Row
                            label={t('provider.runner')}
                            desc={
                              d.runner === 'cli' ? (
                                <>
                                  {t(d.type === 'anthropic' ? 'provider.runner.claudeDesc' : 'provider.runner.codexDesc')}
                                  {runtimesOn.includes(d.type === 'anthropic' ? 'claude-code' : 'codex') ? null : <span className="st-runner-on"> {t('provider.runner.switchesOn', { client: d.type === 'anthropic' ? 'Claude Code' : 'Codex CLI' })}</span>}
                                </>
                              ) : (
                                t('provider.runner.builtinDesc')
                              )
                            }
                          >
                            <Segmented
                              value={d.runner}
                              onChange={(runner) => up({ runner })}
                              options={[
                                { value: 'builtin', label: t('provider.runner.builtin') },
                                { value: 'cli', label: d.type === 'anthropic' ? 'Claude Code' : 'Codex CLI' },
                              ]}
                            />
                          </Row>
                        ) : null}
                        <Row label={t('provider.proxy')} desc={t(`provider.proxy.${d.proxyMode}Desc`)}>
                          <Segmented
                            value={d.proxyMode}
                            onChange={(proxyMode) => {
                              up({ proxyMode });
                              clearErr('proxy');
                            }}
                            options={[
                              { value: 'auto', label: t('provider.proxy.auto') },
                              { value: 'direct', label: t('provider.proxy.direct') },
                              { value: 'custom', label: t('provider.proxy.custom') },
                            ]}
                          />
                        </Row>
                        <Collapse open={d.proxyMode === 'custom'}>
                          <div className="st-pad-b">
                            <input
                              id="pv-proxy"
                              className={cx('input mono', errors.proxy && 'invalid')}
                              {...proxyField(d.proxyUrl)}
                              aria-invalid={!!errors.proxy}
                              spellCheck={false}
                              autoCapitalize="off"
                              aria-label={t('provider.proxy.custom')}
                              onChange={(e) => {
                                const stored = orig?.proxy ?? '';
                                up({ proxyUrl: e.target.value || (hasProxyMask(stored) ? stored : '') });
                                clearErr('proxy');
                              }}
                            />
                            {errors.proxy ? <div className="hint st-err">{errors.proxy}</div> : null}
                          </div>
                        </Collapse>
                        {d.type === 'gemini' ? (
                          <Row label={t('provider.opt.geminiApi')} desc={t('provider.opt.geminiApiDesc')}>
                            <Segmented
                              value={d.options.geminiApi ?? ''}
                              onChange={(v) => setOpt('geminiApi', v)}
                              options={[
                                { value: '', label: t('provider.opt.auto') },
                                { value: 'interactions', label: 'Interactions' },
                                { value: 'generate', label: 'generateContent' },
                              ]}
                            />
                          </Row>
                        ) : null}
                        {d.type === 'anthropic' ? (
                          <Row label={t('provider.opt.anthropicVersion')} desc={t('provider.opt.anthropicVersionDesc')}>
                            <CommitInput value={d.options.anthropicVersion ?? ''} placeholder="2023-06-01" mono onCommit={(v) => setOpt('anthropicVersion', v)} ariaLabel={t('provider.opt.anthropicVersion')} />
                          </Row>
                        ) : null}
                        <Row label={t('provider.opt.webSearch')} desc={t('provider.opt.webSearchDesc')}>
                          {/* Auto = the vendor's default (on where it is free, off where it is a paid add-on such as MiMo's). */}
                          <Segmented
                            value={d.options.webSearch === 'off' || d.options.webSearch === 'on' ? d.options.webSearch : 'auto'}
                            onChange={(v) => setOpt('webSearch', v === 'auto' ? '' : v)}
                            options={[
                              { value: 'auto', label: t('provider.opt.auto') },
                              { value: 'on', label: t('provider.opt.on') },
                              { value: 'off', label: t('provider.opt.off') },
                            ]}
                          />
                        </Row>
                        <Row label={t('provider.opt.maxOutput')} desc={t('provider.opt.maxOutputDesc')}>
                          <CommitInput value={d.options.maxOutput ?? ''} placeholder={t('provider.opt.auto')} type="number" inputMode="numeric" onCommit={(v) => setOpt('maxOutput', v.trim() ? String(parseTokens(v) ?? '') : '')} ariaLabel={t('provider.opt.maxOutput')} />
                        </Row>
                      </div>
                      {otherOptions.length ? (
                        <div className="hint">
                          {t('provider.opt.other')} <span className="mono">{otherOptions.map(([k, v]) => `${k}=${v}`).join(' · ')}</span>
                        </div>
                      ) : null}
                    </>
                  ) : null}
                  <div>
                    <button type="button" className="st-disclosure" aria-expanded={jsonOpen} onClick={() => setJsonOpen(!jsonOpen)}>
                      <ChevronRight size={14} strokeWidth={2} className="st-chev" />
                      {t('pv.json.title')}
                    </button>
                    <Collapse open={jsonOpen}>
                      <JsonView
                        draft={d}
                        pending={pendingJson}
                        onEdit={setPendingJson}
                        onApply={(next) => {
                          setDraft(next);
                          setErrors({});
                        }}
                      />
                    </Collapse>
                  </div>
                </div>
              </Collapse>
            </div>
          </div>
        )}
      </Modal>

      {d && sub === 'icon' ? <IconPicker icon={d.icon} color={d.color} name={d.name || fallbackName} onChange={(icon, color) => up({ icon, color })} onClose={() => setSub(null)} /> : null}
      {d && sub === 'speed' ? (
        <EndpointSpeedTest
          value={d.baseUrl}
          onChange={(baseUrl) => {
            up({ baseUrl });
            clearErr('baseUrl');
          }}
          candidates={candidates}
          provider={orig}
          draftEndpoints={d.endpoints}
          onDraftEndpoints={(endpoints) => up({ endpoints })}
          proxy={proxyOverride(d, orig)}
          onClose={() => setSub(null)}
        />
      ) : null}
      {d && sub === 'models' && fetched ? <FetchedModelPicker models={fetched} configured={d.models.map((m) => m.id)} fetching={fetchSt.state === 'busy'} onFetch={() => void fetchModels()} onApply={applyModels} onClose={() => setSub(null)} /> : null}
    </>
  );
}

function AcpFields({ d, errors, up }: { d: Draft; errors: Errors; up: (p: Partial<Draft>) => void }) {
  const t = useT();
  return (
    <>
      <div className="st-grid2">
        <Field label={t('provider.acp.agent')}>
          <select
            className="select"
            value={d.agent}
            onChange={(e) => {
              const agent = e.target.value as AcpAgentConfig['agent'];
              const prev = AGENTS.find((a) => a.id === d.agent);
              const next = AGENTS.find((a) => a.id === agent);
              // Swap in the new agent's command line unless the user wrote their own.
              const untouched = !d.command.trim() || (prev && d.command === prev.command && d.args === joinArgs(prev.args));
              up({ agent, ...(untouched && next && agent !== 'custom' ? { command: next.command, args: joinArgs(next.args) } : {}) });
            }}
          >
            {AGENTS.map((a) => (
              <option key={a.id} value={a.id}>
                {a.id === 'custom' ? t('provider.acp.custom') : a.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label={t('provider.acp.command')} hint={errors.command ? <span className="st-err">{errors.command}</span> : undefined}>
          <input id="pv-command" className={cx('input mono', errors.command && 'invalid')} value={d.command} placeholder="gemini" spellCheck={false} autoCapitalize="off" onChange={(e) => up({ command: e.target.value })} />
        </Field>
      </div>
      <Field label={t('provider.acp.args')} hint={t('provider.acp.argsHint')}>
        <input className="input mono" value={d.args} placeholder="--acp" spellCheck={false} autoCapitalize="off" onChange={(e) => up({ args: e.target.value })} />
      </Field>
      <Field label={t('provider.acp.env')}>
        <KeyValueRows value={d.acpEnv} onChange={(acpEnv) => up({ acpEnv })} keyPlaceholder="NAME" valuePlaceholder={t('provider.kv.value')} addLabel={t('provider.acp.addEnv')} />
      </Field>
    </>
  );
}

