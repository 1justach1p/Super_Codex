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
  /** Tell the shell which window-button style the UI is drawing (`mac` = traffic lights drawn by the page). */
  setControls(style: 'mac' | 'native'): void;
}

declare global {
  interface Window {
    scDesktop?: DesktopBridge;
  }
}
