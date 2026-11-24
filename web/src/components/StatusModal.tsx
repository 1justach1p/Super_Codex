import type { Thread, Workspace } from '../../../shared/types.ts';
import { effortLabel, permLabel } from '../i18n/core.ts';
import { useT } from '../i18n/index.ts';
import { useProviderHints, useStore } from '../store.ts';
import { Modal } from '../ui.tsx';
import { compact, modelLabel, providerName } from '../util.ts';

// Codex's /status: how this conversation is set up and what it has used, in one place.

export function StatusModal({ thread, workspace, onClose }: { thread: Thread; workspace: Workspace; onClose: () => void }) {
  const t = useT();
  const providers = useStore((s) => s.providers);
  const hints = useProviderHints();
  const provider = thread.model ? providers.find((p) => p.id === thread.model!.providerId) : undefined;
  const model = provider?.models.find((m) => m.id === thread.model?.modelId);
  const st = thread.stats;
  const ctx = st.contextWindow > 0 ? `${compact(st.contextTokens)} / ${compact(st.contextWindow)} (${Math.round((st.contextTokens / st.contextWindow) * 100)}%)` : st.contextTokens ? compact(st.contextTokens) : '–';
  const rows: [string, string][] = [
    [t('status.model'), thread.model ? `${model ? modelLabel(model) : thread.model.modelId}${provider ? ` · ${providerName(provider, hints)}` : ''}` : t('status.none')],
    [t('status.effort'), effortLabel(thread.effort) || t('status.default')],
    [t('status.permission'), permLabel(thread.permissionMode)],
    [t('status.modes'), [thread.fast ? t('status.fast') : '', thread.planMode ? t('status.plan') : ''].filter(Boolean).join(' · ') || '–'],
    [t('status.workspace'), workspace.path],
    [t('status.context'), ctx],
    [t('status.tokens'), t('status.tokensValue', { input: compact(st.inputTokens), cached: compact(st.cachedTokens), output: compact(st.outputTokens) })],
    ...(st.costUsd > 0 ? ([[t('status.cost'), `$${st.costUsd.toFixed(st.costUsd < 1 ? 3 : 2)}`]] as [string, string][]) : []),
    [t('status.turns'), String(st.turns)],
    ...(thread.goal ? ([[t('status.goal'), `${t(`goal.status.${thread.goal.status}`)} · ${thread.goal.objective}`]] as [string, string][]) : []),
    [t('status.id'), thread.id],
  ];
  return (
    <Modal title={t('status.title')} onClose={onClose} width={520}>
      <dl className="status-grid">
        {rows.map(([k, v]) => (
          <div key={k} className="status-row">
            <dt>{k}</dt>
            <dd className={k === t('status.workspace') || k === t('status.id') ? 'mono' : undefined}>{v}</dd>
          </div>
        ))}
      </dl>
    </Modal>
  );
}
