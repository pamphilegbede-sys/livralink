import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  formatApkFileSize,
  sanitizeApkDownloadUrl,
} from '../config/mobileApp';
import {
  buildAssetLinksFromEnv,
  isValidSafeApkFilename,
  normalizeSha256Fingerprint,
  resolveAndroidApkInfo,
} from '../server/mobileAppConfig';

function readPngDimensions(filePath: string): { validMagic: boolean; width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const validMagic = buf.length >= 24 && buf.subarray(0, 8).equals(pngMagic);
  return {
    validMagic,
    width: validMagic ? buf.readUInt32BE(16) : 0,
    height: validMagic ? buf.readUInt32BE(20) : 0,
  };
}

describe('Application mobile Android (APK / TWA) & PWA installable', () => {
  it('fournit une icône maskable PNG 512x512 valide et sépare strictement any vs maskable dans vite.config.ts', () => {
    const maskablePath = path.resolve(process.cwd(), 'public/pwa-maskable-512x512.png');
    assert.equal(fs.existsSync(maskablePath), true, 'public/pwa-maskable-512x512.png doit exister');
    const dims = readPngDimensions(maskablePath);
    assert.equal(dims.validMagic, true, 'pwa-maskable-512x512.png doit être un binaire PNG valide');
    assert.equal(dims.width, 512);
    assert.equal(dims.height, 512);

    const viteConfig = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    assert.equal(viteConfig.includes("purpose: 'any maskable'"), false, 'Aucune icône ne doit cumuler any maskable');
    assert.equal(viteConfig.includes("'/pwa-maskable-512x512.png'"), true);
    assert.equal(viteConfig.includes("purpose: 'maskable'"), true);
    assert.equal(viteConfig.includes("'**/*.apk'"), true, 'Workbox ne doit pas précacher les fichiers APK');
    assert.equal(viteConfig.includes("lang: 'fr'"), true);
  });

  it('valide les URL de téléchargement APK et bloque tout protocole ou chemin dangereux', () => {
    assert.equal(sanitizeApkDownloadUrl('/downloads/livralink.apk'), '/downloads/livralink.apk');
    assert.equal(
      sanitizeApkDownloadUrl('https://github.com/org/repo/releases/latest/download/LivraLink.apk'),
      'https://github.com/org/repo/releases/latest/download/LivraLink.apk'
    );
    assert.equal(sanitizeApkDownloadUrl('http://insecure.example/livralink.apk'), null);
    assert.equal(sanitizeApkDownloadUrl('javascript:alert(1)'), null);
    assert.equal(sanitizeApkDownloadUrl('data:text/html,<script>alert(1)</script>'), null);
    assert.equal(sanitizeApkDownloadUrl('/downloads/../server.ts'), null);
    assert.equal(sanitizeApkDownloadUrl('/downloads/not-an-apk.exe'), null);
    assert.equal(formatApkFileSize(2 * 1024 * 1024 + 150 * 1024), '2,1 Mo');
    assert.equal(formatApkFileSize(512 * 1024), '512 Ko');
    assert.equal(formatApkFileSize(0), null);
  });

  it('protège les noms de fichiers APK contre les traversées de chemin', () => {
    assert.equal(isValidSafeApkFilename('livralink.apk'), true);
    assert.equal(isValidSafeApkFilename('LivraLink-2.4.0.apk'), true);
    assert.equal(isValidSafeApkFilename('../secret.apk'), false);
    assert.equal(isValidSafeApkFilename('sub/livralink.apk'), false);
    assert.equal(isValidSafeApkFilename('livralink.apk.exe'), false);
    assert.equal(isValidSafeApkFilename('shell.sh'), false);
  });

  it('génère Digital Asset Links (assetlinks.json) à partir des variables d’environnement', () => {
    const sampleFp = 'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
    assert.equal(normalizeSha256Fingerprint(sampleFp.toLowerCase()), sampleFp);
    assert.equal(normalizeSha256Fingerprint('INVALID'), null);

    assert.deepEqual(buildAssetLinksFromEnv({}), []);

    const fromFp = buildAssetLinksFromEnv({
      ANDROID_PACKAGE_NAME: 'cc.oxydev.livralink',
      ANDROID_SHA256_FINGERPRINTS: `${sampleFp}, invalid-fp`,
    });
    assert.equal(fromFp.length, 1);
    assert.equal(fromFp[0].target.package_name, 'cc.oxydev.livralink');
    assert.deepEqual(fromFp[0].target.sha256_cert_fingerprints, [sampleFp]);

    const fromJson = buildAssetLinksFromEnv({
      ANDROID_ASSETLINKS_JSON: JSON.stringify([
        {
          relation: ['delegate_permission/common.handle_all_urls'],
          target: {
            namespace: 'android_app',
            package_name: 'cc.oxydev.custom',
            sha256_cert_fingerprints: [sampleFp],
          },
        },
      ]),
    });
    assert.equal(fromJson[0].target.package_name, 'cc.oxydev.custom');
  });

  it('détecte automatiquement APK externe HTTPS, APK local et absence d’APK sans lien mort', () => {
    const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'll-apk-empty-'));
    try {
      const noneInfo = resolveAndroidApkInfo({}, emptyDir);
      assert.equal(noneInfo.status.apkAvailable, false);
      assert.equal(noneInfo.status.apkSource, 'none');
      assert.equal(noneInfo.localFilePath, null);
      assert.equal(noneInfo.externalRedirectUrl, null);

      const extInfo = resolveAndroidApkInfo(
        {
          ANDROID_APK_URL: 'https://storage.googleapis.com/livralink/LivraLink.apk',
          ANDROID_APK_VERSION: '2.5.0',
          ANDROID_APK_SIZE_LABEL: '2,3 Mo',
        },
        emptyDir
      );
      assert.equal(extInfo.status.apkAvailable, true);
      assert.equal(extInfo.status.apkSource, 'external');
      assert.equal(extInfo.status.version, '2.5.0');
      assert.equal(extInfo.status.sizeLabel, '2,3 Mo');
      assert.equal(extInfo.externalRedirectUrl, 'https://storage.googleapis.com/livralink/LivraLink.apk');

      const downloadsDir = path.join(emptyDir, 'public', 'downloads');
      fs.mkdirSync(downloadsDir, { recursive: true });
      fs.writeFileSync(path.join(downloadsDir, 'livralink.apk'), Buffer.alloc(4096, 1));

      const localInfo = resolveAndroidApkInfo({}, emptyDir);
      assert.equal(localInfo.status.apkAvailable, true);
      assert.equal(localInfo.status.apkSource, 'local');
      assert.equal(localInfo.status.sizeLabel, '4 Ko');
      assert.equal(localInfo.localFilePath, path.join(downloadsDir, 'livralink.apk'));
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it('intègre la section APK/PWA sur la landing page, les pages de connexion, paramètres et serveur', () => {
    const root = process.cwd();
    const landing = fs.readFileSync(path.join(root, 'src/components/views/LandingPage.tsx'), 'utf8');
    const loginVendeur = fs.readFileSync(path.join(root, 'src/components/views/LoginVendeurPage.tsx'), 'utf8');
    const loginLivreur = fs.readFileSync(path.join(root, 'src/components/views/LoginLivreurPage.tsx'), 'utf8');
    const vendeurSettings = fs.readFileSync(path.join(root, 'src/components/views/VendeurSettings.tsx'), 'utf8');
    const livreurSettings = fs.readFileSync(path.join(root, 'src/components/views/LivreurSettings.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.join(root, 'src/App.tsx'), 'utf8');
    const serverSrc = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');

    assert.equal(landing.includes('MobileAppDownloadSection'), true);
    assert.equal(landing.includes('#application-mobile'), true);
    assert.equal(loginVendeur.includes('CompactAppInstallBar'), true);
    assert.equal(loginLivreur.includes('CompactAppInstallBar'), true);
    assert.equal(vendeurSettings.includes('CompactAppInstallBar'), true);
    assert.equal(livreurSettings.includes('CompactAppInstallBar'), true);
    assert.equal(appSrc.includes('OfflineIndicator'), true);
    assert.equal(serverSrc.includes("'/.well-known/assetlinks.json'"), true);
    assert.equal(serverSrc.includes("'/api/public/mobile-app'"), true);
    assert.equal(serverSrc.includes("'/downloads/:filename'"), true);
    assert.equal(serverSrc.includes('application/vnd.android.package-archive'), true);
  });
});
