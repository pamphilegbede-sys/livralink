import React, { useState } from 'react';
import { useApp } from '../../context/AppContext';
import { Header } from '../common/Header';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { filterVendorDeliveries, buildVendorDeliveryCsv } from '../../utils/deliveryIsolation';
import { buildVendorPdfReportBytes } from '../../utils/pdfReportGenerator';
import { filterItemsByTimeframe } from '../../utils/csvExport';
import {
  BadgeCheck,
  Banknote,
  CheckCircle2,
  Download,
  FileSpreadsheet,
  MapPin,
  Receipt,
  Share2,
  TrendingUp,
  Truck,
} from 'lucide-react';

export const VendeurReports: React.FC = () => {
  const {
    deliveries,
    showToast,
    firebaseUser,
    userProfile,
    merchantSettings,
    isAdminAuthenticated,
    isUserMasterAdmin,
    isDirectorModeActive,
    directorTargetId,
    directorTargetName,
    platformConfig,
  } = useApp();
  const [timeRange, setTimeRange] = useState<'today' | 'week' | 'month' | 'year'>('week');

  // Isolation stricte des livraisons pour les rapports (par UID uniquement)
  const merchantDeliveries = filterVendorDeliveries(deliveries, {
    userProfile,
    firebaseUserUid: firebaseUser?.uid,
    isAdminAuthenticated,
    isUserMasterAdmin,
    isDirectorModeActive,
    directorTargetId,
    directorTargetName,
  });

  // Filtrage effectif par période sélectionnée (timezone Africa/Porto-Novo)
  const periodDeliveries = filterItemsByTimeframe(merchantDeliveries, timeRange);

  const totalOrders = periodDeliveries.length;
  const deliveredList = periodDeliveries.filter((d) => d.status === 'livree');
  const deliveredOrders = deliveredList.length;
  const deliverySuccessRate = totalOrders > 0 ? Math.round((deliveredOrders / totalOrders) * 100) : 0;
  const totalCODCollected = deliveredList
    .reduce((sum, d) => sum + (d.itemValueCOD || 0), 0);
  const totalDeliveryFees = deliveredList
    .reduce((sum, d) => sum + (d.deliveryFee || 0), 0);

  // Calcul dynamique des canaux d'acquisition
  const channelCounts = periodDeliveries.reduce((acc, d) => {
    const channel = d.channel || 'WhatsApp';
    acc[channel] = (acc[channel] || 0) + (d.itemValueCOD || d.deliveryFee || 2000);
    return acc;
  }, {} as Record<string, number>);

  const totalChannelVolume = Object.values(channelCounts).reduce((a, b) => a + b, 0);

  // Calcul dynamique des communes de destination
  const communeCounts = periodDeliveries.reduce((acc, d) => {
    const commune = d.dropoffLocation?.commune || 'Cotonou';
    acc[commune] = (acc[commune] || 0) + 1;
    return acc;
  }, {} as Record<string, number>);

  const sortedCommunes = Object.entries(communeCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3);

  const handleExportPDF = () => {
    try {
      const rangeLabels: Record<'today' | 'week' | 'month' | 'year', string> = {
        today: "Aujourd'hui",
        week: '7 derniers jours',
        month: 'Ce mois',
        year: 'Annee complete',
      };
      const { pdfBytes, filename } = buildVendorPdfReportBytes({
        storeName: merchantSettings.storeName || userProfile?.storeName || 'Boutique LivraLink',
        timeRangeLabel: rangeLabels[timeRange],
        totalOrders,
        deliveredOrders,
        deliverySuccessRate,
        totalCODCollected,
        totalDeliveryFees,
        deliveries: periodDeliveries,
      });
      const blob = new Blob([pdfBytes as unknown as BlobPart], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      showToast(`Rapport PDF téléchargé (${periodDeliveries.length} course${periodDeliveries.length > 1 ? 's' : ''}) !`, 'success');
    } catch (err: any) {
      showToast(err?.message || 'Erreur lors de la génération du rapport PDF.', 'error');
    }
  };

  const handleExportExcel = () => {
    const activeUid = userProfile?.uid || firebaseUser?.uid;
    const { csvContent, exportedCount, filename } = buildVendorDeliveryCsv(
      periodDeliveries,
      activeUid,
      merchantSettings.storeName,
      isAdminAuthenticated || isDirectorModeActive
    );
    if (exportedCount === 0) {
      showToast('Aucune expédition à exporter sur cette période.', 'info');
      return;
    }
    const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    showToast(`Fichier CSV/Excel exporté (${exportedCount} course${exportedCount > 1 ? 's' : ''}) !`, 'success');
  };

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans']">
      {/* Sidebar Desktop */}
      <Sidebar />

      {/* Main Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950">
        {/* Top Header */}
        <Header
          title="Rapports & Statistiques"
          subtitle="Analytiques des ventes, performance logistique et encaissements"
        />

        {/* Scrollable Canvas */}
        <main className="flex-1 overflow-y-auto custom-scrollbar p-4 md:p-8 space-y-6 pb-28 md:pb-8">
          {/* Header Controls */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white dark:bg-slate-900 p-4 sm:p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs">
            <div className="flex items-center gap-3">
              <div className="flex items-center gap-2">
                <span className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 inline-flex">
                  <TrendingUp className="w-5 h-5" />
                </span>
                <div>
                  <h1 className="text-lg font-bold text-slate-900 dark:text-white">Rapports &amp; Performance Vendeur</h1>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Vue analytique consolidée de vos flux de livraison</p>
                </div>
              </div>
            </div>

            <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5 w-full sm:w-auto">
              {/* Period Switcher */}
              <div className="bg-slate-100 dark:bg-slate-800 p-1 rounded-xl flex items-center justify-between sm:justify-start gap-1 text-xs font-semibold text-slate-600 dark:text-slate-300">
                <button
                  type="button"
                  onClick={() => setTimeRange('today')}
                  className={`flex-1 sm:flex-initial text-center px-3 py-2 sm:py-1.5 rounded-lg transition-colors ${timeRange === 'today' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs font-bold' : 'hover:text-slate-900 dark:hover:text-white'}`}
                >
                  Aujourd'hui
                </button>
                <button
                  type="button"
                  onClick={() => setTimeRange('week')}
                  className={`flex-1 sm:flex-initial text-center px-3 py-2 sm:py-1.5 rounded-lg transition-colors ${timeRange === 'week' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs font-bold' : 'hover:text-slate-900 dark:hover:text-white'}`}
                >
                  7 jours
                </button>
                <button
                  type="button"
                  onClick={() => setTimeRange('month')}
                  className={`flex-1 sm:flex-initial text-center px-3 py-2 sm:py-1.5 rounded-lg transition-colors ${timeRange === 'month' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs font-bold' : 'hover:text-slate-900 dark:hover:text-white'}`}
                >
                  Ce mois
                </button>
                <button
                  type="button"
                  onClick={() => setTimeRange('year')}
                  className={`flex-1 sm:flex-initial text-center px-3 py-2 sm:py-1.5 rounded-lg transition-colors ${timeRange === 'year' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs font-bold' : 'hover:text-slate-900 dark:hover:text-white'}`}
                >
                  Année
                </button>
              </div>

              {/* Export Buttons */}
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleExportExcel}
                  className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs rounded-xl transition-all flex items-center justify-center gap-1.5 active:scale-95"
                >
                  <FileSpreadsheet className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                  <span>Export Excel</span>
                </button>
                <button
                  type="button"
                  onClick={handleExportPDF}
                  className="min-h-[44px] flex-1 sm:flex-initial px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs rounded-xl shadow-xs transition-all flex items-center justify-center gap-1.5 active:scale-95"
                >
                  <Download className="w-4 h-4" />
                  <span>Rapport PDF</span>
                </button>
              </div>
            </div>
          </div>

          {/* 4 Financial & Operational KPIs */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* Chiffre d'Affaires COD */}
            <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                <span>TOTAL ENCAISSÉ (COD)</span>
                <span className="p-1.5 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-lg inline-flex">
                  <Banknote className="w-4 h-4" />
                </span>
              </div>
              <div className="text-xl sm:text-2xl lg:text-3xl font-black text-slate-900 dark:text-white leading-tight">
                {totalCODCollected.toLocaleString('fr-FR')} <span className="text-xs font-bold text-slate-400 dark:text-slate-500">FCFA</span>
              </div>
              <div className="flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400 font-bold">
                <BadgeCheck className="w-3.5 h-3.5" />
                <span>{deliveredOrders} commande{deliveredOrders > 1 ? 's' : ''} livrée{deliveredOrders > 1 ? 's' : ''}</span>
              </div>
            </div>

            {/* Taux de Réussite */}
            <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                <span>TAUX DE RÉUSSITE</span>
                <span className="p-1.5 bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 rounded-lg inline-flex">
                  <CheckCircle2 className="w-4 h-4" />
                </span>
              </div>
              <div className="text-xl sm:text-2xl lg:text-3xl font-black text-blue-900 dark:text-blue-300 leading-tight">
                {deliverySuccessRate}%
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium">
                {deliveredOrders} livrées avec preuve POD conforme
              </p>
            </div>

            {/* Total Courses */}
            <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                <span>EXPÉDITIONS TRAITÉES</span>
                <span className="p-1.5 bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 rounded-lg inline-flex">
                  <Truck className="w-4 h-4" />
                </span>
              </div>
              <div className="text-xl sm:text-2xl lg:text-3xl font-black text-slate-900 dark:text-white leading-tight">
                {totalOrders}
              </div>
              <p className="text-[11px] text-indigo-600 dark:text-indigo-400 font-semibold">
                {Math.max(0, totalOrders - deliveredOrders)} en cours / attente · {deliveredOrders} livrée{deliveredOrders > 1 ? 's' : ''}
              </p>
            </div>

            {/* Frais Logistiques */}
            <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-2">
              <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 font-semibold">
                <span>FRAIS LIVRAISON (LIVRÉES)</span>
                <span className="p-1.5 bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 rounded-lg inline-flex">
                  <Receipt className="w-4 h-4" />
                </span>
              </div>
              <div className="text-xl sm:text-2xl lg:text-3xl font-black text-slate-900 dark:text-white leading-tight">
                {totalDeliveryFees.toLocaleString('fr-FR')} <span className="text-xs font-bold text-slate-400 dark:text-slate-500">FCFA</span>
              </div>
              <p className="text-[11px] text-amber-700 dark:text-amber-400 font-medium">
                {platformConfig?.commissions?.vendorCommissionEnabled && (platformConfig.commissions.vendorCommissionPercent || 0) > 0
                  ? `Commission vendeur : ${platformConfig.commissions.vendorCommissionPercent}%`
                  : 'Commission vendeur : 0% (Aucune retenue vendeur)'}
                {platformConfig?.commissions?.serviceFeeEnabled && (platformConfig.commissions.serviceFeePercent || 0) > 0
                  ? ` · Frais service : ${platformConfig.commissions.serviceFeePercent}%`
                  : ''}
              </p>
            </div>
          </div>

          {/* Breakdown Charts Grid */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Performance par Canal Social & E-commerce */}
            <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-bold text-slate-900 dark:text-white text-sm">Ventes par Canal d'Acquisition</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Volume de commandes expédiées par réseau</p>
                </div>
                <span className="p-2 bg-slate-50 dark:bg-slate-800 rounded-xl text-slate-600 dark:text-slate-300 inline-flex">
                  <Share2 className="w-4 h-4" />
                </span>
              </div>

              <div className="space-y-3.5 pt-2">
                {Object.keys(channelCounts).length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400 dark:text-slate-500">
                    <p className="font-semibold text-slate-700 dark:text-slate-300">Aucune expédition pour le moment</p>
                    <p>Vos ventes par canal s'afficheront au fur et à mesure.</p>
                  </div>
                ) : (
                  Object.entries(channelCounts).map(([ch, vol], idx) => {
                    const pct = totalChannelVolume > 0 ? Math.round((vol / totalChannelVolume) * 100) : 0;
                    const colors = ['bg-emerald-500', 'bg-pink-500', 'bg-slate-900 dark:bg-slate-400', 'bg-blue-500'];
                    const color = colors[idx % colors.length];

                    return (
                      <div key={ch}>
                        <div className="flex items-center justify-between text-xs font-semibold text-slate-700 dark:text-slate-300 mb-1">
                          <span className="flex items-center gap-1.5">
                            <span className={`w-2.5 h-2.5 rounded-full ${color}`}></span>
                            <span>{ch} ({pct}%)</span>
                          </span>
                          <span className="font-bold text-slate-900 dark:text-white">{vol.toLocaleString('fr-FR')} FCFA</span>
                        </div>
                        <div className="w-full bg-slate-100 dark:bg-slate-800 h-2.5 rounded-full overflow-hidden">
                          <div className={`${color} h-full rounded-full`} style={{ width: `${pct}%` }}></div>
                        </div>
                      </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Répartition par Zone Géographique */}
            <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="font-bold text-slate-900 dark:text-white text-sm">Top Communes de Destination</h3>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Concentration géographique de vos acheteurs</p>
                </div>
                <span className="p-2 bg-slate-50 dark:bg-slate-800 rounded-xl text-slate-600 dark:text-slate-300 inline-flex">
                  <MapPin className="w-4 h-4" />
                </span>
              </div>

              <div className="space-y-3 pt-2">
                {sortedCommunes.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400 dark:text-slate-500">
                    <p className="font-semibold text-slate-700 dark:text-slate-300">Aucune zone enregistrée</p>
                    <p>Vos top communes de livraison apparaîtront après vos premières ventes.</p>
                  </div>
                ) : (
                  sortedCommunes.map(([commune, count], idx) => {
                    const pct = totalOrders > 0 ? Math.round((count / totalOrders) * 100) : 0;
                    return (
                      <div key={commune} className="flex items-center justify-between gap-3 p-3 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-100 dark:border-slate-700">
                        <div className="flex items-center gap-2.5 min-w-0 flex-1">
                          <span className="w-7 h-7 rounded-xl bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-extrabold text-xs flex items-center justify-center shrink-0">
                            {idx + 1}
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-bold text-slate-900 dark:text-white truncate">{commune}</div>
                            <div className="text-[10px] text-slate-500 dark:text-slate-400">{count} commande{count > 1 ? 's' : ''}</div>
                          </div>
                        </div>
                        <span className="text-xs font-black text-blue-700 dark:text-blue-300 shrink-0 bg-blue-50 dark:bg-blue-950/50 px-2 py-1 rounded-lg border border-blue-100 dark:border-blue-800">{pct}% des colis</span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <MobileBottomNav />
    </div>
  );
};
