// UI state shared by the provider list, the vendor picker and the editor: which view the
// Providers tab shows, the list's search query and the last connectivity check of each
// provider (kept in memory for the session only).
import { create } from 'zustand';
import type { CheckResult } from '../../../providerTools.ts';
import { useStore } from '../../../store.ts';

export type CheckState = { state: 'busy'; at: number } | { state: 'done'; at: number; result: CheckResult } | { state: 'error'; at: number; message: string };

interface ProviderUi {
  view: 'list' | 'picker' | 'link';
  /** The provider list's filter. Outlives the editor (which replaces Settings), not Settings itself. */
  query: string;
  checks: Record<string, CheckState>;
}

export const useProviderUi = create<ProviderUi>(() => ({ view: 'list', query: '', checks: {} }));

export function setProviderView(view: ProviderUi['view']): void {
  useProviderUi.setState({ view });
}

export function setProviderQuery(query: string): void {
  useProviderUi.setState({ query });
}

// Closing every dialog ends the search; going into the editor and back keeps it.
useStore.subscribe((s) => {
  if (!s.modal && useProviderUi.getState().query) setProviderQuery('');
});

export function setCheck(id: string, c: CheckState | null): void {
  useProviderUi.setState((s) => {
    const checks = { ...s.checks };
    if (c) checks[id] = c;
    else delete checks[id];
    return { checks };
  });
}
