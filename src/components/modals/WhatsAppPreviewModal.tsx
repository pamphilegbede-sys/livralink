import React, { useState } from 'react';
import { Check, CheckCheck, Copy, MessageCircle, Send, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';

export const WhatsAppPreviewModal: React.FC = () => {
  const { isWhatsAppModalOpen, setIsWhatsAppModalOpen, whatsAppData, showToast } = useApp();
  const [copied, setCopied] = useState(false);

  if (!isWhatsAppModalOpen || !whatsAppData) return null;

  const handleCopy = () => {
    navigator.clipboard.writeText(whatsAppData.message);
    setCopied(true);
    showToast('Message WhatsApp copié dans le presse-papiers !', 'success');
    setTimeout(() => setCopied(false), 2000);
  };

  let cleanPhone = whatsAppData.phone.replace(/[^0-9]/g, '');
  if (cleanPhone.length === 8) {
    cleanPhone = '229' + cleanPhone;
  } else if (cleanPhone.startsWith('00229')) {
    cleanPhone = cleanPhone.substring(2);
  } else if (cleanPhone.length === 10 && cleanPhone.startsWith('01')) {
    cleanPhone = '229' + cleanPhone.substring(2);
  } else if (cleanPhone && !cleanPhone.startsWith('229')) {
    cleanPhone = '229' + cleanPhone;
  }
  const whatsappUrl = `https://wa.me/${cleanPhone}?text=${encodeURIComponent(whatsAppData.message)}`;
  const currentTimeLabel = new Date().toLocaleTimeString('fr-FR', {
    hour: '2-digit',
    minute: '2-digit',
  });

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 dark:bg-slate-950/75 backdrop-blur-sm animate-fade-in">
      <div className="bg-white dark:bg-slate-900 rounded-3xl p-6 max-w-md w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <span className="w-8 h-8 rounded-xl bg-emerald-500 text-white flex items-center justify-center">
              <MessageCircle className="w-4 h-4" />
            </span>
            <div>
              <h3 className="font-bold text-slate-900 dark:text-white text-base">Contact WhatsApp Direct</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">{whatsAppData.name} • {whatsAppData.phone}</p>
            </div>
          </div>
          <button
            onClick={() => setIsWhatsAppModalOpen(false)}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* WhatsApp Chat Preview Bubble */}
        <div className="bg-[#e5ddd5] dark:bg-slate-800 p-4 rounded-2xl border border-[#d1d7db] dark:border-slate-700 space-y-2 relative overflow-hidden">
          <div className="bg-white dark:bg-slate-900 rounded-2xl rounded-tl-none p-3 shadow-sm max-w-[90%] text-xs text-slate-800 dark:text-slate-100 leading-relaxed space-y-1.5 border border-slate-200 dark:border-slate-700">
            <p className="font-semibold text-emerald-800 dark:text-emerald-400 flex items-center gap-1">
              <span>LivraLink Dispatch</span>
              <span className="text-[10px] text-slate-400 font-normal">Aujourd'hui, {currentTimeLabel}</span>
            </p>
            <p className="whitespace-pre-line">{whatsAppData.message}</p>
            <div className="flex justify-end items-center gap-1 text-[10px] text-slate-400 pt-1">
              <span>{currentTimeLabel}</span>
              <CheckCheck className="w-3.5 h-3.5 text-blue-500" />
            </div>
          </div>
        </div>

        <div className="flex flex-col gap-2 pt-2">
          <a
            href={whatsappUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="w-full py-3 px-4 bg-[#25D366] hover:bg-[#128C7E] text-white rounded-xl font-bold text-xs shadow-md transition-all active:scale-95 flex items-center justify-center gap-2 no-underline"
          >
            <Send className="w-4 h-4" />
            <span>Ouvrir dans WhatsApp (+229 Bénin)</span>
          </a>
          <button
            type="button"
            onClick={handleCopy}
            className="w-full py-2.5 px-4 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-xl font-semibold text-xs transition-all active:scale-95 flex items-center justify-center gap-1.5"
          >
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copié !' : 'Copier le texte du message'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
