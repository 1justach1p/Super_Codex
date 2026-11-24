import { ExternalLink } from 'lucide-react';
import '../i18n/officialAccounts.ts';
import { useT } from '../i18n/index.ts';

export const CHATGPT_USAGE_URL = 'https://chatgpt.com/settings/usage';

export function ChatGptUsageLink({ className }: { className?: string }) {
  const t = useT();
  return (
    <a
      className={className}
      href={CHATGPT_USAGE_URL}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        if (!window.scDesktop) return;
        e.preventDefault();
        window.scDesktop.openExternal(CHATGPT_USAGE_URL);
      }}
    >
      {t('official.chatgpt.usage')} <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
    </a>
  );
}
