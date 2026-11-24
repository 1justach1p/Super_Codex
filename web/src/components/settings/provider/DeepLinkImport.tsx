// Adapted from CC Switch (https://github.com/farion1231/cc-switch), MIT License, © 2025 Jason Young.
//
// Import from a `ccswitch://v1/import?resource=provider&…` link (port of DeepLinkImportDialog,
// provider part): paste → server-side parse → review (name, app, protocol, endpoints, masked
// key, models, warnings) → import; the editor of the new provider opens next for review.
import { ArrowLeft, CircleAlert, Link2, TriangleAlert } from 'lucide-react';
import { useState } from 'react';
import { useT } from '../../../i18n/index.ts';
import type { DeepLinkPreview } from '../../../providerTools.ts';
import { providerTools } from '../../../providerTools.ts';
import { toast } from '../../../store.ts';
import { Button, IconButton } from '../../../ui.tsx';
import { cx } from '../../../util.ts';
import { Pane, TypeBadge, errText, upsertProvider } from '../shared.tsx';
import { pushModal } from '../stack.ts';
import { ProviderIconBox } from './ProviderIcon.tsx';

/** `NAME=value` / `Name: value` lines of what a link will write. */
function Pairs({ map, sep }: { map: Record<string, string>; sep: string }) {
  return (
    <>
      {Object.entries(map).map(([k, v]) => (
        <div key={k} className="pv-dl-ep">
          <span className="mono ellipsis" title={`${k}${sep}${v}`}>
            {k}
            {sep}
            {v}
          </span>
        </div>
      ))}
    </>
  );
}

const APP_LABEL: Record<string, string> = { claude: 'Claude Code', 'claude-desktop': 'Claude Desktop', codex: 'Codex', gemini: 'Gemini CLI', opencode: 'OpenCode', openclaw: 'OpenClaw', hermes: 'Hermes', kimi: 'Kimi CLI', pi: 'Pi', grokbuild: 'Grok Build', copilot: 'GitHub Copilot' };

