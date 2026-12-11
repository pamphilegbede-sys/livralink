import React from 'react';
import { ArrowLeft } from 'lucide-react';
import { useApp } from '../../context/AppContext';

export interface BackButtonProps {
  onClick?: () => void;
  label?: string;
  className?: string;
  variant?: 'default' | 'subtle' | 'compact' | 'light' | 'dark';
  showLabelOnMobile?: boolean;
}

/**
 * Standardized Retour (Back) Button for PC & Mobile
 * Defaults to AppContext.navigateBack() to return to the previous page in history.
 */
export const BackButton: React.FC<BackButtonProps> = ({
  onClick,
  label = 'Retour',
  className = '',
  variant = 'default',
  showLabelOnMobile = true,
}) => {
  const { navigateBack } = useApp();

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    if (onClick) {
      onClick();
    } else {
      navigateBack();
    }
  };

  const getVariantClasses = () => {
    switch (variant) {
      case 'subtle':
        return 'border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 hover:text-slate-900 dark:hover:text-white';
      case 'light':
        return 'border border-slate-200 dark:border-slate-700 bg-white/95 dark:bg-slate-900/95 hover:bg-white dark:hover:bg-slate-800 text-slate-800 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 shadow-2xs';
      case 'dark':
        return 'border border-slate-700 bg-slate-900/90 hover:bg-slate-800 text-slate-200 hover:text-amber-300 shadow-xs';
      case 'compact':
        return 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 hover:text-blue-600 dark:hover:text-blue-400 p-1.5 sm:px-2.5 sm:py-1.5';
      case 'default':
      default:
        return 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 hover:text-blue-600 dark:hover:text-blue-400 shadow-2xs';
    }
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      className={`inline-flex items-center gap-1 sm:gap-1.5 px-2.5 sm:px-3 py-1.5 rounded-xl font-bold text-xs transition-all active:scale-95 cursor-pointer shrink-0 select-none ${getVariantClasses()} ${className}`}
      title="Retour à la page précédente"
      aria-label="Retour à la page précédente"
    >
      <ArrowLeft className="w-4 h-4 shrink-0" />
      <span className={showLabelOnMobile ? 'font-bold' : 'hidden sm:inline font-bold'}>{label}</span>
    </button>
  );
};
