import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/fonts.css';
import './styles/base.css';
import './styles/shell.css';
import './styles/chat.css';
import './i18n/core.ts';
import { App } from './components/App.tsx';

// The style sheets ask which platform this is: digits are drawn differently on Windows.
document.documentElement.dataset.os = /Windows/i.test(navigator.userAgent) ? 'win' : /Mac|iPhone|iPad|iPod/i.test(navigator.userAgent) ? 'mac' : 'other';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Installable as an app where the origin is a secure context (localhost, or HTTPS on the LAN).
if ('serviceWorker' in navigator && window.isSecureContext && !window.scDesktop) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
