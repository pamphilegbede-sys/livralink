import React, { useState } from 'react';
import {
  BellRing,
  CheckCircle2,
  Download,
  ExternalLink,
  HelpCircle,
  MapPin,
  Share,
  ShieldCheck,
  Smartphone,
  X,
  Zap,
} from 'lucide-react';
import { useMobileAppStatus, usePWAInstall } from '../../hooks/usePWAInstall';

type GuideTab = 'apk' | 'ios' | 'chrome';

interface PWAInstallGuideModalProps {
  isOpen: boolean;
  onClose: () => void;
  initialTab?: GuideTab;
  apkAvailable: boolean;
  downloadUrl: string;
  version: string;
}

export const PWAInstallGuideModal: React.FC<PWAInstallGuideModalProps> = ({
  isOpen,
  onClose,
  initialTab = 'apk',
  apkAvailable,
  downloadUrl,
  version,
}) => {
  const [activeTab, setActiveTab] = useState<GuideTab>(initialTab);

  React.useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    }
  }, [isOpen, initialTab]);

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="install-guide-title"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-6 pt-5 pb-4 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-blue-600/10 dark:bg-blue-500/20 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0">
              <Smartphone className="w-5 h-5" />
            </div>
            <div>
              <h3
                id="install-guide-title"
                className="text-base font-extrabold text-slate-900 dark:text-white"
              >
                Installer LivraLink sur téléphone
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Vendeurs &amp; livreurs · Version {version}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Fermer le guide d'installation"
            className="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-600 dark:text-slate-300 flex items-center justify-center transition-colors cursor-pointer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex gap-1.5 px-6 pt-4">
          <button
            type="button"
            onClick={() => setActiveTab('apk')}
            className={`flex-1 py-2 px-2.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              activeTab === 'apk'
                ? 'bg-emerald-600 text-white shadow-xs'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            APK Android
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('chrome')}
            className={`flex-1 py-2 px-2.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              activeTab === 'chrome'
                ? 'bg-blue-600 text-white shadow-xs'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            Android (1 clic)
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('ios')}
            className={`flex-1 py-2 px-2.5 rounded-xl text-xs font-bold transition-colors cursor-pointer ${
              activeTab === 'ios'
                ? 'bg-slate-900 dark:bg-white text-white dark:text-slate-900 shadow-xs'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            iPhone (Safari)
          </button>
        </div>

        {/* Body */}
        <div className="px-6 py-5 space-y-4 text-xs sm:text-sm text-slate-600 dark:text-slate-300">
          {activeTab === 'apk' && (
            <div className="space-y-4">
              <ol className="space-y-3">
                <li className="flex gap-3">
                  <span className="w-6 h-6 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                    1
                  </span>
                  <span>
                    Téléchargez le fichier <strong className="text-slate-900 dark:text-white">LivraLink.apk</strong> depuis le bouton officiel de la plateforme.
                  </span>
                </li>
                <li className="flex gap-3">
                  <span className="w-6 h-6 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                    2
                  </span>
                  <span>
                    Ouvrez le fichier téléchargé. Si Android affiche un avertissement, appuyez sur{' '}
                    <strong className="text-slate-900 dark:text-white">Paramètres</strong> puis activez{' '}
                    <strong className="text-slate-900 dark:text-white">Autoriser depuis cette source</strong>.
                  </span>
                </li>
                <li className="flex gap-3">
                  <span className="w-6 h-6 rounded-full bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                    3
                  </span>
                  <span>
                    Appuyez sur <strong className="text-slate-900 dark:text-white">Installer</strong>, puis lancez LivraLink depuis votre écran d’accueil.
                  </span>
                </li>
              </ol>

              {apkAvailable ? (
                <a
                  href={downloadUrl}
                  download="LivraLink.apk"
                  className="w-full py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs sm:text-sm flex items-center justify-center gap-2 shadow-sm transition-all active:scale-[0.99]"
                >
                  <Download className="w-4 h-4" />
                  <span>Télécharger LivraLink.apk</span>
                </a>
              ) : (
                <div className="p-3.5 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800/60 text-xs text-amber-800 dark:text-amber-200 leading-relaxed">
                  Le fichier <strong className="font-bold">LivraLink.apk</strong> signé est en cours de publication. En attendant, utilisez l’onglet{' '}
                  <button
                    type="button"
                    onClick={() => setActiveTab('chrome')}
                    className="font-bold underline hover:text-amber-950 dark:hover:text-white cursor-pointer"
                  >
                    Android (1 clic)
                  </button>{' '}
                  pour installer immédiatement LivraLink en plein écran sur votre téléphone.
                </div>
              )}
            </div>
          )}

          {activeTab === 'chrome' && (
            <ol className="space-y-3">
              <li className="flex gap-3">
                <span className="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                  1
                </span>
                <span>
                  Ouvrez LivraLink dans <strong className="text-slate-900 dark:text-white">Google Chrome</strong> sur votre téléphone Android.
                </span>
              </li>
              <li className="flex gap-3">
                <span className="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                  2
                </span>
                <span>
                  Appuyez sur le menu <strong className="text-slate-900 dark:text-white">⋮</strong> en haut à droite du navigateur.
                </span>
              </li>
              <li className="flex gap-3">
                <span className="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                  3
                </span>
                <span>
                  Sélectionnez <strong className="text-slate-900 dark:text-white">Installer l’application</strong> (ou « Ajouter à l’écran d’accueil »).
                </span>
              </li>
            </ol>
          )}

          {activeTab === 'ios' && (
            <ol className="space-y-3">
              <li className="flex gap-3">
                <span className="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                  1
                </span>
                <span>
                  Ouvrez LivraLink dans <strong className="text-slate-900 dark:text-white">Safari</strong> sur votre iPhone ou iPad.
                </span>
              </li>
              <li className="flex gap-3">
                <span className="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                  2
                </span>
                <span className="inline-flex flex-wrap items-center gap-1">
                  Appuyez sur le bouton <Share className="w-3.5 h-3.5 inline text-blue-600 dark:text-blue-400" />{' '}
                  <strong className="text-slate-900 dark:text-white">Partager</strong> dans la barre de Safari.
                </span>
              </li>
              <li className="flex gap-3">
                <span className="w-6 h-6 rounded-full bg-slate-200 dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-extrabold text-xs flex items-center justify-center shrink-0 mt-0.5">
                  3
                </span>
                <span>
                  Faites défiler puis appuyez sur <strong className="text-slate-900 dark:text-white">Sur l’écran d’accueil</strong> et validez.
                </span>
              </li>
            </ol>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3.5 bg-slate-50 dark:bg-slate-800/60 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between gap-3">
          <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
            <ShieldCheck className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
            <span>Mises à jour automatiques incluses</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-xl bg-slate-200 dark:bg-slate-700 hover:bg-slate-300 dark:hover:bg-slate-600 text-slate-800 dark:text-white text-xs font-bold transition-colors cursor-pointer"
          >
            Fermer
          </button>
        </div>
      </div>
    </div>
  );
};

export const MobileAppDownloadSection: React.FC = () => {
  const { status } = useMobileAppStatus();
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [guideOpen, setGuideOpen] = useState(false);
  const [guideTab, setGuideTab] = useState<GuideTab>('apk');

  const openGuide = (tab: GuideTab) => {
    setGuideTab(tab);
    setGuideOpen(true);
  };

  const handlePwaClick = async () => {
    if (isInstallable) {
      await install();
      return;
    }
    openGuide(isIOS ? 'ios' : 'chrome');
  };

  return (
    <section
      id="application-mobile"
      aria-labelledby="application-mobile-title"
      className="py-16 max-w-7xl mx-auto px-4 sm:px-6 w-full"
    >
      <div className="relative overflow-hidden rounded-3xl bg-slate-900 text-white shadow-xl border border-slate-800">
        <div className="absolute -top-24 -right-24 w-72 h-72 rounded-full bg-blue-600/20 blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -left-24 w-72 h-72 rounded-full bg-emerald-500/15 blur-3xl pointer-events-none" />

        <div className="relative grid grid-cols-1 lg:grid-cols-12 gap-8 lg:gap-10 p-6 sm:p-10 lg:p-12 items-center">
          {/* Left copy */}
          <div className="lg:col-span-7 space-y-5">
            <div className="inline-flex items-center gap-2 text-emerald-300 text-xs font-bold uppercase tracking-wider">
              <Smartphone className="w-4 h-4 shrink-0" />
              <span>Application Mobile Android &amp; iPhone</span>
            </div>

            <h2
              id="application-mobile-title"
              className="text-2xl sm:text-3xl lg:text-4xl font-extrabold tracking-tight leading-tight"
            >
              Emportez LivraLink partout sur votre téléphone.
            </h2>

            <p className="text-slate-300 text-sm sm:text-base leading-relaxed max-w-2xl">
              Pensée pour les vendeurs et les coursiers sur le terrain : accès instantané depuis l’écran d’accueil, interface plein écran ultra-rapide et alertes en temps réel sans passer par le navigateur.
            </p>

            {/* Key mobile advantages */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-1">
              <div className="flex items-start gap-2.5 p-3 rounded-2xl bg-white/5 border border-white/10">
                <Zap className="w-4 h-4 text-sky-400 shrink-0 mt-0.5" />
                <div>
                  <span className="text-xs font-bold text-white block">Légère &amp; rapide</span>
                  <span className="text-[11px] text-slate-400">Adaptée aux connexions 3G/4G</span>
                </div>
              </div>
              <div className="flex items-start gap-2.5 p-3 rounded-2xl bg-white/5 border border-white/10">
                <BellRing className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                <div>
                  <span className="text-xs font-bold text-white block">Alertes courses</span>
                  <span className="text-[11px] text-slate-400">Mises à jour &amp; statuts directs</span>
                </div>
              </div>
              <div className="flex items-start gap-2.5 p-3 rounded-2xl bg-white/5 border border-white/10">
                <MapPin className="w-4 h-4 text-blue-400 shrink-0 mt-0.5" />
                <div>
                  <span className="text-xs font-bold text-white block">GPS &amp; POD terrain</span>
                  <span className="text-[11px] text-slate-400">Photo caméra &amp; itinéraires</span>
                </div>
              </div>
            </div>

            {/* Action buttons */}
            {isInstalled ? (
              <div className="inline-flex items-center gap-2 py-3 px-4 rounded-xl bg-emerald-500/15 border border-emerald-400/30 text-emerald-200 text-xs sm:text-sm font-bold">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>LivraLink est déjà installé sur cet appareil.</span>
              </div>
            ) : (
              <div className="flex flex-col sm:flex-row flex-wrap items-stretch sm:items-center gap-3 pt-2">
                {status.apkAvailable ? (
                  <a
                    href={status.downloadUrl}
                    download="LivraLink.apk"
                    className="py-3.5 px-6 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-xs sm:text-sm shadow-lg shadow-emerald-500/20 active:scale-[0.98] transition-all flex items-center justify-center gap-2"
                  >
                    <Download className="w-4 h-4 shrink-0" />
                    <span>
                      Télécharger l’APK Android
                      {status.sizeLabel ? ` (${status.sizeLabel})` : ''}
                    </span>
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={() => openGuide('apk')}
                    className="py-3.5 px-6 rounded-xl bg-emerald-500/20 hover:bg-emerald-500/30 border border-emerald-400/40 text-emerald-200 font-bold text-xs sm:text-sm transition-all flex items-center justify-center gap-2 cursor-pointer"
                  >
                    <Download className="w-4 h-4 shrink-0" />
                    <span>APK Android (guide &amp; statut)</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => void handlePwaClick()}
                  className="py-3.5 px-5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-bold text-xs sm:text-sm shadow-lg shadow-blue-600/25 active:scale-[0.98] transition-all flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Smartphone className="w-4 h-4 shrink-0" />
                  <span>
                    {isInstallable
                      ? 'Installer maintenant (1 clic)'
                      : isIOS
                      ? 'Installer sur iPhone'
                      : 'Installer sans APK (Android / PC)'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => openGuide(status.apkAvailable ? 'apk' : 'chrome')}
                  className="py-3 px-3 text-slate-300 hover:text-white text-xs font-semibold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
                >
                  <HelpCircle className="w-4 h-4 shrink-0" />
                  <span>Comment installer ?</span>
                </button>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400 pt-1">
              <span>Version {status.version}</span>
              <span>•</span>
              <span>Android 8.0+ &amp; iOS Safari</span>
              <span>•</span>
              <span className="inline-flex items-center gap-1">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-400" />
                Mises à jour automatiques
              </span>
            </div>
          </div>

          {/* Right visual card */}
          <div className="lg:col-span-5 flex justify-center">
            <div className="w-full max-w-sm rounded-3xl bg-slate-800/80 border border-slate-700 p-6 space-y-5 shadow-2xl">
              <div className="flex items-center gap-4">
                <img
                  src="/pwa-192x192.png"
                  alt="Icône officielle de l'application LivraLink"
                  width={64}
                  height={64}
                  className="w-16 h-16 rounded-2xl shadow-lg border border-slate-600/60 shrink-0"
                />
                <div className="min-w-0">
                  <div className="text-lg font-extrabold text-white truncate">LivraLink</div>
                  <div className="text-xs text-slate-400 truncate">Logistique Urbaine Connectée</div>
                  <div className="mt-1 flex items-center gap-2 text-[11px] font-semibold">
                    <span className={status.apkAvailable ? 'text-emerald-400' : 'text-sky-300'}>
                      {status.apkAvailable ? 'APK officiel prêt' : 'Installation web instantanée'}
                    </span>
                  </div>
                </div>
              </div>

              <div className="space-y-2.5 text-xs text-slate-300 border-t border-slate-700/80 pt-4">
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Espaces inclus</span>
                  <span className="font-semibold text-white">Vendeur &amp; Livreur</span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Format Android</span>
                  <span className="font-semibold text-white">
                    {status.apkAvailable ? 'APK / Web App' : 'Web App (APK bientôt)'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">Version</span>
                  <span className="font-semibold text-white">v{status.version}</span>
                </div>
                {status.sizeLabel && (
                  <div className="flex items-center justify-between">
                    <span className="text-slate-400">Taille APK</span>
                    <span className="font-semibold text-white">{status.sizeLabel}</span>
                  </div>
                )}
              </div>

              <div className="pt-2 border-t border-slate-700/80 flex items-center justify-between gap-2 text-[11px] text-slate-400">
                <span>Gratuit • Sans publicité</span>
                <button
                  type="button"
                  onClick={() => openGuide(isIOS ? 'ios' : 'apk')}
                  className="text-blue-400 hover:text-blue-300 font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <span>Aide installation</span>
                  <ExternalLink className="w-3 h-3" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <PWAInstallGuideModal
        isOpen={guideOpen}
        onClose={() => setGuideOpen(false)}
        initialTab={guideTab}
        apkAvailable={status.apkAvailable}
        downloadUrl={status.downloadUrl}
        version={status.version}
      />
    </section>
  );
};

interface CompactAppInstallBarProps {
  tone?: 'blue' | 'emerald';
  className?: string;
}

export const CompactAppInstallBar: React.FC<CompactAppInstallBarProps> = ({
  tone = 'blue',
  className = '',
}) => {
  const { status } = useMobileAppStatus();
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [guideOpen, setGuideOpen] = useState(false);

  if (isInstalled) return null;

  const accentBtnClass =
    tone === 'emerald'
      ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
      : 'bg-blue-600 hover:bg-blue-700 text-white';

  const handleInstall = async () => {
    if (isInstallable) {
      await install();
      return;
    }
    setGuideOpen(true);
  };

  return (
    <>
      <div
        className={`rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 ${className}`}
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <img
            src="/pwa-192x192.png"
            alt="LivraLink"
            width={36}
            height={36}
            className="w-9 h-9 rounded-xl shrink-0 border border-slate-200 dark:border-slate-700"
          />
          <div className="min-w-0">
            <span className="text-xs font-bold text-slate-900 dark:text-white block truncate">
              Application mobile LivraLink
            </span>
            <span className="text-[11px] text-slate-500 dark:text-slate-400 block truncate">
              {status.apkAvailable
                ? `APK Android v${status.version} disponible ou ajout direct`
                : 'Ajoutez LivraLink sur votre écran d’accueil'}
            </span>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {status.apkAvailable && (
            <a
              href={status.downloadUrl}
              download="LivraLink.apk"
              className="px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold flex items-center gap-1.5 transition-colors"
            >
              <Download className="w-3.5 h-3.5" />
              <span>APK</span>
            </a>
          )}
          <button
            type="button"
            onClick={() => void handleInstall()}
            className={`px-3 py-2 rounded-xl text-[11px] font-bold flex items-center gap-1.5 transition-colors cursor-pointer ${accentBtnClass}`}
          >
            <Smartphone className="w-3.5 h-3.5" />
            <span>{isInstallable ? 'Installer' : isIOS ? 'Guide iOS' : 'Installer'}</span>
          </button>
        </div>
      </div>

      <PWAInstallGuideModal
        isOpen={guideOpen}
        onClose={() => setGuideOpen(false)}
        initialTab={status.apkAvailable ? 'apk' : isIOS ? 'ios' : 'chrome'}
        apkAvailable={status.apkAvailable}
        downloadUrl={status.downloadUrl}
        version={status.version}
      />
    </>
  );
};
