import React, { useEffect, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion, useReducedMotion } from 'motion/react';
import { BatteryFull, Signal, Wifi } from 'lucide-react';
import { AppProvider, useApp, type AppView } from './context/AppContext';
import { Toast } from './components/common/Toast';
import { ErrorBoundary } from './components/common/ErrorBoundary';
import { FullViewSkeleton } from './components/common/LoadingSkeleton';
import { PlatformBroadcastBanner } from './components/common/PlatformBroadcastBanner';
import { PriorityMissionNotificationBanner } from './components/common/PriorityMissionNotificationBanner';
import { UpdateNotificationBanner } from './components/common/UpdateNotificationBanner';
import { OfflineIndicator } from './components/common/OfflineIndicator';
import { LandingPage } from './components/views/LandingPage';
import { NotFoundView } from './components/views/NotFoundView';
import { applySeoMetadata } from './config/seo';
import {
  canAccessVendorSpace,
  canAccessCourierSpace,
  requiresEmailVerificationGate,
} from './utils/deliveryIsolation';
import {
  lazyWithPreload,
  registerViewPreloaders,
  schedulePriorityViewsForView,
  preloadViews,
  shouldSkipBackgroundPreload,
} from './utils/viewPreloader';
import {
  MAIN_ROUTER_VIEW_VARIANTS,
  computeViewTransitionContext,
  shouldShowSessionResolvingScreen,
} from './utils/viewTransitions';
import { initWebVitalsRum } from './utils/webVitalsRum';

// Lazy-loaded Views with deterministic `.preload()` support for instant Suspense transitions
const LoginVendeurPage = lazyWithPreload(() => import('./components/views/LoginVendeurPage').then(m => ({ default: m.LoginVendeurPage })));
const LoginLivreurPage = lazyWithPreload(() => import('./components/views/LoginLivreurPage').then(m => ({ default: m.LoginLivreurPage })));
const RegisterPage = lazyWithPreload(() => import('./components/views/RegisterPage').then(m => ({ default: m.RegisterPage })));
const EmailVerificationGateView = lazyWithPreload(() => import('./components/views/EmailVerificationGateView').then(m => ({ default: m.EmailVerificationGateView })));
const VendeurDashboard = lazyWithPreload(() => import('./components/views/VendeurDashboard').then(m => ({ default: m.VendeurDashboard })));
const VendeurNewDelivery = lazyWithPreload(() => import('./components/views/VendeurNewDelivery').then(m => ({ default: m.VendeurNewDelivery })));
const VendeurTracking = lazyWithPreload(() => import('./components/views/VendeurTracking').then(m => ({ default: m.VendeurTracking })));
const VendeurReports = lazyWithPreload(() => import('./components/views/VendeurReports').then(m => ({ default: m.VendeurReports })));
const VendeurSettings = lazyWithPreload(() => import('./components/views/VendeurSettings').then(m => ({ default: m.VendeurSettings })));
const LivreurDashboard = lazyWithPreload(() => import('./components/views/LivreurDashboard').then(m => ({ default: m.LivreurDashboard })));
const LivreurMissions = lazyWithPreload(() => import('./components/views/LivreurMissions').then(m => ({ default: m.LivreurMissions })));
const LivreurWallet = lazyWithPreload(() => import('./components/views/LivreurWallet').then(m => ({ default: m.LivreurWallet })));
const LivreurSettings = lazyWithPreload(() => import('./components/views/LivreurSettings').then(m => ({ default: m.LivreurSettings })));
const AdminConsole = lazyWithPreload(() => import('./components/views/AdminConsole').then(m => ({ default: m.AdminConsole })));

const ChatView = lazyWithPreload(() => import('./components/views/ChatView').then(m => ({ default: m.ChatView })));

