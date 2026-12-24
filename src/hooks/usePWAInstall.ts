import { useEffect, useState } from 'react';
import { getDefaultMobileAppStatus, MobileAppStatus, sanitizeApkDownloadUrl } from '../config/mobileApp';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

let cachedMobileAppStatus: MobileAppStatus | null = null;
let inflightMobileAppPromise: Promise<MobileAppStatus> | null = null;

function isStandaloneMode(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = window.navigator as Navigator & { standalone?: boolean };
  return (
    window.matchMedia?.('(display-mode: standalone)').matches === true ||
    nav.standalone === true ||
    document.referrer.startsWith('android-app://')
  );
}

export function useOnlineStatus(): boolean {
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  return isOnline;
}

export function useMobileAppStatus(): { status: MobileAppStatus; isLoading: boolean } {
  const [status, setStatus] = useState<MobileAppStatus>(
    () => cachedMobileAppStatus || getDefaultMobileAppStatus()
  );
  const [isLoading, setIsLoading] = useState<boolean>(() => !cachedMobileAppStatus);

  useEffect(() => {
    let active = true;
    if (cachedMobileAppStatus) {
      setStatus(cachedMobileAppStatus);
      setIsLoading(false);
      return;
    }

    if (!inflightMobileAppPromise) {
      inflightMobileAppPromise = fetch('/api/public/mobile-app', {
        headers: { Accept: 'application/json' },
        cache: 'no-store',
      })
        .then(async (res) => {
          if (!res.ok) return getDefaultMobileAppStatus();
          const data = await res.json();
          const safeUrl = sanitizeApkDownloadUrl(data?.downloadUrl);
          const resolved: MobileAppStatus = {
            apkAvailable: Boolean(data?.apkAvailable && safeUrl),
            apkSource:
              data?.apkSource === 'local' || data?.apkSource === 'external'
                ? data.apkSource
                : 'none',
            downloadUrl: safeUrl || '/downloads/livralink.apk',
            version: typeof data?.version === 'string' && data.version.trim() ? data.version.trim() : '2.4.0',
            sizeLabel: typeof data?.sizeLabel === 'string' && data.sizeLabel.trim() ? data.sizeLabel.trim() : null,
            packageName:
              typeof data?.packageName === 'string' && data.packageName.trim()
                ? data.packageName.trim()
                : 'cc.oxydev.livralink',
            assetlinksConfigured: Boolean(data?.assetlinksConfigured),
          };
          cachedMobileAppStatus = resolved;
          return resolved;
        })
        .catch(() => getDefaultMobileAppStatus())
        .finally(() => {
          inflightMobileAppPromise = null;
        });
    }

    inflightMobileAppPromise.then((resolved) => {
      if (!active) return;
      setStatus(resolved);
      setIsLoading(false);
    });

    return () => {
      active = false;
    };
  }, []);

  return { status, isLoading };
}

export function usePWAInstall() {
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState<boolean>(() => isStandaloneMode());
  const [isIOS, setIsIOS] = useState<boolean>(false);
  const [isAndroid, setIsAndroid] = useState<boolean>(false);

  useEffect(() => {
    setIsInstalled(isStandaloneMode());

    const ua = window.navigator.userAgent.toLowerCase();
    setIsIOS(/iphone|ipad|ipod/.test(ua));
    setIsAndroid(/android/.test(ua));

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };

    const handleAppInstalled = () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    };

    const displayModeQuery = window.matchMedia?.('(display-mode: standalone)');
    const handleDisplayModeChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        setIsInstalled(true);
        setDeferredPrompt(null);
      }
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
    window.addEventListener('appinstalled', handleAppInstalled);
    displayModeQuery?.addEventListener?.('change', handleDisplayModeChange);

    return () => {
      window.removeEventListener('beforeinstallprompt', handleBeforeInstallPrompt);
      window.removeEventListener('appinstalled', handleAppInstalled);
      displayModeQuery?.removeEventListener?.('change', handleDisplayModeChange);
    };
  }, []);

  const install = async (): Promise<boolean> => {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const { outcome } = await deferredPrompt.userChoice;
    if (outcome === 'accepted') {
      setIsInstalled(true);
      setDeferredPrompt(null);
      return true;
    }
    return false;
  };

  return {
    isInstallable: Boolean(deferredPrompt),
    isInstalled,
    isIOS,
    isAndroid,
    install,
  };
}
