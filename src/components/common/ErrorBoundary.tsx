import React, { Component, ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, Home, RefreshCw } from 'lucide-react';
import { logErrorToRemote } from '../../services/apiClient';

interface Props {
  children: ReactNode;
  fallbackTitle?: string;
  onReset?: () => void;
}

interface State {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  errorId: string;
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    error: null,
    errorInfo: null,
    errorId: '',
  };

  public static getDerivedStateFromError(error: Error): Partial<State> {
    const bytes = new Uint8Array(4);
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      crypto.getRandomValues(bytes);
    }
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
    const errorId = `ERR-${hex}`;
    return { hasError: true, error, errorId };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    this.setState({ errorInfo });
    console.error('[CRITICAL BOUNDARY ERROR]', error, errorInfo);

    // Point 18: Log to central audit trail
    logErrorToRemote({
      message: error.message,
      source: 'React_ErrorBoundary',
      stack: error.stack,
      details: {
        componentStack: errorInfo.componentStack,
        errorId: this.state.errorId,
      },
    });
  }

  private isChunkLoadError(error: Error | null): boolean {
    const errMsg = (error?.message || '').toLowerCase();
    return (
      errMsg.includes('failed to fetch dynamically imported module') ||
      errMsg.includes('loading chunk') ||
      errMsg.includes('error loading dynamically imported module') ||
      errMsg.includes('outdated optimize dep') ||
      errMsg.includes('importing a module script failed')
    );
  }

  private handleReset = () => {
    const isChunk = this.isChunkLoadError(this.state.error);
    this.setState({ hasError: false, error: null, errorInfo: null });
    if (isChunk && 'caches' in window) {
      caches.keys().then((names) => Promise.all(names.map((n) => caches.delete(n)))).finally(() => {
        window.location.reload();
      });
      return;
    }
    if (this.props.onReset) {
      this.props.onReset();
    } else {
      window.location.reload();
    }
  };

  public render() {
    if (this.state.hasError) {
      const isChunkError = this.isChunkLoadError(this.state.error);

      return (
        <div className="min-h-[420px] flex-1 flex items-center justify-center p-6 bg-slate-50 dark:bg-slate-950 font-['Plus_Jakarta_Sans']">
          <div className="max-w-md w-full bg-white dark:bg-slate-900 rounded-3xl p-6 sm:p-8 border border-slate-200/90 dark:border-slate-800 shadow-xl text-center space-y-4">
            <div className={`w-14 h-14 mx-auto rounded-2xl ${isChunkError ? 'bg-blue-100 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400' : 'bg-amber-100/80 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400'} flex items-center justify-center shadow-xs`}>
              {isChunkError ? <RefreshCw className="w-7 h-7" /> : <AlertTriangle className="w-7 h-7" />}
            </div>

            <div className="space-y-1.5">
              <h2 className="text-xl font-extrabold text-slate-900 dark:text-white tracking-tight">
                {isChunkError ? 'Mise à jour LivraLink requise' : (this.props.fallbackTitle || 'Oups ! Un imprévu est survenu')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 leading-relaxed">
                {isChunkError
                  ? 'Une nouvelle version de LivraLink a été déployée. Vos données sont préservées, cliquez ci-dessous pour charger la dernière version.'
                  : 'Une anomalie technique a été interceptée et isolée pour protéger vos données et vos livraisons.'}
              </p>
            </div>

            {/* Error reference tag */}
            <div className="p-2.5 bg-slate-50 dark:bg-slate-800 rounded-xl border border-slate-200 dark:border-slate-700 text-left text-xs space-y-1">
              <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 font-semibold">
                <span>Réf. Diagnostic :</span>
                <span className="font-mono text-blue-600 dark:text-blue-400 font-bold">{this.state.errorId}</span>
              </div>
              <p className="font-mono text-[11px] text-slate-700 dark:text-slate-200 truncate">
                {this.state.error?.message || 'Erreur d\'exécution inattendue'}
              </p>
            </div>

            {/* Action buttons */}
            <div className="grid grid-cols-2 gap-2.5 pt-2">
              <button
                type="button"
                onClick={this.handleReset}
                className="min-h-[44px] py-2.5 px-3 bg-blue-600 hover:bg-blue-700 active:scale-95 text-white rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5 shadow-2xs"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isChunkError ? 'Mettre à jour' : 'Réessayer'}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  window.location.href = '/';
                }}
                className="min-h-[44px] py-2.5 px-3 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 active:scale-95 text-slate-700 dark:text-slate-200 rounded-xl text-xs font-bold transition-all flex items-center justify-center gap-1.5"
              >
                <Home className="w-3.5 h-3.5" />
                <span>Accueil</span>
              </button>
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
