import { Gauge } from 'lucide-react';
import { useEffect } from 'react';
import type { CSSProperties } from 'react';
import { api } from '../../api.ts';
import { useT } from '../../i18n/index.ts';
import { actions, useStore } from '../../store.ts';
import { EmptyState, useNow } from '../../ui.tsx';
import { compact, cx, money } from '../../util.ts';
import { ChatGptUsageLink } from '../ChatGptUsageLink.tsx';
import { LimitRow } from './Runtimes.tsx';
import { CommitInput, Meter, Pane, Row, Section, fullNumber, relative } from './shared.tsx';

export function UsageTab() {
  const t = useT();
  const usage = useStore((s) => s.usage);
  const settings = useStore((s) => s.settings);
  const hasChatGptPlan = useStore((s) => s.providers.some((p) => p.officialAccount === 'chatgpt'));
  const isMobile = useStore((s) => s.isMobile);
  const now = useNow(60_000);
  useEffect(() => {
    api.usage().then(
      (u) => useStore.setState({ usage: u }),
      () => {},
    );
  }, []);

  if (!usage || !settings) {
    return (
      <Pane title={t('settings.tab.usage')}>
        <div className="st-tiles">
          {[0, 1, 2].map((i) => (
            <div key={i} className="st-tile-stat st-skel" />
          ))}
        </div>
      </Pane>
    );
  }

  const budget = settings.usage;
  const setBudget = (p: Partial<typeof budget>) => void actions.updateSettings({ usage: { ...budget, ...p } });
  const pct = usage.weekPercent;
  const sourceText = t(`usage.source.${usage.source}`);
  const models = [...usage.byModel].sort((a, b) => b.tokens - a.tokens);
  const maxTokens = Math.max(1, ...models.map((m) => m.tokens));

  return (
    <Pane title={t('settings.tab.usage')} desc={t('usage.desc')} actions={hasChatGptPlan ? <ChatGptUsageLink className="st-link sm" /> : undefined}>
      <div className="st-tiles">
        <div className="st-tile-stat" style={{ '--i': 0 } as CSSProperties}>
          <div className="st-stat-label">{t('usage.week')}</div>
          <div className="st-stat-value tnum" title={fullNumber(usage.weekTokens)}>
            {compact(usage.weekTokens)}
            <span className="st-stat-unit">{t('usage.tokens')}</span>
          </div>
          <div className="st-stat-sub tnum">{t('usage.cost', { cost: money(usage.weekCostUsd) })}</div>
        </div>
        <div className="st-tile-stat" style={{ '--i': 1 } as CSSProperties}>
          <div className="st-stat-label">{t('usage.today')}</div>
          <div className="st-stat-value tnum" title={fullNumber(usage.today.tokens)}>
            {compact(usage.today.tokens)}
            <span className="st-stat-unit">{t('usage.tokens')}</span>
          </div>
          <div className="st-stat-sub tnum">{t('usage.cost', { cost: money(usage.today.costUsd) })}</div>
        </div>
        <div className={cx('st-tile-stat', 'st-tile-week')} style={{ '--i': 2 } as CSSProperties}>
          <div className="st-stat-label">{t('usage.weekly')}</div>
          <div className="st-stat-value tnum">{pct === null ? '—' : t('usage.pct', { n: Math.round(pct) })}</div>
          {pct !== null ? <Meter percent={pct} /> : null}
          <div className="st-stat-sub">
            {sourceText}
            {usage.resetsAt ? ` · ${t('usage.resets', { when: relative(usage.resetsAt, now) })}` : ''}
          </div>
        </div>
      </div>

      {usage.windows?.length ? (
        <Section title={t('usage.windows')} hint={t('usage.windowsHint')}>
          <div className="st-card st-limits">
            {usage.windows.map((w) => (
              <LimitRow key={w.window + (w.label ?? '')} rl={w} />
            ))}
          </div>
        </Section>
      ) : null}

      <Section title={t('usage.byModel')} hint={t('usage.byModelHint')}>
        {models.length === 0 ? (
          <EmptyState icon={Gauge} text={t('usage.noData')} />
        ) : (
          <div className="st-table" role="table">
            <div className="st-tr st-th" role="row">
              <span role="columnheader">{t('usage.col.model')}</span>
              {isMobile ? null : <span role="columnheader">{t('usage.col.provider')}</span>}
              <span role="columnheader" className="num">
                {t('usage.col.tokens')}
              </span>
              <span role="columnheader" className="num">
                {t('usage.col.cost')}
              </span>
            </div>
            {models.map((m, i) => (
              <div key={`${m.provider}/${m.model}`} className="st-tr" role="row" style={{ '--i': Math.min(i, 14) } as CSSProperties}>
                <span role="cell" className="st-td-model">
                  <span className="mono ellipsis">{m.model}</span>
                  {isMobile ? <span className="dimmer ellipsis st-td-sub">{m.provider}</span> : null}
                  <span className="st-share" style={{ transform: `scaleX(${m.tokens / maxTokens})` }} />
                </span>
                {isMobile ? null : (
                  <span role="cell" className="dim ellipsis">
                    {m.provider}
                  </span>
                )}
                <span role="cell" className="num tnum" title={fullNumber(m.tokens)}>
                  {compact(m.tokens)}
                </span>
                <span role="cell" className="num tnum dim">
                  {money(m.costUsd)}
                </span>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section title={t('usage.budget')} hint={t('usage.budgetHint')} card>
        <Row label={t('usage.budgetUsd')} desc={t('usage.budgetUsdDesc')}>
          <div className="st-affix">
            <span>$</span>
            <CommitInput value={budget.weeklyBudgetUsd ? String(budget.weeklyBudgetUsd) : ''} placeholder="0" type="number" inputMode="decimal" className="tnum" ariaLabel={t('usage.budgetUsd')} onCommit={(v) => setBudget({ weeklyBudgetUsd: Math.max(0, Number(v.replace(',', '.')) || 0) })} />
          </div>
        </Row>
        <Row label={t('usage.budgetTokens')} desc={t('usage.budgetTokensDesc')}>
          <CommitInput
            value={budget.weeklyBudgetTokens ? String(budget.weeklyBudgetTokens) : ''}
            placeholder="0"
            type="number"
            inputMode="numeric"
            className="tnum st-num-input"
            ariaLabel={t('usage.budgetTokens')}
            onCommit={(v) => {
              const m = v.trim().toLowerCase().replace(/[\s,_]/g, '').match(/^(\d+(?:\.\d+)?)([km]?)$/);
              const n = m ? Number(m[1]) * (m[2] === 'k' ? 1e3 : m[2] === 'm' ? 1e6 : 1) : 0;
              setBudget({ weeklyBudgetTokens: Math.max(0, Math.round(n)) });
            }}
          />
        </Row>
      </Section>
    </Pane>
  );
}
