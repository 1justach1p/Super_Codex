// Contract between the Electron shell (desktop/preload) and the web UI.
// The web UI checks `window.scDesktop`; when absent it is running in a plain browser.

export interface DesktopBridge {
  readonly platform: 'win32' | 'darwin' | 'linux';
  /** Version of the desktop shell. */
  readonly version: string;
  minimize(): void;
  toggleMaximize(): void;
  close(): void;
  isMaximized(): Promise<boolean>;
  /** Subscribe to maximise/restore changes; returns an unsubscribe function. */
  onMaximizeChange(cb: (maximized: boolean) => void): () => void;
  /** Native folder chooser; resolves to null when cancelled. */
  pickFolder(defaultPath?: string): Promise<string | null>;
  /** Open a URL in the user's default browser. */
  openExternal(url: string): void;
  /** Reveal a file or folder in the system file manager. */
  showInFolder(path: string): void;
  /**
   * Open a file with the app the system has for it. Resolves to '' when it opened, else why not
   * ('missing', 'runnable' for programs and scripts, which are never opened from the page, or the
   * system's message). Absent in older shells.
   */
  openPath?(path: string): Promise<string>;
  /** Tell the shell which window-button style the UI is drawing (`mac` = traffic lights drawn by the page). */
  setControls(style: 'mac' | 'native'): void;
  /**
   * Stop the server the shell started and start it again (rebuilt first when its sources or the
   * web UI's changed); the window shows the start-up page meanwhile, then the same page again.
   * Not for a server the shell did not start. Absent in older shells.
   */
  restartServer?(): Promise<{ ok: boolean; reason?: 'external' | 'override' | 'busy' | 'untrusted' }>;
  /** Whether the window's server was started by the shell (only that one can be restarted from here). */
  serverInfo?(): Promise<{ owned: boolean; override: boolean } | null>;
}

declare global {
  interface Window {
    scDesktop?: DesktopBridge;
  }
}
