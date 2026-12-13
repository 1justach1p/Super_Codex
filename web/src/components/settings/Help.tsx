import { ChevronRight, FolderOpen, Keyboard, ShieldCheck, Smartphone, SquareSlash } from 'lucide-react';
import type { CSSProperties, ReactNode } from 'react';
import type { PermissionMode } from '../../../../shared/types.ts';
import { permLabel } from '../../i18n/core.ts';
import { useT } from '../../i18n/index.ts';
import { useStore } from '../../store.ts';
import { Button, Modal } from '../../ui.tsx';
import { cx } from '../../util.ts';
import { beneath, popModal, replaceModal } from './stack.ts';

const COMMANDS = ['new', 'compact', 'autocompact', 'plan', 'model', 'status', 'diff', 'worktree', 'init', 'review'];
const MODES: PermissionMode[] = ['readonly', 'ask', 'auto', 'full'];

export function HelpModal() {
  const modal = useStore((s) => s.modal);
  const top = modal?.type === 'help' ? modal : undefined;
  const st = top ?? beneath('help');
  if (!st) return null;
  return <HelpDialog under={!top} />;
}

function Keys({ keys }: { keys: string[] }) {
  return (
    <span className="st-keys">
      {keys.map((k, i) => (
        <kbd key={i} className="kbd">
          {k}
        </kbd>
      ))}
    </span>
  );
}

function HelpSection({ icon, title, children, i }: { icon: ReactNode; title: string; children: ReactNode; i: number }) {
  return (
    <section className="st-help-section" style={{ '--i': i } as CSSProperties}>
      <h3 className="st-help-title">
        {icon}
        {title}
      </h3>
      {children}
    </section>
  );
}

function HelpDialog({ under }: { under: boolean }) {
  const t = useT();
  const sendKey = useStore((s) => s.settings?.sendKey ?? 'enter');
  const platform = useStore((s) => s.platform);
  const local = useStore((s) => s.local);
  const mod = platform === 'darwin' || /Mac|iPhone|iPad/.test(navigator.userAgent) ? '⌘' : 'Ctrl';
  const enter = t('settings.key.enter');
  const shortcuts: [string[], string][] = [
    [sendKey === 'enter' ? [enter] : [mod, enter], t('help.key.send')],
    [sendKey === 'enter' ? [t('settings.key.shift'), enter] : [enter], t('help.key.newline')],
    [['Alt', 'M'], t('help.cmd.model')],
    [[t('settings.key.shift'), 'Tab'], t('composer.plan')],
    [['@'], t('help.key.mention')],
    [['/'], t('help.key.command')],
    [['Esc'], t('help.key.stop')],
  ];
  return (
    <Modal title={t('help.title')} onClose={popModal} width={640} className={cx('st-help st-sheet', under && 'st-under')} dismissable={!under}>
      <div className="st-help-body">
        <HelpSection i={0} icon={<Keyboard size={15} strokeWidth={1.8} />} title={t('help.keyboard')}>
          <div className="st-help-list">
            {shortcuts.map(([keys, text], i) => (
              <div key={i} className="st-help-row">
                <Keys keys={keys} />
                <span>{text}</span>
              </div>
            ))}
          </div>
        </HelpSection>

        <HelpSection i={1} icon={<SquareSlash size={15} strokeWidth={1.8} />} title={t('help.commands')}>
          <div className="st-help-list">
            {COMMANDS.map((c) => (
              <div key={c} className="st-help-row">
                <code className="st-cmd">/{c}</code>
                <span>{t(`help.cmd.${c}`)}</span>
              </div>
            ))}
          </div>
          <p className="hint st-help-note">{t('help.commandsCustom')}</p>
        </HelpSection>

        <HelpSection i={2} icon={<ShieldCheck size={15} strokeWidth={1.8} />} title={t('help.permissions')}>
          <div className="st-help-list">
            {MODES.map((m) => (
              <div key={m} className="st-help-row">
                <span className={cx('st-perm', m)}>{permLabel(m)}</span>
                <span>{t(`perm.desc.${m}`)}</span>
              </div>
            ))}
          </div>
        </HelpSection>

        <HelpSection i={3} icon={<Smartphone size={15} strokeWidth={1.8} />} title={t('help.phone')}>
          <p className="st-help-p">{local ? t('help.phoneText') : t('help.phoneTextRemote')}</p>
          {local ? (
            <Button size="sm" onClick={() => replaceModal({ type: 'settings', tab: 'remote' })}>
              {t('help.openRemote')}
              <ChevronRight size={13} strokeWidth={2} />
            </Button>
          ) : null}
        </HelpSection>

        <HelpSection i={4} icon={<FolderOpen size={15} strokeWidth={1.8} />} title={t('help.storage')}>
          <p className="st-help-p">{t('help.storageText')}</p>
          <div className="st-paths">
            <div>
              <code>~/.super-codex/threads/</code>
              <span className="dimmer">{t('help.path.threads')}</span>
            </div>
            <div>
              <code>~/.super-codex/providers.json</code>
              <span className="dimmer">{t('help.path.providers')}</span>
            </div>
            <div>
              <code>~/.super-codex/settings.json</code>
              <span className="dimmer">{t('help.path.settings')}</span>
            </div>
          </div>
        </HelpSection>
      </div>
    </Modal>
  );
}
