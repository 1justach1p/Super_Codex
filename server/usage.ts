import fs from 'node:fs';
import fsp from 'node:fs/promises';
import type { RateLimitInfo, UsageSummary } from '../shared/types.ts';
import { dataDir } from './paths.ts';
import type { Store } from './store.ts';
import { debounce, startOfDay, startOfWeek } from './util.ts';

interface UsageRecord {
  ts: number;
  provider: string;
  model: string;
  input: number;
  output: number;
  cached: number;
  cost: number;
}

/** Token / cost accounting behind the sidebar usage meter. */
export class UsageLog {
  private records: UsageRecord[] = [];
  private readonly store: Store;
  private official: { source: 'codex' | 'claude'; windows: RateLimitInfo[] } | undefined;
  private notify = debounce(() => this.store.bus.emit({ t: 'usage', usage: this.summary() }), 800);

  constructor(store: Store) {
    this.store = store;
  }

  private file(): string {
    return dataDir('usage.jsonl');
  }

  load(): void {
    const since = startOfWeek() - 7 * 86_400_000;
    try {
      for (const line of fs.readFileSync(this.file(), 'utf8').split('\n')) {
        if (!line) continue;
        try {
          const r = JSON.parse(line) as UsageRecord;
          if (r.ts >= since) this.records.push(r);
        } catch {
          /* skip */
        }
      }
    } catch {
      /* no usage yet */
    }
  }

  add(r: Omit<UsageRecord, 'ts'>): void {
    if (!r.input && !r.output) return;
    const rec = { ts: Date.now(), ...r };
    this.records.push(rec);
    void fsp.appendFile(this.file(), JSON.stringify(rec) + '\n').catch(() => {});
    this.notify();
  }

  /** Limits reported by an official account (Codex / Claude) take precedence over the local budget. */
  setOfficial(source: 'codex' | 'claude', windows: RateLimitInfo[]): void {
    this.official = windows.length ? { source, windows } : this.official?.source === source ? undefined : this.official;
    this.notify();
  }

  summary(): UsageSummary {
    const weekStart = startOfWeek();
    const dayStart = startOfDay();
    let weekTokens = 0;
    let weekCost = 0;
    const today = { tokens: 0, costUsd: 0 };
    const byModel = new Map<string, { model: string; provider: string; tokens: number; costUsd: number }>();
    for (const r of this.records) {
      if (r.ts < weekStart) continue;
      const tokens = r.input + r.output;
      weekTokens += tokens;
      weekCost += r.cost;
      if (r.ts >= dayStart) {
        today.tokens += tokens;
        today.costUsd += r.cost;
      }
      const key = `${r.provider}|${r.model}`;
      const m = byModel.get(key) ?? { model: r.model, provider: r.provider, tokens: 0, costUsd: 0 };
      m.tokens += tokens;
      m.costUsd += r.cost;
      byModel.set(key, m);
    }
    const budget = this.store.settings.usage;
    let weekPercent: number | null = null;
    let source: UsageSummary['source'] = 'none';
    let resetsAt: number | undefined;
    const weekly = this.official?.windows.find((w) => w.window === 'wk') ?? this.official?.windows[this.official.windows.length - 1];
    if (weekly) {
      weekPercent = Math.round(weekly.usedPercent);
      source = this.official!.source;
      resetsAt = weekly.resetsAt;
    } else if (budget.weeklyBudgetUsd > 0) {
      weekPercent = Math.min(100, Math.round((weekCost / budget.weeklyBudgetUsd) * 100));
      source = 'budget';
      resetsAt = weekStart + 7 * 86_400_000;
    } else if (budget.weeklyBudgetTokens > 0) {
      weekPercent = Math.min(100, Math.round((weekTokens / budget.weeklyBudgetTokens) * 100));
      source = 'budget';
      resetsAt = weekStart + 7 * 86_400_000;
    }
    return {
      weekStart,
      weekTokens,
      weekCostUsd: weekCost,
      weekPercent,
      source,
      resetsAt,
      windows: this.official?.windows,
      today,
      byModel: [...byModel.values()].sort((a, b) => b.tokens - a.tokens).slice(0, 20),
    };
  }
}
