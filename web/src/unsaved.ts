// Editors holding unsaved changes register here, so navigation that would unmount them
// (switching panel tab, file, session or view, closing the panel) can ask before discarding.

type Check = () => boolean;
const checks = new Set<Check>();

/** Register an editor's "has unsaved changes" check; returns the function that unregisters it. */
export function registerUnsaved(check: Check): () => void {
  checks.add(check);
  return () => {
    checks.delete(check);
  };
}

/** Whether any mounted editor currently holds unsaved changes. */
export function hasUnsaved(): boolean {
  for (const c of checks) if (c()) return true;
  return false;
}
