import React, { useState } from 'react';
import { Headphones, X } from 'lucide-react';
import { useApp } from '../../context/AppContext';

export const DisputeResolutionModal: React.FC<{
  isOpen: boolean;
  onClose: () => void;
  orderId: string;
}> = ({ isOpen, onClose, orderId }) => {
  const { resolveDispute, deliveries } = useApp();
  const [resolution, setResolution] = useState('Numéro secondaire contacté via WhatsApp, client présent à l\'adresse voisine. Livraison en cours.');

  if (!isOpen) return null;

  const order = deliveries.find((d) => d.id === orderId);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    resolveDispute(orderId, resolution);
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/60 dark:bg-slate-950/75 backdrop-blur-sm animate-fade-in">
      <div className="bg-white dark:bg-slate-900 rounded-3xl p-6 max-w-md w-full shadow-2xl border border-red-200 dark:border-red-900/60 space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <span className="w-8 h-8 rounded-xl bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-400 flex items-center justify-center">
              <Headphones className="w-4 h-4" />
            </span>
            <div>
              <h3 className="font-bold text-slate-900 dark:text-white text-base">Intervention Superviseur Dispatch</h3>
              <p className="text-xs text-red-600 dark:text-red-400 font-semibold">Litige Course {orderId}</p>
            </div>
          </div>
          <button onClick={onClose} className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-lg">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="bg-red-50 dark:bg-red-950/40 p-3.5 rounded-2xl border border-red-200 dark:border-red-900/60 text-xs space-y-1.5 text-slate-800 dark:text-slate-100">
          <div className="flex justify-between">
            <span className="text-slate-500 dark:text-slate-400">Expéditeur :</span>
            <span className="font-bold">{order?.pickupLocation?.name || 'Boutique non renseignée'}</span>
          </div>
          <div className="flex justify-between">
            <span className="text-slate-500 dark:text-slate-400">Coursier sur place :</span>
            <span className="font-bold">
              {order?.courier?.name ? `${order.courier.name}${order.courier.phone ? ` (${order.courier.phone})` : ''}` : 'Non assigné'}
            </span>
          </div>
          <div className="flex justify-between text-red-700 dark:text-red-400 font-semibold">
            <span>Motif du blocage :</span>
            <span>Numéro destinataire injoignable (22 min)</span>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="space-y-3">
          <div>
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
              Décision de régulation / Action Superviseur
            </label>
            <textarea
              value={resolution}
              onChange={(e) => setResolution(e.target.value)}
              rows={3}
              className="w-full text-xs p-3 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 focus:ring-2 focus:ring-blue-600 outline-none text-slate-900 dark:text-slate-100"
              placeholder="Décrivez l'intervention effectuée pour débloquer le coursier..."
              required
            />
          </div>

          <div className="grid grid-cols-2 gap-3 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="py-2.5 px-4 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-semibold text-xs hover:bg-slate-50 dark:hover:bg-slate-800"
            >
              Annuler
            </button>
            <button
              type="submit"
              className="py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs shadow-md active:scale-95"
            >
              Débloquer &amp; Reprendre course
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
