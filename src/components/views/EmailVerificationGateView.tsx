import React, { useEffect, useState } from 'react';
import {
  MailCheck,
  RefreshCw,
  Send,
  LogOut,
  ShieldCheck,
  AlertCircle,
  CheckCircle2,
} from 'lucide-react';
import { useApp } from '../../context/AppContext';
import { logoutUser } from '../../firebase/authService';
import { LivraLinkLogo } from '../common/LivraLinkLogo';
import { isVerifiedMasterAdminEmail } from '../../utils/deliveryIsolation';

const RESEND_COOLDOWN_SECONDS = 60;

export const EmailVerificationGateView: React.FC = () => {
  const {
    firebaseUser,
    userProfile,
    setCurrentView,
    refreshEmailVerification,
    resendVerificationEmail,
    showToast,
  } = useApp();

  const [isChecking, setIsChecking] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [cooldownSeconds, setCooldownSeconds] = useState(0);
  const [feedback, setFeedback] = useState<{
    type: 'info' | 'success' | 'error';
    message: string;
  } | null>(null);

  useEffect(() => {
    if (cooldownSeconds <= 0) return;
    const timer = window.setInterval(() => {
      setCooldownSeconds((prev) => (prev > 1 ? prev - 1 : 0));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldownSeconds]);

  const userEmail = firebaseUser?.email || userProfile?.email || '';
  const roleLabel =
    userProfile?.role === 'livreur'
      ? 'Espace Livreur'
      : userProfile?.role === 'admin'
      ? 'Administration'
      : 'Espace Vendeur';

  const navigateToVerifiedSpace = () => {
    const isMaster = isVerifiedMasterAdminEmail(userEmail, true);
    if (isMaster || userProfile?.role === 'admin') {
      setCurrentView('admin_console');
    } else if (userProfile?.role === 'livreur') {
      setCurrentView('livreur_dashboard');
    } else {
      setCurrentView('vendeur_dashboard');
    }
  };

  const handleCheckVerification = async () => {
    setIsChecking(true);
    setFeedback(null);
    try {
      const verified = await refreshEmailVerification();
      if (verified) {
        setFeedback({
          type: 'success',
          message: 'Adresse e-mail confirmée. Redirection vers votre espace...',
        });
        showToast('Adresse e-mail vérifiée. Accès activé.', 'success');
        navigateToVerifiedSpace();
      } else {
        setFeedback({
          type: 'info',
          message:
            'Adresse pas encore confirmée. Cliquez sur le lien reçu dans votre boîte e-mail (vérifiez aussi les spams), puis réessayez.',
        });
      }
    } catch {
      setFeedback({
        type: 'error',
        message: 'Impossible de vérifier le statut pour le moment. Réessayez dans quelques secondes.',
      });
    } finally {
      setIsChecking(false);
    }
  };

  const handleResendEmail = async () => {
    if (cooldownSeconds > 0 || isResending) return;
    setIsResending(true);
    setFeedback(null);
    try {
      const result = await resendVerificationEmail();
      if (result.ok) {
        setCooldownSeconds(RESEND_COOLDOWN_SECONDS);
        setFeedback({
          type: 'success',
          message: result.message,
        });
        showToast('Lien de vérification renvoyé.', 'success');
      } else {
        setFeedback({
          type: 'error',
          message: result.message,
        });
        showToast(result.message, 'error');
      }
    } finally {
      setIsResending(false);
    }
  };

  const handleLogout = async () => {
    await logoutUser();
    setCurrentView('landing');
  };

  return (
    <div className="min-h-screen flex flex-col justify-between bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100">
      <header className="w-full border-b border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-900/95 px-4 sm:px-8 py-4">
        <div className="max-w-4xl mx-auto flex items-center justify-between gap-4">
          <LivraLinkLogo size="md" subtitle="VÉRIFICATION E-MAIL" />
          <button
            type="button"
            onClick={handleLogout}
            className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 border border-slate-200 dark:border-slate-700 transition-colors cursor-pointer"
          >
            <LogOut className="w-4 h-4" />
            <span>Se déconnecter</span>
          </button>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-4 sm:p-8">
        <div className="w-full max-w-lg bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-sm p-6 sm:p-8 space-y-6">
          <div className="flex items-start gap-4">
            <div className="w-12 h-12 rounded-xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 flex items-center justify-center text-blue-700 dark:text-blue-400 shrink-0">
              <MailCheck className="w-6 h-6" />
            </div>
            <div className="space-y-1">
              <p className="text-xs font-semibold text-blue-700 dark:text-blue-400">
                {roleLabel} · Activation requise
              </p>
              <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-slate-900 dark:text-white">
                Confirmez votre adresse e-mail
              </h1>
            </div>
          </div>

          <div className="rounded-xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700 p-4 space-y-2 text-sm text-slate-700 dark:text-slate-300">
            <p>
              Pour protéger votre compte, vous devez confirmer votre adresse e-mail avant d’accéder à LivraLink.
            </p>
            {userEmail && (
              <p className="font-semibold text-slate-900 dark:text-white break-all">
                Adresse concernée : {userEmail}
              </p>
            )}
          </div>

          {feedback && (
            <div
              className={`rounded-xl border p-3.5 text-sm flex items-start gap-2.5 ${
                feedback.type === 'success'
                  ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-200'
                  : feedback.type === 'error'
                  ? 'bg-red-50 dark:bg-red-950/40 border-red-200 dark:border-red-800 text-red-800 dark:text-red-200'
                  : 'bg-blue-50 dark:bg-blue-950/40 border-blue-200 dark:border-blue-800 text-blue-800 dark:text-blue-200'
              }`}
            >
              {feedback.type === 'success' ? (
                <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
              )}
              <span>{feedback.message}</span>
            </div>
          )}

          <div className="space-y-3">
            <button
              type="button"
              onClick={handleCheckVerification}
              disabled={isChecking}
              className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-semibold text-sm transition-colors cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${isChecking ? 'animate-spin' : ''}`} />
              <span>{isChecking ? 'Vérification en cours...' : "J'ai vérifié mon e-mail"}</span>
            </button>

            <button
              type="button"
              onClick={handleResendEmail}
              disabled={isResending || cooldownSeconds > 0}
              className="w-full min-h-[46px] inline-flex items-center justify-center gap-2 px-4 py-3 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-60 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 font-semibold text-sm transition-colors cursor-pointer"
            >
              <Send className="w-4 h-4" />
              <span>
                {isResending
                  ? 'Envoi en cours...'
                  : cooldownSeconds > 0
                  ? `Renvoyer le lien (${cooldownSeconds} s)`
                  : "Renvoyer l'e-mail de vérification"}
              </span>
            </button>
          </div>

          <div className="pt-2 border-t border-slate-200 dark:border-slate-800 flex items-center gap-2 text-xs text-slate-500 dark:text-slate-400">
            <ShieldCheck className="w-4 h-4 text-slate-400 shrink-0" />
            <span>
              Vérifiez votre dossier courrier indésirable ou spam si le message n’apparaît pas après quelques minutes.
            </span>
          </div>
        </div>
      </main>
    </div>
  );
};
