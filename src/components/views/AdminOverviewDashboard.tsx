import React, { useState, useMemo } from 'react';
import { useApp, AdminTab } from '../../context/AppContext';
import { buildMerchantReportSummaries, formatShortDateFr } from '../../utils/adminReconciliation';
import { filterItemsByTimeframe } from '../../utils/csvExport';
import {
  AlertTriangle,
  Bike,
  CreditCard,
  Crown,
  FlaskConical,
  Gavel,
  IdCard,
  RefreshCw,
  SlidersHorizontal,
  Store,
  Truck,
  Users,
} from 'lucide-react';

interface AdminOverviewDashboardProps {
  onNavigateTab?: (tab: AdminTab) => void;
}

export const AdminOverviewDashboard: React.FC<AdminOverviewDashboardProps> = ({ onNavigateTab }) => {
  const {
    deliveries,
    couriers,
    merchants,
    kycRequests,
    auditLogs,
    pricingRules,
    platformConfig,
    setAdminActiveTab,
    refreshAdminData,
    isSyncingAdminData,
    adminSyncWarnings,
  } = useApp();

  const navigateToTab = (tab: AdminTab) => {
    if (onNavigateTab) {
      onNavigateTab(tab);
    } else {
      setAdminActiveTab(tab);
    }
  };

  const [timeframe, setTimeframe] = useState<'today' | '7days' | 'month' | 'all'>('today');
  const [activityFeedFilter, setActivityFeedFilter] = useState<'all' | 'delivery' | 'finance' | 'security' | 'user'>('all');

  const filteredDeliveries = useMemo(
    () => filterItemsByTimeframe(deliveries, timeframe),
    [deliveries, timeframe]
  );

  // Indicators (scoped by selected timeframe)
  const activeDeliveries = useMemo(() => {
    return filteredDeliveries.filter(
      (d) => d.status === 'en_attente' || d.status === 'assignee' || d.status === 'acceptee' || d.status === 'colis_recupere' || d.status === 'en_cours'
    );
  }, [filteredDeliveries]);

  const pendingDeliveries = useMemo(() => filteredDeliveries.filter((d) => d.status === 'en_attente' || d.status === 'assignee'), [filteredDeliveries]);
  const inTransitDeliveries = useMemo(() => filteredDeliveries.filter((d) => d.status === 'acceptee' || d.status === 'colis_recupere' || d.status === 'en_cours'), [filteredDeliveries]);
  const deliveredOrders = useMemo(() => filteredDeliveries.filter((d) => d.status === 'livree'), [filteredDeliveries]);
  const disputeOrders = useMemo(() => filteredDeliveries.filter((d) => d.status === 'echec'), [filteredDeliveries]);

  const podSuccessRate = useMemo(() => {
    const totalFinished = deliveredOrders.length + disputeOrders.length;
    if (totalFinished === 0) return 100;
    return Math.round((deliveredOrders.length / totalFinished) * 100);
  }, [deliveredOrders, disputeOrders]);

  const totalVolumeCOD = useMemo(() => {
    return deliveredOrders.reduce((acc, curr) => acc + (curr.itemValueCOD || 0), 0);
  }, [deliveredOrders]);

  const totalDeliveryFees = useMemo(() => {
    return deliveredOrders.reduce((acc, curr) => acc + (curr.deliveryFee || 0), 0);
  }, [deliveredOrders]);

  const {
    totalPlatformCommissions,
    estimatedPlatformCommissions,
    totalVendorCommissions,
    totalServiceFees,
  } = useMemo(() => {
    const isCommissionEnabled = platformConfig?.commissions?.commissionEnabled === true;
    const configuredRatePct =
      platformConfig?.commissions?.platformCommissionPercent ?? pricingRules?.commissionRatePercent ?? 5;
    const activeRate = isCommissionEnabled ? Math.max(0, configuredRatePct) / 100 : 0;

    // Commissions livreurs réellement enregistrées (aucun calcul rétroactif sur les anciennes commandes livrées)
    const realizedCourier = deliveredOrders.reduce((acc, curr) => {
      if (curr.commissionSnapshot?.calculatedOnConfirmation === true) {
        if (curr.commissionSnapshot.commissionEnabled === false) return acc;
        return acc + Number(curr.commissionSnapshot.platformCommissionFCFA || 0);
      }
      if (curr.commissionApplied === true && typeof curr.commissionAmountFCFA === 'number') {
        return acc + Number(curr.commissionAmountFCFA || 0);
      }
      return acc;
    }, 0);

    const realizedVendor = deliveredOrders.reduce((acc, curr) => {
      if (curr.commissionSnapshot?.calculatedOnConfirmation !== true) return acc;
      if (curr.commissionSnapshot.vendorCommissionEnabled === false) return acc;
      return acc + Math.max(0, Number(curr.commissionSnapshot.vendorCommissionFCFA || 0));
    }, 0);

    const realizedService = deliveredOrders.reduce((acc, curr) => {
      if (curr.commissionSnapshot?.calculatedOnConfirmation !== true) return acc;
      if (curr.commissionSnapshot.serviceFeeEnabled === false) return acc;
      return acc + Math.max(0, Number(curr.commissionSnapshot.serviceFeeFCFA || 0));
    }, 0);

    // Estimation uniquement sur les courses non terminées lorsque la commission livreur est activée
    const estimated = isCommissionEnabled
      ? activeDeliveries.reduce((acc, curr) => {
          if (
            typeof curr.commissionSnapshot?.platformCommissionFCFA === 'number' &&
            curr.commissionSnapshot.commissionEnabled === true
          ) {
            return acc + Number(curr.commissionSnapshot.platformCommissionFCFA || 0);
          }
          return acc + Math.round((curr.deliveryFee || 0) * activeRate);
        }, 0)
      : 0;

    return {
      totalPlatformCommissions: realizedCourier,
      estimatedPlatformCommissions: estimated,
      totalVendorCommissions: realizedVendor,
      totalServiceFees: realizedService,
    };
  }, [
    deliveredOrders,
    activeDeliveries,
    platformConfig?.commissions?.commissionEnabled,
    platformConfig?.commissions?.platformCommissionPercent,
    pricingRules,
  ]);

  const totalUsersCount = useMemo(() => {
    return merchants.length + couriers.length;
  }, [merchants, couriers]);

  const activeMerchants = useMemo(() => merchants.filter((m) => m.status === 'actif'), [merchants]);
  const activeCouriers = useMemo(() => couriers.filter((c) => c.status === 'en_ligne' || c.status === 'en_course'), [couriers]);
  const pendingKycCount = useMemo(() => kycRequests.filter((k) => k.status === 'en_attente').length, [kycRequests]);

  const topCommunes = useMemo(() => {
    const counts: Record<string, { count: number; volume: number }> = {};
    filteredDeliveries.forEach((d) => {
      const commune = d.dropoffLocation.commune || 'Cotonou - Centre';
      if (!counts[commune]) counts[commune] = { count: 0, volume: 0 };
      counts[commune].count += 1;
      counts[commune].volume += d.itemValueCOD || 0;
    });

    return Object.entries(counts)
      .map(([commune, data]) => ({ commune, count: data.count, volume: data.volume }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 5);
  }, [filteredDeliveries]);

  const merchantReports = useMemo(() => {
    return buildMerchantReportSummaries(merchants, deliveries);
  }, [merchants, deliveries]);

  const newMerchantsTodayCount = useMemo(() => {
    return merchantReports.filter((r) => r.registeredToday).length;
  }, [merchantReports]);

  const activityEvents = useMemo(() => {
    const events: Array<{
      id: string;
      category: 'delivery' | 'finance' | 'security' | 'user';
      title: string;
      subtitle: string;
      time: string;
      statusText: string;
      rawDate: number;
    }> = [];

    merchants.forEach((m, idx) => {
      const parsedDate = m.createdAt ? new Date(m.createdAt).getTime() : NaN;
      const rawDate = Number.isNaN(parsedDate) ? Date.now() - idx * 7200000 : parsedDate;
      events.push({
        id: `merchant-reg-${m.id}-${idx}`,
        category: 'user',
        title: `Nouveau vendeur inscrit · ${m.storeName}`,
        subtitle: `${m.managerName} (${m.email || m.phone}) · ${m.commune} · ${m.totalOrders} courses`,
        time: formatShortDateFr(m.createdAt),
        statusText: m.status.toUpperCase(),
        rawDate,
      });
    });

    deliveries.forEach((d, idx) => {
      const parsedDeliveryTs = d.createdAt ? new Date(d.createdAt).getTime() : NaN;
      const formattedDeliveryTime =
        d.createdAt && /^\d{1,2}:\d{2}/.test(d.createdAt.trim())
          ? d.createdAt.trim()
          : formatShortDateFr(d.createdAt);
      events.push({
        id: `deliv-${d.id}-${idx}`,
        category: 'delivery',
        title: `Course ${d.id} · ${d.status === 'livree' ? 'Livrée (POD)' : d.status === 'en_cours' ? 'En livraison' : 'En attente'}`,
        subtitle: `${d.pickupLocation.commune} → ${d.dropoffLocation.commune} (${(d.itemValueCOD || 0).toLocaleString('fr-FR')} FCFA)`,
        time: formattedDeliveryTime || '—',
        statusText: d.status.toUpperCase(),
        rawDate: Number.isNaN(parsedDeliveryTs) ? Date.now() - idx * 3600000 : parsedDeliveryTs,
      });
    });

    auditLogs.forEach((log, idx) => {
      events.push({
        id: `audit-${log.id}-${idx}`,
        category: log.type === 'pricing' ? 'finance' : log.type === 'security' || log.type === 'system' ? 'security' : 'user',
        title: log.title,
        subtitle: log.details,
        time: log.timestamp || '—',
        statusText: log.type.toUpperCase(),
        rawDate: Date.now() - (idx + 1) * 1800000,
      });
    });

    return events
      .filter((ev) => {
        if (activityFeedFilter === 'all') return true;
        return ev.category === activityFeedFilter;
      })
      .sort((a, b) => (Number.isNaN(b.rawDate) ? 0 : b.rawDate) - (Number.isNaN(a.rawDate) ? 0 : a.rawDate))
      .slice(0, 8);
  }, [merchants, deliveries, auditLogs, activityFeedFilter]);

  return (
    <div className="space-y-6">
      {/* 1. Executive Top Header */}
      <section className="bg-slate-900 text-white rounded-2xl p-5 sm:p-6 shadow-sm border border-slate-800 flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-xs text-emerald-400 font-medium mb-1">
            <span className="w-2 h-2 rounded-full bg-emerald-400"></span>
            <span>Supervision en direct · {platformConfig.general.appName} ({platformConfig.general.country})</span>
          </div>
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white">
            Tour de Contrôle Admin
          </h1>
          <p className="text-xs text-slate-400 mt-0.5">
            {activeCouriers.length} coursiers actifs · Tarification {platformConfig.pricing.pricePerKmFCFA} {platformConfig.general.currency}/km · Comm. livreur{' '}
            {platformConfig.commissions.commissionEnabled
              ? `${platformConfig.commissions.platformCommissionPercent}% active`
              : `désactivée (0% · taux configuré ${platformConfig.commissions.platformCommissionPercent}%)`}{' '}
            · Validation POD
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center p-1 bg-slate-800 rounded-lg text-xs">
            <button
              type="button"
              onClick={() => setTimeframe('today')}
              className={`px-2.5 py-1 rounded-md font-medium transition-all ${
                timeframe === 'today' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Aujourd'hui
            </button>
            <button
              type="button"
              onClick={() => setTimeframe('7days')}
              className={`px-2.5 py-1 rounded-md font-medium transition-all ${
                timeframe === '7days' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              7 jours
            </button>
            <button
              type="button"
              onClick={() => setTimeframe('month')}
              className={`px-2.5 py-1 rounded-md font-medium transition-all ${
                timeframe === 'month' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              30 jours
            </button>
            <button
              type="button"
              onClick={() => setTimeframe('all')}
              className={`px-2.5 py-1 rounded-md font-medium transition-all ${
                timeframe === 'all' ? 'bg-blue-600 text-white' : 'text-slate-400 hover:text-white'
              }`}
            >
              Global
            </button>
          </div>

          <button
            type="button"
            onClick={() => refreshAdminData(false)}
            disabled={isSyncingAdminData}
            className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 font-medium text-xs shadow-2xs flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            title="Synchroniser les comptes inscrits et rapports depuis Firebase"
          >
            <RefreshCw className={`w-4 h-4 ${isSyncingAdminData ? 'animate-spin' : ''}`} />
            <span>{isSyncingAdminData ? 'Synchro...' : 'Synchroniser'}</span>
          </button>
        </div>
      </section>

      {/* Diagnostic Alert Banner for IAM / Firestore Synchronization Warnings */}
      {adminSyncWarnings.length > 0 && (
        <section className="bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-800 rounded-2xl p-4 space-y-2 text-xs text-amber-950 dark:text-amber-200 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2 font-bold">
              <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <span>Alerte de synchronisation Firebase / Backend ({adminSyncWarnings.length})</span>
            </div>
            <button
              type="button"
              onClick={() => refreshAdminData(false)}
              disabled={isSyncingAdminData}
              className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11px] cursor-pointer disabled:opacity-60"
            >
              Réessayer
            </button>
          </div>
          <ul className="list-disc pl-5 space-y-1 text-[11px] text-amber-900 dark:text-amber-300">
            {adminSyncWarnings.map((warning, idx) => (
              <li key={idx}>{warning}</li>
            ))}
          </ul>
        </section>
      )}

      {/* 2. Primary 3 Indicator Cards */}
      <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Hub 1: Livraisons Actives */}
        <div
          onClick={() => navigateToTab('deliveries')}
          className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 hover:border-blue-500 transition-colors cursor-pointer flex flex-col justify-between"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
              <span className="font-medium">FLUX OPÉRATIONNEL</span>
              <Truck className="w-4 h-4 text-blue-600" />
            </div>
            <div className="text-3xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              {activeDeliveries.length}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {pendingDeliveries.length} en attente · {inTransitDeliveries.length} en transit · {deliveredOrders.length} livrées
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500">
            <span>Taux POD :</span>
            <span className="font-semibold text-emerald-600 dark:text-emerald-400">{podSuccessRate}%</span>
          </div>
        </div>

        {/* Hub 2: Volume Total COD Livré */}
        <div
          onClick={() => navigateToTab('pricing')}
          className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 hover:border-emerald-500 transition-colors cursor-pointer flex flex-col justify-between"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
              <span className="font-medium">CA COD LIVRÉ</span>
              <CreditCard className="w-4 h-4 text-emerald-600" />
            </div>
            <div className="text-3xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              {totalVolumeCOD.toLocaleString('fr-FR')} <span className="text-sm font-normal text-slate-400">FCFA</span>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Frais livrés : {totalDeliveryFees.toLocaleString('fr-FR')} FCFA · Comm. livreurs (
              {platformConfig.commissions.commissionEnabled
                ? `${platformConfig.commissions.platformCommissionPercent}% ON`
                : 'OFF'}
              ) : +{totalPlatformCommissions.toLocaleString('fr-FR')} FCFA
              {totalVendorCommissions > 0
                ? ` · Comm. vendeurs : +${totalVendorCommissions.toLocaleString('fr-FR')} FCFA`
                : ''}
              {totalServiceFees > 0
                ? ` · Frais service : +${totalServiceFees.toLocaleString('fr-FR')} FCFA`
                : ''}
              {estimatedPlatformCommissions > 0
                ? ` · Estimée (en cours) : ~${estimatedPlatformCommissions.toLocaleString('fr-FR')} FCFA`
                : ''}
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500">
            <span>Mode d&apos;encaissement :</span>
            <span className="font-semibold text-slate-700 dark:text-slate-300">100% Cash &amp; MoMo</span>
          </div>
        </div>

        {/* Hub 3: Partenaires & Flotte */}
        <div
          onClick={() => navigateToTab('users')}
          className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 hover:border-purple-500 transition-colors cursor-pointer flex flex-col justify-between"
        >
          <div>
            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400 mb-2">
              <span className="font-medium">ÉCOSYSTÈME</span>
              <Users className="w-4 h-4 text-purple-600" />
            </div>
            <div className="text-3xl font-bold font-mono tabular-nums text-slate-900 dark:text-white">
              {totalUsersCount}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {activeMerchants.length} boutiques marchandes · {activeCouriers.length} livreurs actifs
            </p>
          </div>
          <div className="mt-4 pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500">
            <span>KYC en attente :</span>
            <span className="font-semibold text-amber-600 dark:text-amber-400">{pendingKycCount} dossiers</span>
          </div>
        </div>
      </section>

      {/* 3. Centralized Activity & Top Communes */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
            <div>
              <h2 className="font-bold text-sm text-slate-900 dark:text-white">
                Fil d'Activité en Direct
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Événements récents et journal de la plateforme</p>
            </div>

            <div className="inline-flex items-center p-1 bg-slate-100 dark:bg-slate-800 rounded-lg text-xs font-medium">
              <button
                onClick={() => setActivityFeedFilter('all')}
                className={`px-2.5 py-1 rounded-md transition-all ${
                  activityFeedFilter === 'all' ? 'bg-white dark:bg-slate-900 text-slate-900 dark:text-white shadow-2xs' : 'text-slate-500'
                }`}
              >
                Tous
              </button>
              <button
                onClick={() => setActivityFeedFilter('user')}
                className={`px-2.5 py-1 rounded-md transition-all ${
                  activityFeedFilter === 'user' ? 'bg-white dark:bg-slate-900 text-purple-600 shadow-2xs' : 'text-slate-500'
                }`}
              >
                Vendeurs
              </button>
              <button
                onClick={() => setActivityFeedFilter('delivery')}
                className={`px-2.5 py-1 rounded-md transition-all ${
                  activityFeedFilter === 'delivery' ? 'bg-white dark:bg-slate-900 text-blue-600 shadow-2xs' : 'text-slate-500'
                }`}
              >
                Courses
              </button>
              <button
                onClick={() => setActivityFeedFilter('finance')}
                className={`px-2.5 py-1 rounded-md transition-all ${
                  activityFeedFilter === 'finance' ? 'bg-white dark:bg-slate-900 text-emerald-600 shadow-2xs' : 'text-slate-500'
                }`}
              >
                Finances
              </button>
            </div>
          </div>

          <div className="divide-y divide-slate-100 dark:divide-slate-800 text-xs">
            {activityEvents.map((ev) => (
              <div key={ev.id} className="py-2.5 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-semibold text-slate-900 dark:text-white truncate">{ev.title}</div>
                  <div className="text-slate-500 dark:text-slate-400 text-[11px] truncate mt-0.5">{ev.subtitle}</div>
                </div>
                <span className="font-mono text-[11px] text-slate-400 shrink-0">{ev.time}</span>
              </div>
            ))}
          </div>
        </div>

        <div className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 space-y-4">
          <div className="pb-3 border-b border-slate-100 dark:border-slate-800">
            <h2 className="font-bold text-sm text-slate-900 dark:text-white">Top Communes</h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">Répartition du volume des courses</p>
          </div>

          <div className="space-y-3 text-xs">
            {topCommunes.map((comm) => (
              <div key={comm.commune} className="space-y-1">
                <div className="flex items-center justify-between font-medium text-slate-800 dark:text-slate-200">
                  <span>{comm.commune}</span>
                  <span className="font-mono">{comm.count} courses</span>
                </div>
                <div className="w-full bg-slate-100 dark:bg-slate-800 rounded-full h-1.5 overflow-hidden">
                  <div
                    className="bg-blue-600 h-1.5 rounded-full"
                    style={{
                      width: `${Math.min(100, Math.round((comm.count / Math.max(1, filteredDeliveries.length)) * 100))}%`,
                    }}
                  ></div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* 3b. Rapports & Inscriptions Vendeurs en Direct */}
      <section className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
          <div>
            <h2 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
              <Store className="w-4 h-4 text-emerald-600" />
              <span>Rapports Vendeurs &amp; Nouvelles Inscriptions ({merchantReports.length})</span>
              {newMerchantsTodayCount > 0 && (
                <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold">
                  +{newMerchantsTodayCount} aujourd'hui
                </span>
              )}
            </h2>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              Suivi consolidé des boutiques enregistrées, commandes, frais générés et volumes COD
            </p>
          </div>
          <button
            type="button"
            onClick={() => navigateToTab('merchants')}
            className="px-3 py-1.5 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 text-slate-800 dark:text-slate-200 text-xs font-bold transition-colors cursor-pointer self-start sm:self-auto"
          >
            Voir toutes les boutiques ›
          </button>
        </div>

        {merchantReports.length === 0 ? (
          <div className="py-6 text-center text-xs text-slate-500">
            Aucun vendeur enregistré synchronisé pour le moment. Cliquez sur « Synchroniser » pour charger depuis Firebase.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs min-w-[640px]">
              <thead>
                <tr className="bg-slate-50 dark:bg-slate-800/60 text-[11px] font-bold text-slate-500 uppercase border-b border-slate-200 dark:border-slate-800">
                  <th className="py-2.5 px-3">Boutique &amp; Vendeur</th>
                  <th className="py-2.5 px-3">Contact</th>
                  <th className="py-2.5 px-3">Inscription</th>
                  <th className="py-2.5 px-3">Courses (Livrées)</th>
                  <th className="py-2.5 px-3">CA COD livré</th>
                  <th className="py-2.5 px-3">Frais livrés</th>
                  <th className="py-2.5 px-3">Statut</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                {merchantReports.slice(0, 8).map((rep) => (
                  <tr key={rep.merchant.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40 transition-colors">
                    <td className="py-2.5 px-3">
                      <div className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                        <span>{rep.merchant.storeName}</span>
                        {rep.registeredToday && (
                          <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 text-[9px] font-bold">
                            NOUVEAU
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-slate-500">{rep.merchant.managerName}</div>
                    </td>
                    <td className="py-2.5 px-3">
                      <div className="font-mono text-slate-700 dark:text-slate-300">{rep.merchant.email || 'N/A'}</div>
                      <div className="text-[10px] text-slate-400">{rep.merchant.phone}</div>
                    </td>
                    <td className="py-2.5 px-3 text-slate-600 dark:text-slate-400">
                      {formatShortDateFr(rep.merchant.createdAt)}
                    </td>
                    <td className="py-2.5 px-3 font-mono font-bold text-slate-900 dark:text-white">
                      {rep.totalOrders} ({rep.deliveredOrders} livrées)
                    </td>
                    <td className="py-2.5 px-3 font-mono font-bold text-emerald-600">
                      <div>{rep.totalVolumeCOD.toLocaleString('fr-FR')} FCFA</div>
                      {rep.allOrdersVolumeCOD !== rep.totalVolumeCOD && (
                        <div className="text-[10px] font-normal text-slate-400">
                          Toutes commandes : {rep.allOrdersVolumeCOD.toLocaleString('fr-FR')} F
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3 font-mono text-blue-600 font-semibold">
                      <div>{rep.totalDeliveryFees.toLocaleString('fr-FR')} FCFA</div>
                      {rep.allOrdersDeliveryFees !== rep.totalDeliveryFees && (
                        <div className="text-[10px] font-normal text-slate-400">
                          Toutes commandes : {rep.allOrdersDeliveryFees.toLocaleString('fr-FR')} F
                        </div>
                      )}
                    </td>
                    <td className="py-2.5 px-3">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          rep.merchant.status === 'actif'
                            ? 'bg-emerald-100 text-emerald-800'
                            : rep.merchant.status === 'suspendu'
                            ? 'bg-red-100 text-red-800'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {rep.merchant.status === 'actif' ? 'Actif' : rep.merchant.status === 'suspendu' ? 'Suspendu' : 'En attente'}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {/* 4. Quick Modules Grid */}
      <section className="bg-white dark:bg-slate-900 rounded-2xl p-5 border border-slate-200 dark:border-slate-800 space-y-3">
        <div className="text-xs font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider">
          Modules d'Administration
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 text-xs">
          <button
            type="button"
            onClick={() => navigateToTab('deliveries')}
            className="p-3 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <Truck className="w-4 h-4 text-blue-600" />
            <span className="font-medium text-slate-800 dark:text-slate-200">Courses ({deliveries.length})</span>
          </button>

          <button
            type="button"
            onClick={() => navigateToTab('couriers')}
            className="p-3 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <Bike className="w-4 h-4 text-blue-600" />
            <span className="font-medium text-slate-800 dark:text-slate-200">Livreurs ({couriers.length})</span>
          </button>

          <button
            type="button"
            onClick={() => navigateToTab('merchants')}
            className="p-3 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <Store className="w-4 h-4 text-emerald-600" />
            <span className="font-medium text-slate-800 dark:text-slate-200">Vendeurs ({merchants.length})</span>
          </button>

          <button
            type="button"
            onClick={() => navigateToTab('features')}
            className="p-3 bg-amber-50 dark:bg-amber-950/40 hover:bg-amber-100/60 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <Crown className="w-4 h-4 text-amber-600" />
            <span className="font-medium text-amber-900 dark:text-amber-200">Directeur</span>
          </button>

          <button
            type="button"
            onClick={() => navigateToTab('kyc')}
            className="p-3 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <IdCard className="w-4 h-4 text-purple-600" />
            <span className="font-medium text-slate-800 dark:text-slate-200">KYC ({pendingKycCount})</span>
          </button>

          <button
            type="button"
            onClick={() => navigateToTab('pricing')}
            className="p-3 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <SlidersHorizontal className="w-4 h-4 text-emerald-600" />
            <span className="font-medium text-slate-800 dark:text-slate-200">Tarifs</span>
          </button>

          <button
            type="button"
            onClick={() => navigateToTab('disputes')}
            className="p-3 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <Gavel className="w-4 h-4 text-red-600" />
            <span className="font-medium text-slate-800 dark:text-slate-200">Litiges ({disputeOrders.length})</span>
          </button>

          <button
            type="button"
            onClick={() => navigateToTab('tests')}
            className="p-3 bg-slate-50 dark:bg-slate-800/60 hover:bg-slate-100 dark:hover:bg-slate-800 rounded-xl flex flex-col items-center justify-center gap-1 cursor-pointer transition-colors"
          >
            <FlaskConical className="w-4 h-4 text-indigo-600" />
            <span className="font-medium text-slate-800 dark:text-slate-200">Tests</span>
          </button>
        </div>
      </section>
    </div>
  );
};
