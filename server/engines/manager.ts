import type { EngineStatus } from '../../shared/types.ts';
import type { EngineControl } from '../api.ts';
import type { Store } from '../store.ts';
import { HttpError, errMessage } from '../util.ts';

/** One official-CLI runtime: detection, account state and login flow. */
export interface EngineController {
  readonly id: EngineStatus['id'];
  status(): EngineStatus;
  /**
   * Re-detect the binary and re-read the account. With `probe`, a runtime whose sign-in state is
   * not known yet may start its CLI to find out (the user asked for a refresh; at start-up
   * nothing is launched just to look).
   */
  refresh(opts?: { probe?: boolean }): Promise<EngineStatus>;
  login?(method?: string): Promise<EngineStatus>;
  cancelLogin?(): Promise<EngineStatus>;
  logout?(): Promise<EngineStatus>;
  /** The user switched this client off: end its processes. It may be switched on again later. */
  stop?(): Promise<void>;
}

/** The code that drives a family of outside clients; loaded only once one of them is switched on. */
export type RuntimeModule = 'codex' | 'claude' | 'acp';

/**
 * The outside clients the app can run conversations through. Each is another vendor's own
 * command-line program with its own account: the only way to use a subscription login.
 * None is on by default (`Settings.externalRuntimes`); while one is off the app neither looks
 * for it nor loads the code that drives it.
 */
export const EXTERNAL_RUNTIMES: readonly { id: EngineStatus['id']; label: string; module: RuntimeModule }[] = [
  { id: 'codex', label: 'Codex', module: 'codex' },
  { id: 'claude-code', label: 'Claude Code', module: 'claude' },
  { id: 'gemini', label: 'Gemini CLI', module: 'acp' },
  { id: 'kimi', label: 'Kimi Code CLI', module: 'acp' },
  { id: 'opencode', label: 'opencode', module: 'acp' },
  { id: 'qwen', label: 'Qwen Code', module: 'acp' },
];

/** `acp` in the setting stands for agents the user configured by hand; the ACP module runs those too. */
const moduleOf = (id: string): RuntimeModule | undefined => (id === 'acp' ? 'acp' : EXTERNAL_RUNTIMES.find((r) => r.id === id)?.module);

export class EngineManager implements EngineControl {
  private controllers = new Map<string, EngineController>();
  private readonly store: Store;
  private loader?: (module: RuntimeModule) => Promise<void>;
  private loading = new Map<RuntimeModule, Promise<void>>();
  /** The clients that were on the last time `sync` ran. */
  private active = new Set<string>();
  /** Clients that were just switched on and have not been looked at yet. */
  private checking = new Set<string>();
  private syncHooks: ((on: ReadonlySet<string>) => void | Promise<void>)[] = [];
  private syncing: Promise<void> = Promise.resolve();

  constructor(store: Store) {
    this.store = store;
  }

  /** How a module is brought in (it registers its engine and controllers when loaded). */
  setLoader(loader: (module: RuntimeModule) => Promise<void>): void {
    this.loader = loader;
  }

  /** Called after every `sync` with the clients that are on (a module stops what is no longer allowed). */
  onSync(hook: (on: ReadonlySet<string>) => void | Promise<void>): void {
    this.syncHooks.push(hook);
  }

  register(c: EngineController): void {
    this.controllers.set(c.id, c);
  }

  get(id: string): EngineController | undefined {
    return this.controllers.get(id);
  }

  /** The outside clients the user switched on. */
  enabledIds(): ReadonlySet<string> {
    return new Set(this.store.settings.externalRuntimes ?? []);
  }

  /**
   * One entry per client the app knows: the live status of those that are on, and a bare
   * "off" entry for the others (nothing is known about a client the app does not look for).
   */
  statuses(): EngineStatus[] {
    const on = this.enabledIds();
    const out: EngineStatus[] = EXTERNAL_RUNTIMES.map((r) => {
      const c = this.controllers.get(r.id);
      const checking = this.checking.has(r.id) ? { checking: true } : {};
      if (c && on.has(r.id)) return { ...c.status(), enabled: true, ...checking };
      return { id: r.id, label: r.label, enabled: on.has(r.id), ...checking, installed: false, login: { state: 'unknown' } };
    });
    // A controller outside the catalogue (tests register their own) is reported as it is.
    for (const c of this.controllers.values()) if (!EXTERNAL_RUNTIMES.some((r) => r.id === c.id)) out.push({ ...c.status(), enabled: true });
    return out;
  }

