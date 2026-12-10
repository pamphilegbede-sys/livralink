import {createRoot} from 'react-dom/client';
import App from './App.tsx';
import './index.css';
import { registerServiceWorkerWithWorkbox } from './utils/serviceWorkerRegistration';

// Register Service Worker with workbox-window for background push notifications
if (typeof window !== 'undefined') {
  registerServiceWorkerWithWorkbox();

  const isExternalExtensionError = (msg: string, filename?: string, stack?: string) => {
    const f = filename || '';
    const s = stack || '';
    return (
      f.startsWith('chrome-extension://') ||
      f.startsWith('moz-extension://') ||
      f.startsWith('safari-extension://') ||
      f.startsWith('safari-web-extension://') ||
      s.includes('chrome-extension://') ||
      s.includes('moz-extension://') ||
      s.includes('safari-extension://') ||
      msg.includes('fetch of #<Window>') ||
      (msg.includes('Cannot set property fetch') && msg.includes('only a getter'))
    );
  };

  window.addEventListener('error', (event) => {
    const msg = event?.message || event?.error?.message || '';
    const stack = event?.error?.stack || '';
    if (isExternalExtensionError(msg, event?.filename, stack)) {
      event.preventDefault();
      event.stopPropagation();
      return true;
    }
    if (msg.includes('Pending promise was never set') || msg.includes('popup-closed-by-user')) {
      event.preventDefault();
      event.stopPropagation();
      console.warn('[LivraLink Auth Notice] Nettoyage interne du popup Firebase intercepté avec succès.');
      return true;
    }
  }, true);

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event?.reason;
    const msg = reason?.message || String(reason || '');
    const stack = reason?.stack || '';
    if (isExternalExtensionError(msg, '', stack)) {
      event.preventDefault();
      return;
    }
    if (
      msg.includes('Pending promise was never set') ||
      reason?.code === 'auth/popup-closed-by-user' ||
      reason?.code === 'auth/cancelled-popup-request'
    ) {
      event.preventDefault();
      console.warn('[LivraLink Auth Notice] Rejet asynchrone popup Firebase géré avec succès.');
    }
  }, true);

  // Intercept stale chunk loading failures following a new deployment (avoids white screens)
  window.addEventListener('vite:preloadError', () => {
    console.warn('[LivraLink Version Manager] Chunk obsolète intercepté après un déploiement. Rechargement propre...');
    const reloadKey = 'livralink_chunk_reload_ts';
    const lastReload = sessionStorage.getItem(reloadKey);
    const now = Date.now();
    if (!lastReload || now - parseInt(lastReload, 10) > 10000) {
      sessionStorage.setItem(reloadKey, String(now));
      window.location.reload();
    }
  });
}

createRoot(document.getElementById('root')!).render(<App />);

