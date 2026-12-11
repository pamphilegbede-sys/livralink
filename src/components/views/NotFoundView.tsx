import React from 'react';
import { useApp } from '../../context/AppContext';
import { LivraLinkLogo } from '../common/LivraLinkLogo';

export const NotFoundView: React.FC = () => {
  const { setCurrentView } = useApp();

  return (
    <div className="min-h-screen flex flex-col bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans']">
      <header className="w-full bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 h-16 flex items-center justify-between">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            setCurrentView('landing');
          }}
          className="inline-flex items-center"
          aria-label="Retour à l'accueil LivraLink"
        >
          <LivraLinkLogo size="md" subtitle="CONNECT & DELIVER" />
        </a>
      </header>

      <main className="flex-1 flex items-center justify-center px-4 py-16">
        <div className="max-w-md w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-8 text-center shadow-sm space-y-5">
          <div className="mx-auto w-14 h-14 rounded-2xl bg-blue-50 dark:bg-blue-950/60 border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 flex items-center justify-center font-extrabold text-xl">
            404
          </div>
          <div className="space-y-2">
            <h1 className="text-2xl font-extrabold text-slate-900 dark:text-white">Page introuvable</h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 leading-relaxed">
              L&apos;adresse demandée n&apos;existe pas ou n&apos;est plus disponible sur LivraLink.
            </p>
          </div>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                setCurrentView('landing');
              }}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md transition-all"
            >
              Retour à l&apos;accueil
            </a>
            <a
              href="/connexion-vendeur"
              onClick={(e) => {
                e.preventDefault();
                setCurrentView('login_vendeur');
              }}
              className="w-full sm:w-auto px-5 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-200 font-bold text-xs transition-all"
            >
              Espace Vendeur
            </a>
          </div>
        </div>
      </main>
    </div>
  );
};