  /** Controllers call this whenever their status changes (login finished, limits updated…). */
  changed(): void {
    this.store.bus.emit({ t: 'engines', engines: this.statuses() });
  }

  private load(module: RuntimeModule): Promise<void> {
    let p = this.loading.get(module);
    if (!p) {
      p = (async () => {
        if (!this.loader) return;
        try {
          await this.loader(module);
        } catch (e) {
          // An optional client's code that cannot be loaded must never stop the app.
          if ((e as NodeJS.ErrnoException).code !== 'ERR_MODULE_NOT_FOUND') console.error(`[engines] ${module}:`, errMessage(e));
        }
      })();
      this.loading.set(module, p);
    }
    return p;
  }

  /**
   * Bring what is loaded and running in line with the setting: load the code for clients that
   * were just switched on and look at them, stop the ones that were switched off.
   *
   * With `probe` (the user flipped a switch just now) a client may be started once to learn
   * whether it is signed in; when the app starts, nothing is launched just to look.
   */
  sync(opts: { probe?: boolean } = {}): Promise<void> {
    const next = this.syncing.then(() => this.syncNow(opts));
    this.syncing = next.catch(() => {});
    return next;
  }

  private async syncNow(opts: { probe?: boolean }): Promise<void> {
    const on = this.enabledIds();
    const turnedOn = [...on].filter((id) => !this.active.has(id));
    const turnedOff = [...this.active].filter((id) => !on.has(id));
    if (!turnedOn.length && !turnedOff.length) return;
    this.active = new Set(on);
    // Said at once: the switch the user flipped shows "looking…" rather than "not installed".
    this.checking = new Set(turnedOn);
    this.changed();
    const modules = new Set<RuntimeModule>();
    for (const id of on) {
      const m = moduleOf(id);
      if (m) modules.add(m);
    }
    for (const m of modules) await this.load(m);
    await Promise.all(
      turnedOff.map(async (id) => {
        try {
          await this.controllers.get(id)?.stop?.();
        } catch (e) {
          console.error(`[engines] ${id} did not stop cleanly:`, errMessage(e));
        }
      }),
    );
    for (const hook of this.syncHooks) {
      try {
        await hook(on);
      } catch (e) {
        console.error('[engines] sync hook failed:', errMessage(e));
      }
    }
    await Promise.all(
      turnedOn.map((id) =>
        this.controllers
          .get(id)
          ?.refresh(opts)
          .catch((e) => console.error(`[engines] ${id} refresh failed:`, errMessage(e))),
      ),
    );
    this.checking.clear();
    this.changed();
  }

  /**
   * Look at every client that is on again. Queued behind `sync` like another sync: a look that
   * overlapped switching a client off could otherwise start its process after it was stopped.
   */
  refresh(opts?: { probe?: boolean }): Promise<EngineStatus[]> {
    const next = this.syncing.then(() => this.refreshNow(opts));
    this.syncing = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  private async refreshNow(opts?: { probe?: boolean }): Promise<EngineStatus[]> {
    const on = this.enabledIds();
    await Promise.all(
      [...this.controllers.values()]
        .filter((c) => on.has(c.id) || !EXTERNAL_RUNTIMES.some((r) => r.id === c.id))
        .map((c) =>
          c.refresh(opts).catch((e) => {
            console.error(`[engines] ${c.id} refresh failed:`, errMessage(e));
          }),
        ),
    );
    this.changed();
    return this.statuses();
  }

  private need(id: string): EngineController {
    const known = EXTERNAL_RUNTIMES.some((r) => r.id === id);
    if (known && !this.enabledIds().has(id)) throw new HttpError(400, 'This client is switched off. Switch it on under Settings → Runtimes first.', 'RUNTIME_OFF');
    const c = this.controllers.get(id);
    if (!c) throw new HttpError(404, `Unknown runtime: ${id}`);
    return c;
  }

  async login(id: string, method?: string): Promise<EngineStatus> {
    const c = this.need(id);
    if (!c.login) throw new HttpError(400, 'This runtime signs in through its own command line.');
    const s = await c.login(method);
    this.changed();
    return s;
  }

  async cancelLogin(id: string): Promise<EngineStatus> {
    const c = this.need(id);
    const s = c.cancelLogin ? await c.cancelLogin() : c.status();
    this.changed();
    return s;
  }

  async logout(id: string): Promise<EngineStatus> {
    const c = this.need(id);
    if (!c.logout) throw new HttpError(400, 'This runtime signs out through its own command line.');
    const s = await c.logout();
    this.changed();
    return s;
  }
}
