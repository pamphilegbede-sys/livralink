import React, { useEffect, useState } from 'react';
import { DeliveryOrder } from '../../types';
import { AlertTriangle, CheckCircle2, RotateCcw, X } from 'lucide-react';

interface ReturnToVendorModalProps {
  isOpen: boolean;
  mode: 'echec' | 'retourne_vendeur';
  order: DeliveryOrder | null;
  onClose: () => void;
  onConfirmFailure: (orderId: string, reason: string, note: string) => void;
  onConfirmReturn: (
    orderId: string,
    payload: { receivedByName: string; returnReason: string; note: string }
  ) => void;
}

const FAILURE_REASONS = [
  'Client absent / ne s’est pas présenté',
  'Client injoignable par téléphone',
  'Refus du destinataire',
  'Adresse introuvable ou incorrecte',
  'Autre problème sur place',
];

export const ReturnToVendorModal: React.FC<ReturnToVendorModalProps> = ({
  isOpen,
  mode,
  order,
  onClose,
  onConfirmFailure,
  onConfirmReturn,
}) => {
  const [selectedReason, setSelectedReason] = useState<string>(FAILURE_REASONS[0]);
  const [receivedByName, setReceivedByName] = useState<string>('');
  const [note, setNote] = useState<string>('');
  const [errorMsg, setErrorMsg] = useState<string>('');

  useEffect(() => {
    if (!isOpen || !order) return;
    setErrorMsg('');
    setNote('');
    if (mode === 'retourne_vendeur') {
      setReceivedByName(order.merchantStoreName || order.pickupLocation?.name || '');
      const inferredReason =
        FAILURE_REASONS.find((r) =>
          (order.statusNote || '').toLowerCase().includes(r.split(' ')[0].toLowerCase())
        ) || FAILURE_REASONS[0];
      setSelectedReason(inferredReason);
    } else {
      setSelectedReason(FAILURE_REASONS[0]);
      setReceivedByName('');
    }
  }, [isOpen, mode, order]);

  if (!isOpen || !order) return null;

  const isReturn = mode === 'retourne_vendeur';

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (isReturn) {
      const cleanRecipient = receivedByName.trim();
      if (!cleanRecipient) {
        setErrorMsg('Indiquez le nom de la personne qui a réceptionné le colis retourné.');
        return;
      }
      onConfirmReturn(order.id, {
        receivedByName: cleanRecipient,
        returnReason: selectedReason,
        note: note.trim(),
      });
    } else {
      onConfirmFailure(order.id, selectedReason, note.trim());
    }
    onClose();
  };

  return (
    <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
      <div className="bg-white dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-2xl w-full max-w-md overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <div
              className={`w-9 h-9 rounded-2xl flex items-center justify-center ${
                isReturn
                  ? 'bg-purple-100 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300'
                  : 'bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300'
              }`}
            >
              {isReturn ? <RotateCcw className="w-5 h-5" /> : <AlertTriangle className="w-5 h-5" />}
            </div>
            <div>
              <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                {isReturn ? 'Confirmer le retour au vendeur' : 'Signaler un échec de livraison'}
              </h3>
              <p className="text-[11px] font-mono text-slate-500 dark:text-slate-400">
                Course {order.id} • {order.pickupLocation?.name || order.merchantStoreName || 'Boutique'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 hover:text-slate-800 dark:hover:text-white flex items-center justify-center cursor-pointer"
            aria-label="Fermer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4">
          <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
            {isReturn
              ? 'Cette action enregistre la preuve horodatée que le colis a bien été restitué au vendeur après l’échec de livraison (statut 8 : Retourné au vendeur).'
              : 'Sélectionnez le motif de l’échec. Vous pourrez ensuite confirmer la restitution du colis au vendeur avec le statut 8.'}
          </p>

          <div className="space-y-2">
            <label className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              Motif {isReturn ? 'du retour' : 'de l’échec'}
            </label>
            <div className="flex flex-wrap gap-1.5">
              {FAILURE_REASONS.map((reason) => {
                const active = selectedReason === reason;
                return (
                  <button
                    key={reason}
                    type="button"
                    onClick={() => setSelectedReason(reason)}
                    className={`px-2.5 py-1.5 rounded-xl text-[11px] font-semibold border transition-all cursor-pointer ${
                      active
                        ? isReturn
                          ? 'bg-purple-600 text-white border-purple-600'
                          : 'bg-red-600 text-white border-red-600'
                        : 'bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 border-slate-200 dark:border-slate-700 hover:border-slate-300'
                    }`}
                  >
                    {reason}
                  </button>
                );
              })}
            </div>
          </div>

          {isReturn && (
            <div className="space-y-1.5">
              <label
                htmlFor="return-recipient-name"
                className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400"
              >
                Remis à (nom du vendeur / réceptionnaire) *
              </label>
              <input
                id="return-recipient-name"
                type="text"
                value={receivedByName}
                onChange={(e) => {
                  setReceivedByName(e.target.value);
                  if (errorMsg) setErrorMsg('');
                }}
                placeholder="Ex : Nadège, gérante boutique"
                maxLength={128}
                className="w-full px-3.5 py-2.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white focus:ring-2 focus:ring-purple-600 outline-none"
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label
              htmlFor="return-modal-note"
              className="block text-[11px] font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400"
            >
              Observation / précision (optionnel)
            </label>
            <textarea
              id="return-modal-note"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              rows={2}
              maxLength={240}
              placeholder={
                isReturn
                  ? 'Ex : Colis intact remis en main propre à la boutique'
                  : 'Ex : Appelé 3 fois sans réponse au point de rendez-vous'
              }
              className="w-full px-3.5 py-2.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white focus:ring-2 focus:ring-blue-600 outline-none resize-none"
            />
          </div>

          {errorMsg && (
            <p className="text-xs font-semibold text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-950/40 px-3 py-2 rounded-xl border border-red-200 dark:border-red-900/60">
              {errorMsg}
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2.5 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold cursor-pointer"
            >
              Annuler
            </button>
            <button
              type="submit"
              className={`px-4 py-2.5 rounded-xl text-white text-xs font-extrabold inline-flex items-center gap-1.5 shadow-sm cursor-pointer active:scale-95 transition-all ${
                isReturn
                  ? 'bg-purple-600 hover:bg-purple-700'
                  : 'bg-red-600 hover:bg-red-700'
              }`}
            >
              {isReturn ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
              <span>{isReturn ? 'Valider le retour vendeur' : 'Confirmer l’échec'}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