// Register priority preloaders so Sidebar, Header, MobileBottomNav, and idle scheduler share cached loaders
registerViewPreloaders({
  login_vendeur: LoginVendeurPage.preload,
  login_livreur: LoginLivreurPage.preload,
  register: RegisterPage.preload,
  verify_email: EmailVerificationGateView.preload,
  vendeur_dashboard: VendeurDashboard.preload,
  vendeur_new_delivery: VendeurNewDelivery.preload,
  vendeur_tracking: VendeurTracking.preload,
  vendeur_reports: VendeurReports.preload,
  vendeur_settings: VendeurSettings.preload,
  vendeur_chat: ChatView.preload,
  livreur_dashboard: LivreurDashboard.preload,
  livreur_missions: LivreurMissions.preload,
  livreur_wallet: LivreurWallet.preload,
  livreur_settings: LivreurSettings.preload,
  livreur_chat: ChatView.preload,
  admin_console: AdminConsole.preload,
});

// Lazy-loaded Modals
const PODValidationModal = lazyWithPreload(() => import('./components/modals/PODValidationModal').then(m => ({ default: m.PODValidationModal })));
const WhatsAppPreviewModal = lazyWithPreload(() => import('./components/modals/WhatsAppPreviewModal').then(m => ({ default: m.WhatsAppPreviewModal })));
const UrgentMissionModal = lazyWithPreload(() => import('./components/modals/UrgentMissionModal').then(m => ({ default: m.UrgentMissionModal })));
const FirebaseTestModal = lazyWithPreload(() => import('./components/modals/FirebaseTestModal').then(m => ({ default: m.FirebaseTestModal })));
const EmailNotificationCenterModal = lazyWithPreload(() => import('./components/modals/EmailNotificationCenterModal').then(m => ({ default: m.EmailNotificationCenterModal })));
const NotificationCenterModal = lazyWithPreload(() => import('./components/modals/NotificationCenterModal').then(m => ({ default: m.NotificationCenterModal })));
const LivreurSearchModal = lazyWithPreload(() => import('./components/modals/LivreurSearchModal').then(m => ({ default: m.LivreurSearchModal })));
const KYCSubmissionModal = lazyWithPreload(() => import('./components/modals/KYCSubmissionModal').then(m => ({ default: m.KYCSubmissionModal })));
const RateLivreurModal = lazyWithPreload(() => import('./components/modals/RateLivreurModal').then(m => ({ default: m.RateLivreurModal })));
const ChatModal = lazyWithPreload(() => import('./components/modals/ChatModal').then(m => ({ default: m.ChatModal })));

