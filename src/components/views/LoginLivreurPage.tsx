import React, { useEffect, useState } from 'react';
import { useApp } from '../../context/AppContext';
import { loginWithEmailPassword, loginWithGoogle, logoutUser, getFirebaseAuthErrorMessage } from '../../firebase/authService';
import { ForgotPasswordModal } from '../modals/ForgotPasswordModal';
import { BackButton } from '../common/BackButton';
import { LivraLinkLogo } from '../common/LivraLinkLogo';
import { CompactAppInstallBar } from '../common/AndroidInstallSection';
import { createFreshCourierSettings, createFreshCourierEntity } from '../../utils/userIsolation';
import { isVerifiedMasterAdminEmail } from '../../utils/deliveryIsolation';
import { preloadViews, shouldSkipBackgroundPreload } from '../../utils/viewPreloader';
import {
  AlertCircle,
  ArrowRight,
  Bike,
  Eye,
  EyeOff,
  Lock,
  Store,
  UserPlus,
} from 'lucide-react';

export const LoginLivreurPage: React.FC = () => {
  const { 
    setCurrentView, 
    setCurrentRole, 
    setCourierSettings, 
    setUserProfile, 
    setSelectedCourier, 
    couriers, 
    setCouriers,
    showToast, 
    detectAndSaveLocation 
  } = useApp();
  const [identifier, setIdentifier] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [isLoading, setIsLoading] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isForgotModalOpen, setIsForgotModalOpen] = useState(false);

  useEffect(() => {
    if (!shouldSkipBackgroundPreload()) {
      void preloadViews(['livreur_dashboard', 'livreur_settings']);
    }
  }, []);

  const syncCourierIdentity = (profile: any) => {
    if (!profile) return;
    const driverName = profile.fullName || 'Livreur Partenaire';
    const matched = couriers.find(
      (c) => c.name.toLowerCase() === driverName.toLowerCase() || c.id === profile.uid || (c.email && c.email.toLowerCase() === (profile.email || '').toLowerCase())
    );
    if (matched) {
      setSelectedCourier({
        ...matched,
        name: driverName,
      });
    } else {
      const freshCourier = createFreshCourierEntity({
        uid: profile.uid || `c-${Date.now()}`,
        fullName: driverName,
        phone: profile.phone || '',
        email: profile.email || '',
        vehicleType: profile.vehicleType || 'Moto 125cc',
        locationCommune: profile.locationCommune,
      });
      setCouriers((prev) => [freshCourier, ...prev.filter((c) => c.id !== freshCourier.id)]);
      setSelectedCourier(freshCourier);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMessage(null);
    setIsLoading(true);
    void preloadViews(['livreur_dashboard', 'verify_email']);

    try {
      const { user, profile } = await loginWithEmailPassword(identifier, password, 'livreur');
      const resolvedRole = profile.role;
      const isVerifiedSuperAdmin = isVerifiedMasterAdminEmail(user.email, user.emailVerified);

      if (resolvedRole !== 'livreur' && !isVerifiedSuperAdmin) {
        await logoutUser();
        setUserProfile(null);
        const msg =
          resolvedRole === 'vendeur'
            ? "Ce compte est enregistré comme Vendeur. Veuillez vous connecter via l'Espace Vendeur."
            : "Ce compte n'est pas autorisé dans l'Espace Livreur.";
        setErrorMessage(msg);
        showToast(msg, 'error');
        return;
      }

      detectAndSaveLocation(user.uid, profile).catch((err) => console.warn('Erreur détection position:', err));

      setCurrentRole('livreur');
      setUserProfile(profile);
      const isAccredited = Boolean(profile.isKycVerified || profile.kycStatus === 'valide' || isVerifiedSuperAdmin);
      let loaded = null;
      try {
        const saved = localStorage.getItem(`livralink_courier_settings_${user.uid}`);
        if (saved) loaded = JSON.parse(saved);
      } catch {}
      if (!loaded) {
        loaded = createFreshCourierSettings({ ...profile, isKycVerified: isAccredited });
      }
      if (!isAccredited) {
        loaded.isAvailable = false;
      }
      try {
        localStorage.setItem(`livralink_courier_settings_${user.uid}`, JSON.stringify(loaded));
      } catch {}
      setCourierSettings(loaded);
      syncCourierIdentity({ ...profile, isKycVerified: isAccredited });
      if (!user.emailVerified) {
        setCurrentView('verify_email');
        showToast('Confirmez votre adresse e-mail pour accéder à votre Espace Livreur.', 'info');
        return;
      }
      setCurrentView('livreur_dashboard');
      showToast(
        isVerifiedSuperAdmin
          ? `Bienvenue sur votre Espace Livreur, ${profile.fullName || user.displayName || 'Super-Admin'} ! (Accès Admin actif)`
          : `Bienvenue sur votre Espace Livreur, ${profile.fullName || user.displayName || 'Coursier'} !`,
        'success'
      );
    } catch (err: any) {
      const friendlyMsg = getFirebaseAuthErrorMessage(err);
      setErrorMessage(friendlyMsg);
      showToast(friendlyMsg, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  const handleGoogleLogin = async () => {
    setIsLoading(true);
    setErrorMessage(null);
    void preloadViews(['livreur_dashboard', 'verify_email']);
    try {
      const { user, profile, location } = await loginWithGoogle('livreur');
      const resolvedRole = profile.role;
      const isVerifiedSuperAdmin = isVerifiedMasterAdminEmail(user.email, user.emailVerified);

      if (resolvedRole !== 'livreur' && !isVerifiedSuperAdmin) {
        await logoutUser();
        setUserProfile(null);
        const msg =
          resolvedRole === 'vendeur'
            ? "Ce compte Google est déjà enregistré comme Vendeur. Veuillez utiliser l'Espace Vendeur."
            : "Ce compte Google n'est pas autorisé dans l'Espace Livreur.";
        setErrorMessage(msg);
        showToast(msg, 'error');
        return;
      }

      setCurrentRole('livreur');
      setUserProfile(profile);
      const isAccredited = Boolean(profile.isKycVerified || profile.kycStatus === 'valide' || isVerifiedSuperAdmin);
      let loaded = null;
      try {
        const saved = localStorage.getItem(`livralink_courier_settings_${user.uid}`);
        if (saved) loaded = JSON.parse(saved);
      } catch {}
      if (!loaded) {
        loaded = createFreshCourierSettings({
          ...profile,
          isKycVerified: isAccredited,
          locationCommune: location?.commune || profile.locationCommune,
          locationAddress: location?.address || profile.locationAddress,
          gpsCoordinates: location?.gpsCoordinates || profile.gpsCoordinates,
        });
      }
      if (!isAccredited) {
        loaded.isAvailable = false;
      }
      try {
        localStorage.setItem(`livralink_courier_settings_${user.uid}`, JSON.stringify(loaded));
      } catch {}
      setCourierSettings(loaded);
      syncCourierIdentity({ ...profile, isKycVerified: isAccredited });
      if (!user.emailVerified) {
        setCurrentView('verify_email');
        showToast('Confirmez votre adresse e-mail pour accéder à votre Espace Livreur.', 'info');
        return;
      }
      setCurrentView('livreur_dashboard');
      showToast(
        isVerifiedSuperAdmin
          ? `Connexion Google réussie ! Bienvenue ${profile.fullName || user.displayName || 'Super-Admin'} (Espace Livreur & Admin actif).`
          : `Connexion Google réussie ! Bienvenue ${profile.fullName || user.displayName || 'Coursier'}.`,
        'success'
      );
    } catch (err: any) {
      const errorMsg = getFirebaseAuthErrorMessage(err);
      setErrorMessage(errorMsg);
      showToast(errorMsg, 'error');
    } finally {
      setIsLoading(false);
    }
  };

  return (
    <div className="min-h-full flex-1 flex flex-col justify-between bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-100 antialiased font-['Plus_Jakarta_Sans']">
      {/* Top Bar - Mobile Optimized */}
      <header className="w-full bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border-b border-slate-200/80 dark:border-slate-800 sticky top-0 z-40 px-3.5 sm:px-6 py-3 sm:py-4 shadow-2xs">
        <div className="max-w-5xl mx-auto flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 sm:gap-3">
            <BackButton />
            <button
              type="button"
              onClick={() => setCurrentView('landing')}
              className="flex items-center group min-h-[44px] transition-transform active:scale-95"
              title="Retour à l'accueil LivraLink"
            >
              <LivraLinkLogo size="md" subtitle="ESPACE LIVREUR" />
            </button>
          </div>

          <div className="flex items-center gap-2 text-xs">
            <span className="text-slate-500 dark:text-slate-400 hidden md:inline">Pas encore inscrit ?</span>
            <button
              onClick={() => {
                setCurrentRole('livreur');
                setCurrentView('register');
              }}
              className="min-h-[40px] px-3 sm:px-3.5 py-1.5 rounded-xl border border-slate-300 dark:border-slate-700 font-semibold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 active:scale-95 transition-all text-xs whitespace-nowrap shrink-0 flex items-center gap-1.5"
            >
              <UserPlus className="w-3.5 h-3.5 sm:hidden" />
              <span>Créer un compte</span>
            </button>
          </div>
        </div>
      </header>

      {/* Main Container */}
      <main className="flex-1 max-w-5xl mx-auto w-full px-3.5 sm:px-6 py-4 sm:py-10 flex items-center justify-center">
        <div className="max-w-md w-full mx-auto">
          {/* Form Card */}
          <div className="w-full">
            <div className="bg-white dark:bg-slate-900 rounded-2xl sm:rounded-3xl p-4 sm:p-7 border border-slate-200/90 dark:border-slate-800 shadow-sm space-y-4 sm:space-y-5">
              
              {/* Back Shortcut & Card Category */}
              <div className="flex items-center justify-between pb-1">
                <BackButton variant="subtle" />
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500">
                  Espace Livreur
                </span>
              </div>

              {/* Role Toggle Selector */}
              <div>
                <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-400 dark:text-slate-500 mb-1.5">
                  Type de compte
                </label>
                <div className="grid grid-cols-2 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl text-xs font-semibold gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      setCurrentRole('vendeur');
                      setCurrentView('login_vendeur');
                    }}
                    className="min-h-[42px] py-2 px-2.5 rounded-lg text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white flex items-center justify-center gap-1.5 transition-colors active:scale-95"
                  >
                    <Store className="w-4 h-4" />
                    <span className="truncate">Vendeur</span>
                  </button>
                  <button
                    type="button"
                    className="min-h-[42px] py-2 px-2.5 rounded-lg bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-400 shadow-2xs font-bold flex items-center justify-center gap-1.5 transition-all"
                  >
                    <Bike className="w-4 h-4" />
                    <span className="truncate">Livreur</span>
                  </button>
                </div>
              </div>

              {/* Form Title */}
              <div>
                <h1 className="text-lg sm:text-xl font-extrabold text-slate-900 dark:text-white tracking-tight">
                  Connexion Espace Livreur
                </h1>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Prenez des courses à proximité et encaissez vos gains.
                </p>
              </div>

              {/* Google SSO Buttons */}
              <div className="space-y-2">
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={handleGoogleLogin}
                  className="w-full min-h-[44px] py-2.5 px-3 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700/80 border border-slate-300 dark:border-slate-700 hover:border-slate-400 dark:hover:border-slate-600 rounded-xl text-xs font-bold text-slate-800 dark:text-slate-100 shadow-2xs transition-all active:scale-[0.99] flex items-center justify-center gap-2"
                >
                  <svg className="w-4 h-4 shrink-0" viewBox="0 0 24 24">
                    <path
                      fill="#4285F4"
                      d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                    />
                    <path
                      fill="#34A853"
                      d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                    />
                    <path
                      fill="#FBBC05"
                      d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                    />
                    <path
                      fill="#EA4335"
                      d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                    />
                  </svg>
                  <span className="truncate">Continuer avec Google</span>
                </button>
              </div>

              {/* Quiet Divider */}
              <div className="relative py-1 flex items-center justify-center">
                <div className="border-t border-slate-200 dark:border-slate-800 w-full"></div>
                <span className="bg-white dark:bg-slate-900 px-2.5 text-[10px] font-bold text-slate-400 dark:text-slate-500 uppercase tracking-wider absolute">
                  ou avec votre e-mail
                </span>
              </div>


              {/* Form */}
              <form onSubmit={handleLogin} className="space-y-3.5">
                {errorMessage && (
                  <div className="p-3 rounded-xl bg-red-50 dark:bg-red-950/50 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 text-xs font-medium flex items-center gap-2 animate-in fade-in">
                    <AlertCircle className="w-4 h-4 text-red-500 dark:text-red-400 shrink-0" />
                    <span className="leading-snug">{errorMessage}</span>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-bold text-slate-700 dark:text-slate-200 mb-1" htmlFor="identifier-courier">
                    Adresse e-mail
                  </label>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                      <span className="text-sm font-semibold">@</span>
                    </span>
                    <input
                      id="identifier-courier"
                      type="email"
                      value={identifier}
                      onChange={(e) => setIdentifier(e.target.value)}
                      required
                      placeholder="moussa.rider@gmail.com"
                      className="w-full min-h-[44px] pl-8 pr-3 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none transition-all"
                    />
                  </div>
                </div>

                <div>
                  <div className="flex justify-between items-center mb-1">
                    <label className="text-xs font-bold text-slate-700 dark:text-slate-200" htmlFor="password-courier">
                      Mot de passe
                    </label>
                    <button
                      type="button"
                      onClick={() => setIsForgotModalOpen(true)}
                      className="text-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:underline min-h-[32px] flex items-center"
                    >
                      Oublié ?
                    </button>
                  </div>
                  <div className="relative">
                    <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                      <Lock className="w-4 h-4" />
                    </span>
                    <input
                      id="password-courier"
                      type={showPassword ? 'text' : 'password'}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      placeholder="••••••••"
                      className="w-full min-h-[44px] pl-8 pr-10 py-2 text-xs text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none transition-all"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute inset-y-0 right-0 pr-3 flex items-center text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 min-w-[40px] justify-center"
                    >
                      {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between pt-0.5">
                  <label className="flex items-center gap-2 cursor-pointer text-xs font-medium text-slate-700 dark:text-slate-300 select-none min-h-[36px]">
                    <input
                      type="checkbox"
                      checked={rememberMe}
                      onChange={(e) => setRememberMe(e.target.checked)}
                      className="w-4 h-4 rounded border-slate-300 dark:border-slate-600 text-emerald-600 focus:ring-emerald-500"
                    />
                    <span>Se souvenir de moi</span>
                  </label>
                  <span className="text-[11px] text-slate-400 dark:text-slate-500">Session active</span>
                </div>

                <button
                  type="submit"
                  disabled={isLoading}
                  className="w-full min-h-[48px] py-3 px-4 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold text-xs sm:text-sm shadow-sm active:scale-[0.99] transition-all flex items-center justify-center gap-2"
                >
                  {isLoading ? (
                    <>
                      <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></span>
                      <span>Connexion en cours...</span>
                    </>
                  ) : (
                    <>
                      <span>Se connecter</span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </form>

              <div className="pt-2 border-t border-slate-100 dark:border-slate-800 text-center">
                <p className="text-xs text-slate-600 dark:text-slate-400">
                  Nouveau livreur ?{' '}
                  <button
                    onClick={() => {
                      setCurrentRole('livreur');
                      setCurrentView('register');
                    }}
                    className="font-bold text-emerald-700 dark:text-emerald-400 hover:underline min-h-[36px] inline-flex items-center"
                  >
                    Créer mon profil coursier
                  </button>
                </p>
              </div>
            </div>

            <CompactAppInstallBar tone="emerald" className="mt-4" />
          </div>
        </div>
      </main>

      {/* Forgot Password Modal */}
      <ForgotPasswordModal
        isOpen={isForgotModalOpen}
        onClose={() => setIsForgotModalOpen(false)}
        defaultEmail={identifier}
      />
    </div>
  );
};
