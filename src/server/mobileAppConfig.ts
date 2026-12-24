import fs from 'fs';
import path from 'path';
import {
  DEFAULT_ANDROID_APK_PATH,
  DEFAULT_ANDROID_APK_VERSION,
  DEFAULT_ANDROID_PACKAGE_NAME,
  formatApkFileSize,
  MobileAppStatus,
  sanitizeApkDownloadUrl,
} from '../config/mobileApp';

export interface AssetLinkEntry {
  relation: string[];
  target: {
    namespace: 'android_app';
    package_name: string;
    sha256_cert_fingerprints: string[];
  };
}

export interface ResolvedAndroidApkInfo {
  status: MobileAppStatus;
  localFilePath: string | null;
  externalRedirectUrl: string | null;
}

const SHA256_FINGERPRINT_REGEX = /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/;
const SAFE_APK_FILENAME_REGEX = /^[a-zA-Z0-9._-]+\.apk$/i;

export function normalizeSha256Fingerprint(raw: string): string | null {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
  if (!cleaned) return null;
  if (SHA256_FINGERPRINT_REGEX.test(cleaned)) {
    return cleaned;
  }
  return null;
}

export function isValidSafeApkFilename(filename: string): boolean {
  const trimmed = String(filename || '').trim();
  if (!trimmed || trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    return false;
  }
  return SAFE_APK_FILENAME_REGEX.test(trimmed);
}

/**
 * Construit le contenu de `/.well-known/assetlinks.json` pour la validation TWA plein écran Android.
 * Accepte soit un JSON complet via `ANDROID_ASSETLINKS_JSON`, soit un couple
 * `ANDROID_PACKAGE_NAME` + `ANDROID_SHA256_FINGERPRINTS` (séparés par virgule).
 */
export function buildAssetLinksFromEnv(env: NodeJS.ProcessEnv = process.env): AssetLinkEntry[] {
  const rawJson = String(env.ANDROID_ASSETLINKS_JSON || '').trim();
  if (rawJson) {
    try {
      const parsed = JSON.parse(rawJson);
      if (Array.isArray(parsed)) {
        const validEntries = parsed.filter(
          (entry): entry is AssetLinkEntry =>
            Boolean(
              entry &&
                Array.isArray(entry.relation) &&
                entry.target &&
                entry.target.namespace === 'android_app' &&
                typeof entry.target.package_name === 'string' &&
                entry.target.package_name.trim().length > 0 &&
                Array.isArray(entry.target.sha256_cert_fingerprints) &&
                entry.target.sha256_cert_fingerprints.length > 0
            )
        );
        if (validEntries.length > 0) {
          return validEntries;
        }
      }
    } catch {
      // Ignore malformed env JSON safely
    }
  }

  const packageName = String(env.ANDROID_PACKAGE_NAME || DEFAULT_ANDROID_PACKAGE_NAME).trim();
  const rawFingerprints = String(env.ANDROID_SHA256_FINGERPRINTS || '').trim();
  if (!packageName || !rawFingerprints) {
    return [];
  }

  const fingerprints = Array.from(
    new Set(
      rawFingerprints
        .split(',')
        .map(normalizeSha256Fingerprint)
        .filter((fp): fp is string => Boolean(fp))
    )
  );

  if (fingerprints.length === 0) {
    return [];
  }

  return [
    {
      relation: ['delegate_permission/common.handle_all_urls'],
      target: {
        namespace: 'android_app',
        package_name: packageName,
        sha256_cert_fingerprints: fingerprints,
      },
    },
  ];
}

export function resolveLocalApkFile(
  filename = 'livralink.apk',
  rootDir = process.cwd()
): { filePath: string; sizeBytes: number } | null {
  if (!isValidSafeApkFilename(filename)) {
    return null;
  }

  const candidates = [
    path.resolve(rootDir, 'dist', 'downloads', filename),
    path.resolve(rootDir, 'public', 'downloads', filename),
  ];

  for (const candidate of candidates) {
    try {
      const normalizedDownloadsRoot = path.resolve(path.dirname(candidate));
      if (!candidate.startsWith(normalizedDownloadsRoot + path.sep)) {
        continue;
      }
      if (fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        if (stat.isFile() && stat.size > 0) {
          return { filePath: candidate, sizeBytes: stat.size };
        }
      }
    } catch {
      // Ignore filesystem errors safely
    }
  }

  return null;
}

export function resolveAndroidApkInfo(
  env: NodeJS.ProcessEnv = process.env,
  rootDir = process.cwd(),
  requestedFilename = 'livralink.apk'
): ResolvedAndroidApkInfo {
  const packageName = String(env.ANDROID_PACKAGE_NAME || DEFAULT_ANDROID_PACKAGE_NAME).trim() || DEFAULT_ANDROID_PACKAGE_NAME;
  const version = String(env.ANDROID_APK_VERSION || DEFAULT_ANDROID_APK_VERSION).trim() || DEFAULT_ANDROID_APK_VERSION;
  const sizeLabelFromEnv = String(env.ANDROID_APK_SIZE_LABEL || '').trim() || null;
  const assetlinksConfigured = buildAssetLinksFromEnv(env).length > 0;

  const rawExternal = env.ANDROID_APK_URL || env.VITE_ANDROID_APK_URL || '';
  const safeExternal = sanitizeApkDownloadUrl(rawExternal);

  // External HTTPS URL (recommended: Firebase Storage / GitHub Releases)
  if (safeExternal && safeExternal.startsWith('https://')) {
    return {
      status: {
        apkAvailable: true,
        apkSource: 'external',
        downloadUrl: DEFAULT_ANDROID_APK_PATH,
        version,
        sizeLabel: sizeLabelFromEnv,
        packageName,
        assetlinksConfigured,
      },
      localFilePath: null,
      externalRedirectUrl: safeExternal,
    };
  }

  // Local APK stored in public/downloads/livralink.apk or dist/downloads/livralink.apk
  const targetFile = isValidSafeApkFilename(requestedFilename) ? requestedFilename : 'livralink.apk';
  const local = resolveLocalApkFile(targetFile, rootDir);
  if (local) {
    return {
      status: {
        apkAvailable: true,
        apkSource: 'local',
        downloadUrl: `/downloads/${targetFile}`,
        version,
        sizeLabel: sizeLabelFromEnv || formatApkFileSize(local.sizeBytes),
        packageName,
        assetlinksConfigured,
      },
      localFilePath: local.filePath,
      externalRedirectUrl: null,
    };
  }

  return {
    status: {
      apkAvailable: false,
      apkSource: 'none',
      downloadUrl: DEFAULT_ANDROID_APK_PATH,
      version,
      sizeLabel: sizeLabelFromEnv,
      packageName,
      assetlinksConfigured,
    },
    localFilePath: null,
    externalRedirectUrl: null,
  };
}
