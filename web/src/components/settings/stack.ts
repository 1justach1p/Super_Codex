import type { ModalState } from '../../store.ts';
import { actions, useStore } from '../../store.ts';

// The app has one `modal` slot, but the settings dialogs nest: Settings → provider editor →
// confirmation. This keeps what is underneath mounted (so scroll position, the selected tab
// and unsaved form state survive) and brings it back when the dialog on top closes.

type Open = NonNullable<ModalState>;

let stack: Open[] = [];
/** Number of store notifications to attribute to our own `set` calls. */
let own = 0;

function mine(fn: () => void): void {
  own++;
  try {
    fn();
  } finally {
    own = 0;
  }
}

/** Open `next` on top of whatever is showing now; the current dialog stays mounted underneath. */
export function pushModal(next: Open): void {
  const cur = useStore.getState().modal;
  if (cur) stack.push(cur);
  mine(() => actions.modal(next));
}

/** Close the top dialog and reveal the one underneath, or nothing. */
export function popModal(): void {
  const back = stack.pop() ?? null;
  mine(() => actions.modal(back));
}

/** Replace the top dialog without touching what is underneath. */
export function replaceModal(next: Open): void {
  mine(() => actions.modal(next));
}

/** Close every dialog of ours. */
export function closeAll(): void {
  stack = [];
  mine(() => actions.modal(null));
}

/** Forget a dialog that is underneath (e.g. the editor of a provider that was just deleted). */
export function dropBeneath(type: Open['type']): void {
  stack = stack.filter((m) => m.type !== type);
}

/** Update the entry of a dialog that is underneath (e.g. which settings tab to come back to). */
export function patchBeneath<T extends Open['type']>(type: T, patch: Partial<Extract<Open, { type: T }>>): void {
  stack = stack.map((m) => (m.type === type ? ({ ...m, ...patch } as Open) : m));
}

/** The parameters of a dialog of the given type that is currently underneath another one. */
export function beneath<T extends Open['type']>(type: T): Extract<Open, { type: T }> | undefined {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (stack[i].type === type) return stack[i] as Extract<Open, { type: T }>;
  }
  return undefined;
}

/**
 * Settings pages holding unsaved changes (an MCP server being edited), by the function that drops
 * the hold. Settings asks before switching tab or closing while any is held; only these count,
 * not editors elsewhere in the app that a tab switch does not touch.
 */
const held = new Set<() => void>();

/** Hold Settings open for unsaved changes; `release` (also returned) lets go. */
export function holdEdits(release: () => void): () => void {
  held.add(release);
  return () => {
    held.delete(release);
  };
}

export function editsHeld(): boolean {
  return held.size > 0;
}

/** The user chose to discard: every page lets go before navigation continues, so nothing asks twice. */
export function dropHeldEdits(): void {
  for (const release of [...held]) release();
  held.clear();
}

/**
 * Ask for confirmation with the app's shared confirm dialog while keeping the current
 * dialog underneath. The shared dialog closes itself by clearing the modal slot; the
 * subscription below then restores what was there.
 */
export function confirmOnTop(opts: { title: string; message?: string; confirmLabel?: string; danger?: boolean; onConfirm: () => void | Promise<void> }): void {
  const cur = useStore.getState().modal;
  if (cur) stack.push(cur);
  mine(() => actions.confirm(opts));
}

useStore.subscribe((s, prev) => {
  if (own > 0) {
    own--;
    return;
  }
  if (s.modal === prev.modal) return;
  if (s.modal === null) {
    // A dialog we do not control closed itself: reveal what was underneath.
    const back = stack.pop();
    if (back) mine(() => useStore.setState({ modal: back }));
    return;
  }
  // The app opened something unrelated; our stack no longer describes the screen.
  stack = [];
});
