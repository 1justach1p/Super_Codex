import { Cpu, FolderOpen, Server, Terminal } from 'lucide-react';
import { useT } from '../../i18n/index.ts';
import { useStore } from '../../store.ts';
import { IconButton } from '../../ui.tsx';
import { CopyButton, Pane } from './shared.tsx';

export function AboutTab() {
  const t = useT();
  const version = useStore((s) => s.version);
  const hostname = useStore((s) => s.hostname);
  const platform = useStore((s) => s.platform);
  const home = useStore((s) => s.home);
  const local = useStore((s) => s.local);
  const sep = platform === 'win32' ? '\\' : '/';
  const dataPath = home ? `${home.replace(/[\\/]+$/, '')}${sep}.super-codex` : '~/.super-codex';
  const desktop = window.scDesktop;
  const platformName = platform === 'win32' ? 'Windows' : platform === 'darwin' ? 'macOS' : platform === 'linux' ? 'Linux' : platform;
  return (
    <Pane title={t('settings.tab.about')}>
      <div className="st-about-hero">
        <img src="/icon.svg" alt="" width={56} height={56} className="st-about-icon" />
        <div>
          <div className="st-about-name">Super Codex</div>
          <div className="dim tnum">{version ? t('about.version', { v: version }) : '—'}</div>
          <div className="hint">{t('about.tagline')}</div>
        </div>
      </div>

      <div className="st-card st-kvlist">
        <div className="st-kvline">
          <span className="st-kvline-k">
            <Server size={14} strokeWidth={1.8} />
            {t('about.host')}
          </span>
          <span className="st-kvline-v ellipsis">
            {hostname || '—'}
            {platformName ? <span className="dimmer"> · {platformName}</span> : null}
          </span>
        </div>
        <div className="st-kvline">
          <span className="st-kvline-k">
            <FolderOpen size={14} strokeWidth={1.8} />
            {t('about.data')}
          </span>
          <span className="st-kvline-v">
            <span className="mono ellipsis" title={dataPath}>
              ~/.super-codex
            </span>
            <CopyButton text={dataPath} />
            {desktop && local ? <IconButton size="sm" icon={FolderOpen} label={t('about.reveal')} onClick={() => desktop.showInFolder(dataPath)} /> : null}
          </span>
        </div>
        <div className="hint st-kvlist-hint">{t('about.dataDesc')}</div>
      </div>

      <div className="st-engines-explain">
        <div className="st-explain">
          <span className="st-glyph">
            <Cpu size={15} strokeWidth={1.7} />
          </span>
          <div>
            <div className="st-explain-title">{t('about.native.title')}</div>
            <div className="hint">{t('about.native.text')}</div>
          </div>
        </div>
        <div className="st-explain">
          <span className="st-glyph">
            <Terminal size={15} strokeWidth={1.7} />
          </span>
          <div>
            <div className="st-explain-title">{t('about.cli.title')}</div>
            <div className="hint">{t('about.cli.text')}</div>
          </div>
        </div>
      </div>
    </Pane>
  );
}