export function DeepLinkImport({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const t = useT();
  const [url, setUrl] = useState('');
  const [preview, setPreview] = useState<DeepLinkPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'parse' | 'import' | null>(null);

  const parse = async () => {
    const link = url.trim();
    if (!/^ccswitch:\/\//i.test(link)) {
      setError(t('pv.dl.notLink'));
      return;
    }
    setBusy('parse');
    setError(null);
    try {
      setPreview(await providerTools.parseDeepLink(link));
    } catch (e) {
      setError(t('pv.dl.parseError', { error: errText(e) }));
    } finally {
      setBusy(null);
    }
  };

  const doImport = async () => {
    setBusy('import');
    setError(null);
    try {
      const p = await providerTools.importDeepLink(url.trim());
      upsertProvider(p);
      toast(t('pv.dl.success', { name: p.name }), 'success');
      onDone();
      pushModal({ type: 'provider', providerId: p.id });
    } catch (e) {
      setError(t('pv.dl.importError', { error: errText(e) }));
    } finally {
      setBusy(null);
    }
  };

  const endpoints = preview ? [preview.baseUrl, ...(preview.endpoints ?? []).filter((e) => e !== preview.baseUrl)] : [];
  const models = preview ? [...new Set([...(preview.model ? [preview.model] : []), ...(preview.models ?? [])])] : [];

  return (
    <Pane title={preview ? t('pv.dl.confirm') : t('pv.dl.title')} desc={preview ? t('pv.dl.warning') : t('pv.dl.desc')} back={<IconButton icon={ArrowLeft} label={t('common.back')} onClick={preview ? () => setPreview(null) : onBack} className="st-back" />}>
      {!preview ? (
        <div key="input" className="pv-dl pv-fade">
          <label className="field">
            <span className="field-label">{t('pv.dl.link')}</span>
            <textarea
              className={cx('textarea mono pv-dl-input', error && 'invalid')}
              rows={4}
              value={url}
              placeholder="ccswitch://v1/import?resource=provider&app=claude&name=…"
              spellCheck={false}
              autoCapitalize="off"
              autoCorrect="off"
              autoFocus
              onChange={(e) => {
                setUrl(e.target.value);
                if (error) setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  void parse();
                }
              }}
            />
          </label>
          {error ? (
            <div className="st-error">
              <CircleAlert size={14} strokeWidth={1.9} />
              <span>{error}</span>
            </div>
          ) : null}
          <div className="st-actions-row">
            <Button variant="primary" icon={Link2} busy={busy === 'parse'} disabled={!url.trim()} onClick={() => void parse()}>
              {t('pv.dl.preview')}
            </Button>
          </div>
        </div>
      ) : (
        <div key="preview" className="pv-dl pv-fade">
          <div className="pv-dl-card">
            <div className="pv-dl-head">
              <ProviderIconBox icon={preview.icon} name={preview.name} size={38} />
              <div className="grow">
                <div className="pv-dl-name">{preview.name}</div>
                <div className="pv-dl-sub">
                  <TypeBadge type={preview.type} />
                  <span className="badge">{APP_LABEL[preview.app] ?? preview.app}</span>
                </div>
              </div>
            </div>
            <dl className="pv-dl-grid">
              <dt>{t('pv.dl.app')}</dt>
              <dd>{APP_LABEL[preview.app] ?? preview.app}</dd>
              <dt>{t('pv.dl.apiFormat')}</dt>
              <dd>{t(`provider.protoName.${preview.type}`)}</dd>
              <dt>{t('pv.dl.endpoint')}</dt>
              <dd>
                {endpoints.map((e, i) => (
                  <div key={e} className="pv-dl-ep">
                    <span className="mono ellipsis">{e}</span>
                    {i === 0 && endpoints.length > 1 ? <span className="badge blue">{t('pv.dl.primary')}</span> : null}
                  </div>
                ))}
              </dd>
              <dt>{t('pv.dl.apiKey')}</dt>
              <dd>
                <span className="mono">{preview.hasKey ? (preview.keyPreview ?? '••••') : t('pv.dl.noKey')}</span>
                {preview.hasKey ? <div className="hint">{t('pv.dl.keyNote')}</div> : null}
              </dd>
              {models.length ? (
                <>
                  <dt>{models.length > 1 ? t('pv.dl.models') : t('pv.dl.model')}</dt>
                  <dd className="st-chiprow">
                    {models.map((m) => (
                      <span key={m} className="st-chip static mono">
                        {m}
                      </span>
                    ))}
                  </dd>
                </>
              ) : null}
              {preview.website ? (
                <>
                  <dt>{t('pv.dl.homepage')}</dt>
                  <dd className="mono ellipsis">{preview.website}</dd>
                </>
              ) : null}
              {preview.notes ? (
                <>
                  <dt>{t('pv.dl.notes')}</dt>
                  <dd>{preview.notes}</dd>
                </>
              ) : null}
              {/* Everything the import writes besides the fields above (secret header values arrive masked). */}
              {preview.env && Object.keys(preview.env).length ? (
                <>
                  <dt>{t('pv.dl.env')}</dt>
                  <dd>
                    <Pairs map={preview.env} sep="=" />
                  </dd>
                </>
              ) : null}
              {preview.headers && Object.keys(preview.headers).length ? (
                <>
                  <dt>{t('pv.dl.headers')}</dt>
                  <dd>
                    <Pairs map={preview.headers} sep=": " />
                  </dd>
                </>
              ) : null}
            </dl>
          </div>
          {preview.warnings.length ? (
            <div className="pv-dl-warn">
              <div className="pv-dl-warn-title">
                <TriangleAlert size={14} strokeWidth={1.9} />
                {t('pv.dl.warnings')}
              </div>
              <ul>
                {preview.warnings.map((w) => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {error ? (
            <div className="st-error">
              <CircleAlert size={14} strokeWidth={1.9} />
              <span>{error}</span>
            </div>
          ) : null}
          <div className="st-actions-row">
            <Button onClick={() => setPreview(null)}>{t('pv.dl.back')}</Button>
            <Button variant="primary" busy={busy === 'import'} onClick={() => void doImport()}>
              {t('pv.dl.import')}
            </Button>
          </div>
        </div>
      )}
    </Pane>
  );
}