const MainAppRouter: React.FC = () => {
  const { 
    currentView, 
    setCurrentView,
    currentRole,
    firebaseUser,
    userProfile,
    deliveries,
    setSelectedDelivery,
    acceptDelivery,
    refuseDelivery,
    isAuthLoading,
    isEmailVerified,
    emailVerificationActionState,
    isPODModalOpen,
    isWhatsAppModalOpen,
    isUrgentOfferOpen,
    isTestModalOpen,
    closeTestModal,
    isDarkMode,
    priorityMissionAlert,
    dismissPriorityMissionAlert,
    isEmailCenterOpen,
    closeEmailCenter,
    isNotificationCenterOpen,
    closeNotificationCenter,
    isLivreurSearchModalOpen,
    closeLivreurSearchModal,
    livreurSearchTargetOrderId,
    isKYCModalOpen,
    closeKYCModal,
    isRateLivreurModalOpen,
    closeRateLivreurModal,
    rateLivreurTargetOrder,
    isChatModalOpen,
    closeChatModal,
    chatModalOrder,
    isAdminAuthenticated,
    isUserMasterAdmin,
    isDirectorModeActive,
  } = useApp();
  const [deviceMode, setDeviceMode] = useState<'responsive' | 'mobile-mock'>('responsive');

  const isAuthenticated = Boolean(firebaseUser && userProfile);
  const resolvedEmailVerified = Boolean(isEmailVerified || firebaseUser?.emailVerified);
  const needsEmailVerification = requiresEmailVerificationGate({
    isAuthenticated,
    emailVerified: resolvedEmailVerified,
  });
  const canAccessVendeur = canAccessVendorSpace({
    isAuthenticated,
    profileRole: userProfile?.role,
    email: firebaseUser?.email || userProfile?.email,
    emailVerified: resolvedEmailVerified,
    isAdminAuthenticated,
    isDirectorModeActive,
    currentRole,
  });
  const canAccessLivreur = canAccessCourierSpace({
    isAuthenticated,
    profileRole: userProfile?.role,
    email: firebaseUser?.email || userProfile?.email,
    emailVerified: resolvedEmailVerified,
    isAdminAuthenticated,
    isDirectorModeActive,
    currentRole,
  });
  const canAccessAdmin = Boolean(
    isAuthenticated &&
    resolvedEmailVerified &&
    (isUserMasterAdmin || (userProfile?.role === 'admin' && isAdminAuthenticated))
  );

  const effectiveView: AppView = (() => {
    if (needsEmailVerification) {
      if (
        currentView.startsWith('vendeur_') ||
        currentView.startsWith('livreur_') ||
        currentView === 'admin_console' ||
        currentView === 'verify_email'
      ) {
        return 'verify_email';
      }
      return currentView;
    }
    if (currentView === 'verify_email') {
      if (emailVerificationActionState.status !== 'idle') {
        return 'verify_email';
      }
      if (!isAuthenticated) return 'landing';
      if (isUserMasterAdmin || userProfile?.role === 'admin') return 'admin_console';
      if (userProfile?.role === 'livreur') return 'livreur_dashboard';
      return 'vendeur_dashboard';
    }
    if (currentView.startsWith('vendeur_') && !canAccessVendeur) return 'login_vendeur';
    if (currentView.startsWith('livreur_') && !canAccessLivreur) return 'login_livreur';
    if (currentView === 'admin_console' && !canAccessAdmin) return 'landing';
    return currentView;
  })();

  const shouldReduceMotion = Boolean(useReducedMotion());
  const previousViewRef = useRef<AppView | null>(null);
  const currentViewForRumRef = useRef<AppView>(effectiveView);
  currentViewForRumRef.current = effectiveView;

  const transitionContext = computeViewTransitionContext(
    previousViewRef.current,
    effectiveView,
    shouldReduceMotion
  );

  useEffect(() => {
    return initWebVitalsRum(() => currentViewForRumRef.current);
  }, []);

  useEffect(() => {
    previousViewRef.current = effectiveView;
  }, [effectiveView]);

  useEffect(() => {
    applySeoMetadata(effectiveView);
  }, [effectiveView]);

  // Priority View Preloading for React.Suspense: warm up Dashboard <-> Settings and adjacent routes
  useEffect(() => {
    if (isAuthLoading) return;
    return schedulePriorityViewsForView(effectiveView);
  }, [effectiveView, isAuthLoading]);

  // As soon as role access is active, keep Dashboard, Settings & Admin chunks hot in background
  useEffect(() => {
    if (isAuthLoading || shouldSkipBackgroundPreload()) return;
    if (canAccessVendeur && (effectiveView === 'vendeur_dashboard' || effectiveView === 'vendeur_settings')) {
      void preloadViews(['vendeur_dashboard', 'vendeur_settings']);
    }
    if (canAccessLivreur && (effectiveView === 'livreur_dashboard' || effectiveView === 'livreur_settings')) {
      void preloadViews(['livreur_dashboard', 'livreur_settings']);
    }
    if (canAccessAdmin || isUserMasterAdmin) {
      void preloadViews(['admin_console', 'vendeur_dashboard', 'livreur_dashboard']);
    }
  }, [isAuthLoading, canAccessVendeur, canAccessLivreur, canAccessAdmin, isUserMasterAdmin, effectiveView]);

  const isCourierActive = Boolean(
    firebaseUser != null &&
    resolvedEmailVerified &&
    (userProfile?.role === 'livreur' || isUserMasterAdmin) &&
    currentView.startsWith('livreur_')
  );

  const isSessionResolving = shouldShowSessionResolvingScreen({
    isAuthLoading,
    hasFirebaseUser: firebaseUser != null,
    hasUserProfile: Boolean(userProfile),
    currentView: effectiveView,
  });
  const activeRouteKey = isSessionResolving ? '__auth_loading__' : effectiveView;

  const renderSwitchView = () => {
    switch (effectiveView) {
      case 'landing':
        return <LandingPage />;
      case 'login_vendeur':
        return <LoginVendeurPage />;
      case 'login_livreur':
        return <LoginLivreurPage />;
      case 'register':
        return <RegisterPage />;
      case 'verify_email':
        return <EmailVerificationGateView />;
      case 'vendeur_dashboard':
        return canAccessVendeur ? <VendeurDashboard /> : <LoginVendeurPage />;
      case 'vendeur_new_delivery':
        return canAccessVendeur ? <VendeurNewDelivery /> : <LoginVendeurPage />;
      case 'vendeur_tracking':
        return canAccessVendeur ? <VendeurTracking /> : <LoginVendeurPage />;
      case 'vendeur_reports':
        return canAccessVendeur ? <VendeurReports /> : <LoginVendeurPage />;
      case 'vendeur_settings':
        return canAccessVendeur ? <VendeurSettings /> : <LoginVendeurPage />;
      case 'vendeur_chat':
        return canAccessVendeur ? <ChatView /> : <LoginVendeurPage />;
      case 'livreur_dashboard':
        return canAccessLivreur ? <LivreurDashboard /> : <LoginLivreurPage />;
      case 'livreur_missions':
        return canAccessLivreur ? <LivreurMissions /> : <LoginLivreurPage />;
      case 'livreur_wallet':
        return canAccessLivreur ? <LivreurWallet /> : <LoginLivreurPage />;
      case 'livreur_settings':
        return canAccessLivreur ? <LivreurSettings /> : <LoginLivreurPage />;
      case 'livreur_chat':
        return canAccessLivreur ? <ChatView /> : <LoginLivreurPage />;
      case 'admin_console':
        return canAccessAdmin ? <AdminConsole /> : <LandingPage />;
      case 'not_found':
        return <NotFoundView />;
      default:
        return <NotFoundView />;
    }
  };

  const renderActiveView = () => (
    <div className="relative flex-1 flex flex-col min-h-0 w-full overflow-x-clip bg-[#f8fafc] dark:bg-[#0f172a]">
      <AnimatePresence mode="popLayout" initial={false} custom={transitionContext}>
        <motion.div
          key={activeRouteKey}
          custom={transitionContext}
          variants={MAIN_ROUTER_VIEW_VARIANTS}
          initial="initial"
          animate="animate"
          exit="exit"
          data-router-view={activeRouteKey}
          className="flex-1 flex flex-col min-h-0 w-full bg-[#f8fafc] dark:bg-[#0f172a]"
        >
          <React.Suspense fallback={<FullViewSkeleton label="Chargement..." />}>
            {isSessionResolving ? (
              <FullViewSkeleton label="Vérification de session sécurisée..." />
            ) : (
              renderSwitchView()
            )}
          </React.Suspense>
        </motion.div>
      </AnimatePresence>
    </div>
  );

  return (
    <MotionConfig reducedMotion="user">
    <div className={`flex flex-col min-h-screen w-full overflow-x-hidden bg-[#f8fafc] dark:bg-[#0f172a] text-[#131b2e] dark:text-slate-100 antialiased transition-colors duration-200 ${isDarkMode ? 'dark' : ''}`}>
      {/* Global Toast */}
      <Toast />

      {/* Discreet Version Update Available Banner */}
      <UpdateNotificationBanner />

      {/* Offline Connectivity Indicator */}
      <OfflineIndicator />

      {/* Platform Emergency / Official Broadcast Banner */}
      <PlatformBroadcastBanner />

      {/* View router with optional Mobile Simulator Frame */}
      {deviceMode === 'mobile-mock' ? (
        <div className="flex-1 bg-slate-900 py-6 sm:py-10 px-4 flex items-center justify-center overflow-y-auto">
          {/* Smartphone Frame */}
          <div className="relative w-full max-w-[400px] h-[860px] bg-white rounded-[44px] shadow-2xl ring-12 ring-slate-800 ring-offset-4 ring-offset-slate-950 overflow-hidden flex flex-col border border-slate-700">
            {/* Dynamic Island / Speaker Notch */}
            <div className="h-6 bg-white w-full flex items-center justify-between px-7 pt-2 shrink-0 select-none z-50 text-[11px] font-bold text-slate-800">
              <span>09:41</span>
              <div className="w-20 h-4 bg-slate-900 rounded-full flex items-center justify-center">
                <span className="w-2 h-2 rounded-full bg-blue-500 mr-2"></span>
                <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
              </div>
              <div className="flex items-center gap-1 text-[11px]">
                <Signal className="w-3 h-3" />
                <Wifi className="w-3 h-3" />
                <BatteryFull className="w-3.5 h-3.5" />
              </div>
            </div>

            {/* Simulated Phone Screen Viewport */}
            <div className="flex-1 overflow-y-auto overflow-x-hidden custom-scrollbar flex flex-col bg-[#faf8ff] relative">
              {renderActiveView()}
            </div>

            {/* Bottom Home Indicator Bar */}
            <div className="h-4 bg-white w-full flex items-center justify-center pb-1 shrink-0 z-50">
              <div className="w-32 h-1 bg-slate-400 rounded-full"></div>
            </div>
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 w-full overflow-x-hidden">
          {renderActiveView()}
        </div>
      )}

      {/* Priority Mission Contextual Real-Time Alert Banner - Strictly visible ONLY for logged-in couriers */}
      {isCourierActive && (
        <PriorityMissionNotificationBanner
          alert={priorityMissionAlert}
          onDismiss={dismissPriorityMissionAlert}
          onAccept={(orderId) => {
            acceptDelivery(orderId);
            dismissPriorityMissionAlert();
          }}
          onRefuse={(orderId) => {
            void refuseDelivery(orderId, 'Déclinée depuis la bannière');
            dismissPriorityMissionAlert();
          }}
          onViewDetails={(orderId) => {
            const ord = deliveries.find(d => d.id === orderId);
            if (ord) {
              setSelectedDelivery(ord);
            }
            setCurrentView('livreur_missions');
            dismissPriorityMissionAlert();
          }}
        />
      )}

      {/* Global Modals (Lazy-loaded on demand with isolated ErrorBoundary + Suspense) */}
      <ErrorBoundary fallbackTitle="Impossible d'ouvrir cette fenêtre">
        <React.Suspense fallback={null}>
          {isPODModalOpen && <PODValidationModal />}
          {isWhatsAppModalOpen && <WhatsAppPreviewModal />}
          {isUrgentOfferOpen && <UrgentMissionModal />}
          {isTestModalOpen && <FirebaseTestModal isOpen={isTestModalOpen} onClose={closeTestModal} />}
          {isEmailCenterOpen && <EmailNotificationCenterModal isOpen={isEmailCenterOpen} onClose={closeEmailCenter} />}
          {isNotificationCenterOpen && <NotificationCenterModal isOpen={isNotificationCenterOpen} onClose={closeNotificationCenter} />}
          {isLivreurSearchModalOpen && (
            <LivreurSearchModal
              isOpen={isLivreurSearchModalOpen}
              onClose={closeLivreurSearchModal}
              preSelectedOrderId={livreurSearchTargetOrderId}
            />
          )}
          {isKYCModalOpen && <KYCSubmissionModal isOpen={isKYCModalOpen} onClose={closeKYCModal} />}
          {isRateLivreurModalOpen && (
            <RateLivreurModal
              isOpen={isRateLivreurModalOpen}
              onClose={closeRateLivreurModal}
              order={rateLivreurTargetOrder}
            />
          )}
          {isChatModalOpen && (
            <ChatModal
              isOpen={isChatModalOpen}
              onClose={closeChatModal}
              order={chatModalOrder}
            />
          )}
        </React.Suspense>
      </ErrorBoundary>
    </div>
    </MotionConfig>
  );
};

export default function App() {
  return (
    <ErrorBoundary>
      <AppProvider>
        <MainAppRouter />
      </AppProvider>
    </ErrorBoundary>
  );
}
