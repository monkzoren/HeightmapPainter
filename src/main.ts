// Apply the saved theme before anything renders (no flash).
try {
  const t = JSON.parse(localStorage.getItem('hmp.theme') || '"system"');
  if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
} catch { /* ignore */ }

import { isTauri, platformPromise } from './platform';
import { startApp } from './app';

if (isTauri) {
  // Forward uncaught errors to the native log.
  const send = (level: string, msg: string) =>
    void import('@tauri-apps/api/core').then(c => c.invoke('js_log', { level, msg })).catch(() => {});
  window.addEventListener('error', e => send('error', `${e.message} @ ${e.filename}:${e.lineno}`));
  window.addEventListener('unhandledrejection', e => send('error', `unhandled: ${e.reason?.stack ?? e.reason}`));
}

void platformPromise.then(startApp);
