export const DEFAULT_ANDROID_PACKAGE_NAME = 'cc.oxydev.livralink';
export const DEFAULT_ANDROID_APK_PATH = '/downloads/livralink.apk';
export const DEFAULT_ANDROID_APK_VERSION = '2.4.0';

export interface MobileAppStatus {
  apkAvailable: boolean;
  apkSource: 'local' | 'external' | 'none';
  downloadUrl: string;
  version: string;
  sizeLabel: string | null;
  packageName: string;
  assetlinksConfigured: boolean;
}

/**
 * Valide qu'une URL de téléchargement APK est sûre (chemin relatif `/downloads/*.apk`
 * ou URL HTTPS stricte). Bloque `javascript:`, `data:`, `http://` et les traversées de chemin.
 */
export function sanitizeApkDownloadUrl(rawUrl?: string | null): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('/downloads/')) {
    if (trimmed.includes('..') || trimmed.includes('\\') || trimmed.includes('//')) {
      return null;
    }
    return /^\/downloads\/[a-zA-Z0-9._-]+\.apk$/i.test(trimmed) ? trimmed : null;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function getDefaultMobileAppStatus(): MobileAppStatus {
  const envUrl =
    typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env.VITE_ANDROID_APK_URL as string | undefined)
      : undefined;
  const safeExternalUrl = envUrl ? sanitizeApkDownloadUrl(envUrl) : null;

  return {
    apkAvailable: Boolean(safeExternalUrl && safeExternalUrl.startsWith('https://')),
    apkSource: safeExternalUrl && safeExternalUrl.startsWith('https://') ? 'external' : 'none',
    downloadUrl: safeExternalUrl || DEFAULT_ANDROID_APK_PATH,
    version: DEFAULT_ANDROID_APK_VERSION,
    sizeLabel: null,
    packageName: DEFAULT_ANDROID_PACKAGE_NAME,
    assetlinksConfigured: false,
  };
}

export function formatApkFileSize(bytes?: number | null): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) {
    return null;
  }
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) {
    return `${mb.toFixed(1).replace('.', ',')} Mo`;
  }
  const kb = Math.max(1, Math.round(bytes / 1024));
  return `${kb} Ko`;
}
