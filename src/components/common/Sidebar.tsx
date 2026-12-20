import React from 'react';
import {
  AlertTriangle,
  BarChart3,
  Bike,
  Crown,
  FlaskConical,
  HelpCircle,
  History,
  LayoutDashboard,
  LogOut,
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  ShieldCheck,
  Sliders,
  Store,
  ToggleRight,
  Truck,
  UserCheck,
  Users,
  Wallet,
} from 'lucide-react';
import { useApp, type AppView } from '../../context/AppContext';
import { LivraLinkLogo } from './LivraLinkLogo';
import { preloadView } from '../../utils/viewPreloader';
import { useSidebarCollapsed } from '../../hooks/useSidebarCollapsed';

const preloadHandlers = (view: AppView) => ({
  onMouseEnter: () => {
    void preloadView(view);
  },
  onFocus: () => {
    void preloadView(view);
  },
  onTouchStart: () => {
    void preloadView(view);
  },
});

export const Sidebar: React.FC = () => {
  const {
    currentView,
    setCurrentView,
    currentRole,
    setCurrentRole,
    merchantSettings,
    courierSettings,
    showToast,
    logout,
    adminActiveTab,
    setAdminActiveTab,
    deliveries,
    couriers,
    merchants,
    kycRequests,
    userProfile,
    isUserMasterAdmin,
    isAdminAuthenticated,
    firebaseUser,
    courierMissionsFilter,
    setCourierMissionsFilter,
    platformConfig,
  } = useApp();

  const { isCollapsed, toggleCollapsed } = useSidebarCollapsed();

  const isUserSuperAdmin = isUserMasterAdmin;
  const activeUid = userProfile?.uid || firebaseUser?.uid || '';
  const isSupervisory = isAdminAuthenticated && isUserMasterAdmin;

  const effectiveNavRole: 'vendeur' | 'livreur' | 'admin' =
    currentView === 'admin_console'
      ? 'admin'
      : currentView.startsWith('vendeur_')
      ? 'vendeur'
      : currentView.startsWith('livreur_')
      ? 'livreur'
      : userProfile?.role === 'vendeur' || userProfile?.role === 'livreur'
      ? userProfile.role
      : currentRole;

  const availableCourierMissionsCount = deliveries.filter(
    (d) => d.status === 'en_attente' && !d.courier && !d.courierId
  ).length;
  const activeCourierMissionsCount = deliveries.filter((d) => {
    const isOngoing = d.status === 'acceptee' || d.status === 'colis_recupere' || d.status === 'en_cours';
    if (!isOngoing) return false;
    if (isSupervisory) return true;
    return Boolean(activeUid && (d.courier?.id === activeUid || d.courierId === activeUid));
  }).length;

  const handleLogout = async () => {
    await logout();
  };

  const navItemClass = (isActive: boolean, activeVariant: 'blue' | 'emerald' | 'amber' | 'red' | 'purple' | 'indigo' | 'slate' = 'blue') => {
    const base = `w-full flex items-center ${
      isCollapsed ? 'justify-center px-2' : 'justify-between px-3'
    } py-2.5 rounded-xl text-xs transition-all cursor-pointer`;
    if (!isActive) {
      return `${base} font-semibold text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-slate-100`;
    }
    switch (activeVariant) {
      case 'emerald':
        return `${base} bg-emerald-50 dark:bg-emerald-950/80 text-emerald-700 dark:text-emerald-300 font-bold shadow-xs`;
      case 'amber':
        return `${base} bg-amber-600 text-white font-bold shadow-xs`;
      case 'red':
        return `${base} bg-red-600 text-white font-bold shadow-xs`;
      case 'purple':
        return `${base} bg-purple-600 text-white font-bold shadow-xs`;
      case 'indigo':
        return `${base} bg-indigo-600 text-white font-bold shadow-xs`;
      case 'slate':
        return `${base} bg-slate-800 text-white font-bold shadow-xs`;
      default:
        return effectiveNavRole === 'admin'
          ? `${base} bg-blue-600 text-white font-bold shadow-xs`
          : `${base} bg-blue-50 dark:bg-blue-950/80 text-blue-700 dark:text-blue-300 font-bold shadow-xs`;
    }
  };

  return (
    <aside
      aria-label="Navigation latérale"
      className={`hidden sm:flex flex-col justify-between h-screen ${
        isCollapsed ? 'sm:w-[76px]' : 'sm:w-56 lg:w-64'
      } bg-white dark:bg-slate-900 border-r border-slate-200 dark:border-slate-800 shadow-sm z-30 shrink-0 select-none sticky top-0 transition-[width,colors] duration-200 ease-in-out`}
    >
      {/* Top Part: Logo, Collapse Toggle, CTA, Navigation */}
      <div className={`flex-1 flex flex-col ${isCollapsed ? 'p-2.5' : 'p-4'} overflow-y-auto custom-scrollbar overflow-x-hidden`}>
        {/* Brand Logo & Collapse Button */}
        <div className={`flex items-center ${isCollapsed ? 'flex-col gap-2 py-2 mb-3' : 'justify-between px-1 py-2 mb-4'}`}>
          <button
            type="button"
            onClick={() => setCurrentView('landing')}
            className="inline-flex items-center group text-left transition-transform active:scale-95 cursor-pointer"
            title="Retour à l'accueil LivraLink"
          >
            <LivraLinkLogo size={isCollapsed ? 'sm' : 'md'} subtitle="CONNECT & DELIVER" showText={!isCollapsed} />
          </button>

          <div className="flex items-center gap-1.5">
            {!isCollapsed && (
              <span className="px-2 py-0.5 text-[10px] font-bold uppercase rounded-full bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800">
                {effectiveNavRole}
              </span>
            )}
            <button
              type="button"
              onClick={toggleCollapsed}
              aria-label={isCollapsed ? 'Déplier la barre latérale' : 'Réduire la barre latérale'}
              aria-expanded={!isCollapsed}
              title={isCollapsed ? 'Déplier le menu' : 'Réduire le menu'}
              className="p-1.5 rounded-lg text-slate-500 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800 hover:text-slate-900 dark:hover:text-white transition-colors cursor-pointer"
            >
              {isCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
            </button>
          </div>
        </div>

        {/* Primary Action Button / Status */}
        {effectiveNavRole === 'vendeur' && (
          <button
            type="button"
            onClick={() => setCurrentView('vendeur_new_delivery')}
            {...preloadHandlers('vendeur_new_delivery')}
            title="Nouvelle livraison"
            aria-label="Nouvelle livraison"
            className={`mb-5 w-full flex items-center justify-center gap-2 ${
              isCollapsed ? 'py-2.5 px-2' : 'py-3 px-4'
            } rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-semibold text-xs shadow-sm active:scale-95 transition-all cursor-pointer`}
          >
            <Plus className="w-4 h-4 shrink-0" />
            {!isCollapsed && <span>Nouvelle livraison</span>}
          </button>
        )}

        {effectiveNavRole === 'livreur' && (
          <div
            title={`${courierSettings.isAvailable ? 'Disponible' : 'En pause'} — ${userProfile?.locationCommune || 'Cotonou'}`}
            className={`mb-5 ${
              isCollapsed ? 'p-2.5 justify-center' : 'p-3 justify-between'
            } rounded-xl bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center`}
          >
            <div className="flex items-center gap-2">
              <span className="relative flex h-2.5 w-2.5 shrink-0">
                <span className={`animate-ping absolute inline-flex h-full w-full rounded-full ${courierSettings.isAvailable ? 'bg-emerald-400' : 'bg-slate-400'} opacity-75`}></span>
                <span className={`relative inline-flex rounded-full h-2.5 w-2.5 ${courierSettings.isAvailable ? 'bg-emerald-500' : 'bg-slate-500'}`}></span>
              </span>
              {!isCollapsed && (
                <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                  {courierSettings.isAvailable ? 'Disponible' : 'En pause'}
                </span>
              )}
            </div>
            {!isCollapsed && (
              <span className="text-[10px] font-bold text-blue-700 dark:text-blue-300 truncate">
                {userProfile?.locationCommune || 'Cotonou'}
              </span>
            )}
          </div>
        )}

        {effectiveNavRole === 'admin' && (
          <div
            title="Réseau Opérationnel"
            className={`mb-5 ${
              isCollapsed ? 'p-2.5 justify-center' : 'p-3 justify-between'
            } rounded-xl bg-slate-900 text-white flex items-center shadow-sm`}
          >
            <div className="flex items-center gap-2">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse shrink-0"></span>
              {!isCollapsed && <span className="text-xs font-bold">Réseau actif</span>}
            </div>
            {!isCollapsed && <span className="text-[10px] font-mono text-slate-400">BJ</span>}
          </div>
        )}

        {/* Navigation Tabs */}
        <nav className="space-y-1">
          {/* VENDEUR TABS */}
          {effectiveNavRole === 'vendeur' && (
            <>
              <button
                type="button"
                onClick={() => setCurrentView('vendeur_dashboard')}
                {...preloadHandlers('vendeur_dashboard')}
                title="Tableau de bord"
                className={navItemClass(currentView === 'vendeur_dashboard')}
              >
                <div className="flex items-center gap-3">
                  <LayoutDashboard className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Tableau de bord</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCurrentView('vendeur_tracking')}
                {...preloadHandlers('vendeur_tracking')}
                title="Mes Livraisons"
                className={navItemClass(currentView === 'vendeur_tracking')}
              >
                <div className="flex items-center gap-3 relative">
                  <Truck className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Mes Livraisons</span>}
                </div>
                {!isCollapsed && <span className="w-2 h-2 rounded-full bg-blue-600 animate-pulse"></span>}
              </button>

              <button
                type="button"
                onClick={() => setCurrentView('vendeur_reports')}
                {...preloadHandlers('vendeur_reports')}
                title="Rapports et statistiques"
                className={navItemClass(currentView === 'vendeur_reports')}
              >
                <div className="flex items-center gap-3">
                  <BarChart3 className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Rapports &amp; Stats</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCurrentView('vendeur_chat')}
                {...preloadHandlers('vendeur_chat')}
                title="Messagerie"
                className={navItemClass(currentView === 'vendeur_chat')}
              >
                <div className="flex items-center gap-3">
                  <MessageSquare className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Messagerie</span>}
                </div>
                {!isCollapsed && <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>}
              </button>

              <button
                type="button"
                onClick={() => setCurrentView('vendeur_settings')}
                {...preloadHandlers('vendeur_settings')}
                title="Paramètres Vendeur"
                className={navItemClass(currentView === 'vendeur_settings')}
              >
                <div className="flex items-center gap-3">
                  <Settings className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Paramètres</span>}
                </div>
              </button>

              {isUserSuperAdmin && (
                <div className="pt-2 mt-2 border-t border-amber-200 dark:border-amber-900/40 space-y-1.5">
                  {!isCollapsed && (
                    <p className="px-3 text-[10px] font-extrabold text-amber-600 dark:text-amber-400 uppercase tracking-wider mb-1">
                      Super-Admin
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setCurrentRole('livreur');
                      setCurrentView('livreur_dashboard');
                    }}
                    title="Espace Livreur"
                    className={`w-full flex items-center ${isCollapsed ? 'justify-center px-2' : 'gap-2.5 px-3'} py-2 rounded-xl text-xs font-bold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-300 hover:bg-emerald-100 border border-emerald-300/60 dark:border-emerald-700/50 transition-all cursor-pointer`}
                  >
                    <Bike className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                    {!isCollapsed && <span>Espace Livreur</span>}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (currentView === 'admin_console') {
                        setCurrentRole('vendeur');
                        setCurrentView('vendeur_dashboard');
                      } else {
                        setCurrentRole('admin');
                        setCurrentView('admin_console');
                      }
                    }}
                    title={currentView === 'admin_console' ? 'Quitter Admin' : 'Dashboard Admin'}
                    className={`w-full flex items-center ${isCollapsed ? 'justify-center px-2' : 'justify-between px-3'} py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                      currentView === 'admin_console'
                        ? 'bg-amber-500 text-slate-950 font-black shadow-md'
                        : 'bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-300 hover:bg-amber-100 border border-amber-300/60 dark:border-amber-700/50'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <Crown className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                      {!isCollapsed && <span>{currentView === 'admin_console' ? 'Quitter Admin' : 'Console Admin'}</span>}
                    </div>
                    {!isCollapsed && <span className="w-2 h-2 rounded-full bg-amber-500 animate-ping"></span>}
                  </button>
                </div>
              )}

              <div className="pt-2 mt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={handleLogout}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center px-2' : 'gap-3 px-3'} py-2.5 rounded-xl text-xs font-bold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300 transition-all active:scale-95 group cursor-pointer`}
                  title="Déconnexion"
                >
                  <LogOut className="w-[18px] h-[18px] text-red-500 shrink-0" />
                  {!isCollapsed && <span>Déconnexion</span>}
                </button>
              </div>
            </>
          )}

          {/* LIVREUR TABS */}
          {effectiveNavRole === 'livreur' && (
            <>
              <button
                type="button"
                onClick={() => setCurrentView('livreur_dashboard')}
                {...preloadHandlers('livreur_dashboard')}
                title="Tableau de bord"
                className={navItemClass(currentView === 'livreur_dashboard')}
              >
                <div className="flex items-center gap-3">
                  <LayoutDashboard className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Tableau de bord</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCourierMissionsFilter('en_attente');
                  setCurrentView('livreur_missions');
                }}
                {...preloadHandlers('livreur_missions')}
                title={`Missions disponibles${availableCourierMissionsCount > 0 ? ` (${availableCourierMissionsCount})` : ''}`}
                className={navItemClass(
                  currentView === 'livreur_missions' && (courierMissionsFilter === 'en_attente' || courierMissionsFilter === 'all'),
                  'emerald'
                )}
              >
                <div className="flex items-center gap-3 relative">
                  <Bike className="w-[18px] h-[18px] shrink-0" />
                  {isCollapsed && availableCourierMissionsCount > 0 && (
                    <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-emerald-500" />
                  )}
                  {!isCollapsed && <span>Missions disponibles</span>}
                </div>
                {!isCollapsed && availableCourierMissionsCount > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-emerald-600 text-white text-[10px] font-bold">
                    {availableCourierMissionsCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setCourierMissionsFilter('en_cours');
                  setCurrentView('livreur_missions');
                }}
                title={`Mes livraisons${activeCourierMissionsCount > 0 ? ` (${activeCourierMissionsCount})` : ''}`}
                className={navItemClass(currentView === 'livreur_missions' && courierMissionsFilter === 'en_cours')}
              >
                <div className="flex items-center gap-3 relative">
                  <Truck className="w-[18px] h-[18px] shrink-0" />
                  {isCollapsed && activeCourierMissionsCount > 0 && (
                    <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-blue-600" />
                  )}
                  {!isCollapsed && <span>Mes livraisons</span>}
                </div>
                {!isCollapsed && activeCourierMissionsCount > 0 && (
                  <span className="px-1.5 py-0.2 rounded-full bg-blue-600 text-white text-[10px] font-bold">
                    {activeCourierMissionsCount}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setCourierMissionsFilter('livree');
                  setCurrentView('livreur_missions');
                }}
                title="Historique"
                className={navItemClass(currentView === 'livreur_missions' && courierMissionsFilter === 'livree')}
              >
                <div className="flex items-center gap-3">
                  <History className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Historique</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCurrentView('livreur_wallet')}
                {...preloadHandlers('livreur_wallet')}
                title="Portefeuille & Commissions"
                className={navItemClass(currentView === 'livreur_wallet')}
              >
                <div className="flex items-center gap-3">
                  <Wallet className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Portefeuille &amp; Commissions</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => setCurrentView('livreur_chat')}
                {...preloadHandlers('livreur_chat')}
                title="Messagerie"
                className={navItemClass(currentView === 'livreur_chat')}
              >
                <div className="flex items-center gap-3">
                  <MessageSquare className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Messagerie</span>}
                </div>
                {!isCollapsed && <span className="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>}
              </button>

              <button
                type="button"
                onClick={() => setCurrentView('livreur_settings')}
                {...preloadHandlers('livreur_settings')}
                title="Paramètres Livreur"
                className={navItemClass(currentView === 'livreur_settings')}
              >
                <div className="flex items-center gap-3">
                  <Settings className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Paramètres</span>}
                </div>
              </button>

              {isUserSuperAdmin && (
                <div className="pt-2 mt-2 border-t border-amber-200 dark:border-amber-900/40 space-y-1.5">
                  {!isCollapsed && (
                    <p className="px-3 text-[10px] font-extrabold text-amber-600 dark:text-amber-400 uppercase tracking-wider mb-1">
                      Super-Admin
                    </p>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setCurrentRole('vendeur');
                      setCurrentView('vendeur_dashboard');
                    }}
                    title="Espace Vendeur"
                    className={`w-full flex items-center ${isCollapsed ? 'justify-center px-2' : 'gap-2.5 px-3'} py-2 rounded-xl text-xs font-bold bg-blue-50 dark:bg-blue-950/40 text-blue-900 dark:text-blue-300 hover:bg-blue-100 border border-blue-300/60 dark:border-blue-700/50 transition-all cursor-pointer`}
                  >
                    <Store className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                    {!isCollapsed && <span>Espace Vendeur</span>}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (currentView === 'admin_console') {
                        setCurrentRole('livreur');
                        setCurrentView('livreur_dashboard');
                      } else {
                        setCurrentRole('admin');
                        setCurrentView('admin_console');
                      }
                    }}
                    title={currentView === 'admin_console' ? 'Quitter Admin' : 'Console Admin'}
                    className={`w-full flex items-center ${isCollapsed ? 'justify-center px-2' : 'justify-between px-3'} py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                      currentView === 'admin_console'
                        ? 'bg-amber-500 text-slate-950 font-black shadow-md'
                        : 'bg-amber-50 dark:bg-amber-950/40 text-amber-900 dark:text-amber-300 hover:bg-amber-100 border border-amber-300/60 dark:border-amber-700/50'
                    }`}
                  >
                    <div className="flex items-center gap-2.5">
                      <Crown className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
                      {!isCollapsed && <span>{currentView === 'admin_console' ? 'Quitter Admin' : 'Console Admin'}</span>}
                    </div>
                    {!isCollapsed && <span className="w-2 h-2 rounded-full bg-amber-500 animate-ping"></span>}
                  </button>
                </div>
              )}

              <div className="pt-2 mt-2 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={handleLogout}
                  className={`w-full flex items-center ${isCollapsed ? 'justify-center px-2' : 'gap-3 px-3'} py-2.5 rounded-xl text-xs font-bold text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/50 hover:text-red-700 dark:hover:text-red-300 transition-all active:scale-95 group cursor-pointer`}
                  title="Déconnexion"
                >
                  <LogOut className="w-[18px] h-[18px] text-red-500 shrink-0" />
                  {!isCollapsed && <span>Déconnexion</span>}
                </button>
              </div>
            </>
          )}

          {/* ADMIN TABS */}
          {effectiveNavRole === 'admin' && (
            <>
              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('overview');
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                title="Tableau de bord"
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'overview')}
              >
                <div className="flex items-center gap-3">
                  <LayoutDashboard className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Tableau de bord</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('deliveries');
                  window.scrollTo({ top: 0, behavior: 'smooth' });
                }}
                title={`Supervision Courses (${deliveries.length})`}
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'deliveries')}
              >
                <div className="flex items-center gap-3">
                  <Truck className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Supervision Courses</span>}
                </div>
                {!isCollapsed && (
                  <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                    currentView === 'admin_console' && adminActiveTab === 'deliveries'
                      ? 'bg-white text-blue-700'
                      : 'bg-blue-600 text-white'
                  }`}>
                    {deliveries.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('users');
                }}
                title={`Utilisateurs (${couriers.length + merchants.length})`}
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'users')}
              >
                <div className="flex items-center gap-3">
                  <Users className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Utilisateurs ({couriers.length + merchants.length})</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('kyc');
                }}
                title={`Vérifications KYC (${kycRequests.filter(k => k.status === 'en_attente').length} en attente)`}
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'kyc', 'amber')}
              >
                <div className="flex items-center gap-3">
                  <ShieldCheck className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Vérifications KYC</span>}
                </div>
                {!isCollapsed && (
                  <span className={`px-1.5 py-0.2 rounded text-[10px] font-bold ${
                    currentView === 'admin_console' && adminActiveTab === 'kyc'
                      ? 'bg-white text-amber-800'
                      : 'bg-amber-100 text-amber-800'
                  }`}>
                    {kycRequests.filter(k => k.status === 'en_attente').length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('couriers');
                }}
                title={`Flotte Livreurs (${couriers.length})`}
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'couriers')}
              >
                <div className="flex items-center gap-3">
                  <Bike className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Flotte Livreurs</span>}
                </div>
                {!isCollapsed && (
                  <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                    currentView === 'admin_console' && adminActiveTab === 'couriers'
                      ? 'bg-white text-blue-700'
                      : 'bg-emerald-100 text-emerald-800'
                  }`}>
                    {couriers.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('merchants');
                }}
                title={`Boutiques Vendeurs (${merchants.length})`}
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'merchants')}
              >
                <div className="flex items-center gap-3">
                  <Store className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Boutiques Vendeurs</span>}
                </div>
                {!isCollapsed && (
                  <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                    currentView === 'admin_console' && adminActiveTab === 'merchants'
                      ? 'bg-white text-blue-700'
                      : 'bg-emerald-100 text-emerald-800'
                  }`}>
                    {merchants.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('disputes');
                }}
                title="Litiges et Support"
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'disputes', 'red')}
              >
                <div className="flex items-center gap-3">
                  <AlertTriangle className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Litiges &amp; Support</span>}
                </div>
                {!isCollapsed && (
                  <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                    currentView === 'admin_console' && adminActiveTab === 'disputes'
                      ? 'bg-white text-red-700'
                      : 'bg-red-100 text-red-700'
                  }`}>
                    {deliveries.filter(d => d.status === 'echec').length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('pricing');
                }}
                title="Tarifs et Commissions"
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'pricing')}
              >
                <div className="flex items-center gap-3">
                  <Sliders className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Tarifs &amp; Commissions</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('features');
                }}
                title="Fonctionnalités"
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'features', 'purple')}
              >
                <div className="flex items-center gap-3">
                  <ToggleRight className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Fonctionnalités</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('tests');
                }}
                title="Tests et Validations"
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'tests', 'indigo')}
              >
                <div className="flex items-center gap-3">
                  <FlaskConical className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Tests &amp; Validations</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('audit');
                }}
                title="Journal d'Audit"
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'audit', 'slate')}
              >
                <div className="flex items-center gap-3">
                  <History className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Journal d&apos;Audit</span>}
                </div>
              </button>

              <button
                type="button"
                onClick={() => {
                  setCurrentRole('admin');
                  setCurrentView('admin_console');
                  setAdminActiveTab('security');
                }}
                title="Whitelist et Sécurité"
                className={navItemClass(currentView === 'admin_console' && adminActiveTab === 'security', 'amber')}
              >
                <div className="flex items-center gap-3">
                  <UserCheck className="w-[18px] h-[18px] shrink-0" />
                  {!isCollapsed && <span>Sécurité</span>}
                </div>
              </button>
            </>
          )}
        </nav>
      </div>

      {/* Footer Navigation Tabs */}
      <div className={`${isCollapsed ? 'p-2.5' : 'p-4'} border-t border-slate-200 dark:border-slate-800 space-y-2 shrink-0 bg-white dark:bg-slate-900 transition-colors`}>
        <button
          type="button"
          onClick={() =>
            showToast(
              `Support ${platformConfig.general.appName} : ${platformConfig.emails.supportEmail} • Tél : ${platformConfig.contacts.mainPhone}`,
              'info'
            )
          }
          title="Centre d'aide"
          className={`w-full flex items-center ${isCollapsed ? 'justify-center px-2' : 'gap-3 px-3'} py-2 rounded-xl text-slate-600 dark:text-slate-400 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs font-medium transition-colors cursor-pointer`}
        >
          <HelpCircle className="w-[18px] h-[18px] shrink-0" />
          {!isCollapsed && <span>Centre d&apos;aide</span>}
        </button>
        <button
          type="button"
          onClick={handleLogout}
          className={`w-full flex items-center justify-center ${isCollapsed ? 'px-2' : 'gap-2 px-3'} py-2.5 rounded-xl text-red-600 dark:text-red-400 hover:bg-red-600 hover:text-white text-xs font-bold transition-all border border-red-200 dark:border-red-900/60 bg-red-50/60 dark:bg-red-950/30 shadow-2xs active:scale-95 group cursor-pointer`}
          title="Se déconnecter de la session"
        >
          <LogOut className="w-4 h-4 shrink-0" />
          {!isCollapsed && <span>Se déconnecter</span>}
        </button>

        {/* Profile Card */}
        {(() => {
          const courierInitials = (courierSettings.fullName || 'Coursier')
            .split(' ')
            .map((n) => n[0])
            .filter(Boolean)
            .join('')
            .toUpperCase()
            .slice(0, 2) || 'CL';

          const vendorInitials = (merchantSettings.storeName || 'Boutique')
            .split(' ')
            .map((n) => n[0])
            .filter(Boolean)
            .join('')
            .toUpperCase()
            .slice(0, 2) || 'BT';

          const profileName =
            effectiveNavRole === 'vendeur'
              ? merchantSettings.storeName
              : effectiveNavRole === 'livreur'
              ? courierSettings.fullName
              : 'Administrateur';
          const profileSub =
            effectiveNavRole === 'vendeur'
              ? 'Vendeur Certifié'
              : effectiveNavRole === 'livreur'
              ? 'Livreur Certifié'
              : 'Superviseur National';

          return (
            <div
              title={`${profileName} — ${profileSub}`}
              className={`mt-2 pt-3 border-t border-slate-200 dark:border-slate-800 flex items-center ${isCollapsed ? 'justify-center px-0' : 'gap-3 px-2'}`}
            >
              <div className="w-9 h-9 rounded-full bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 flex items-center justify-center font-bold text-xs border border-blue-200 dark:border-blue-800 shrink-0">
                {effectiveNavRole === 'vendeur' ? vendorInitials : effectiveNavRole === 'livreur' ? courierInitials : 'AD'}
              </div>
              {!isCollapsed && (
                <div className="overflow-hidden min-w-0">
                  <p className="text-xs font-bold text-slate-900 dark:text-white truncate">
                    {profileName}
                  </p>
                  <p className="text-[10px] font-bold text-emerald-600 truncate">
                    {profileSub}
                  </p>
                </div>
              )}
            </div>
          );
        })()}
      </div>
    </aside>
  );
};
