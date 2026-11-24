// UI state shared by the provider list, the vendor picker and the editor: which view the
// Providers tab shows, and the last connectivity check of each provider (kept in memory for
// the session only).
import { create } from 'zustand';
import type { CheckResult } from '../../../providerTools.ts';

export type CheckState = { state: 'busy'; at: number } | { state: 'done'; at: number; result: CheckResult } | { state: 'error'; at: number; message: string };

interface ProviderUi {
  view: 'list' | 'picker' | 'link';
  checks: Record<string, CheckState>;
}

export const useProviderUi = create<ProviderUi>(() => ({ view: 'list', checks: {} }));

export function setProviderView(view: ProviderUi['view']): void {
  useProviderUi.setState({ view });
}

export function setCheck(id: string, c: CheckState | null): void {
  useProviderUi.setState((s) => {
    const checks = { ...s.checks };
    if (c) checks[id] = c;
    else delete checks[id];
    return { checks };
  });
}
