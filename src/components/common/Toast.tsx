import React from 'react';
import { AlertTriangle, CheckCircle2, Info } from 'lucide-react';
import { useApp } from '../../context/AppContext';

export const Toast: React.FC = () => {
  const { toastMessage } = useApp();

  if (!toastMessage) return null;

  const bgColors = {
    success: 'bg-[#006c49] text-white border-[#6cf8bb]/40',
    info: 'bg-[#0037b0] text-white border-[#cad3ff]/40',
    error: 'bg-[#ba1a1a] text-white border-[#ffdad6]/40',
  };

  const renderIcon = () => {
    switch (toastMessage.type) {
      case 'success':
        return <CheckCircle2 className="w-4 h-4 shrink-0" />;
      case 'error':
        return <AlertTriangle className="w-4 h-4 shrink-0" />;
      case 'info':
      default:
        return <Info className="w-4 h-4 shrink-0" />;
    }
  };

  return (
    <div className="fixed top-16 right-4 sm:right-6 z-[100] animate-bounce transition-all duration-300 pointer-events-none">
      <div
        className={`flex items-center gap-2.5 px-4 py-3 rounded-xl shadow-xl border text-sm font-semibold ${
          bgColors[toastMessage.type]
        }`}
      >
        {renderIcon()}
        <span>{toastMessage.text}</span>
      </div>
    </div>
  );
};
