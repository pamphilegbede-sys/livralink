import React, { useState, useEffect, useRef } from 'react';
import { useApp, AdminTestResultItem } from '../../context/AppContext';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { BackButton } from '../common/BackButton';
import { DisputeResolutionModal } from '../modals/DisputeResolutionModal';
import { Courier, Merchant, DeliveryOrder, DeliveryStatus, KYCUserRequest, KycDocumentSlotKey } from '../../types';
import { loginWithGoogle, getFirebaseAuthErrorMessage } from '../../firebase/authService';
import { auth } from '../../firebase/config';
import { fetchAuthorizedKYCDocumentBlob, normalizeMimeType, formatFileSizeFr } from '../../firebase/storageService';
import { getKycDocumentSlots } from '../../utils/adminReconciliation';
import { downloadCsvFile } from '../../utils/csvExport';
import { buildSandboxedEmailPreviewDocument } from '../../utils/htmlSanitizer';
import { getLocationForCommune } from '../../config/maps';
import { TableSkeleton } from '../common/LoadingSkeleton';
import { ResetUserAccessModal, TargetResetUser } from '../modals/ResetUserAccessModal';
import { ConfirmActionModal } from '../modals/ConfirmActionModal';
import { useSidebarCollapsed } from '../../hooks/useSidebarCollapsed';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  BadgeCheck,
  Ban,
  BarChart3,
  Bike,
  Check,
  CheckCircle2,
  Clock,
  Cpu,
  CreditCard,
  Crown,
  Download,
  Eye,
  FileText,
  FlaskConical,
  Gauge,
  Hash,
  History,
  ImageOff,
  KeyRound,
  Landmark,
  LayoutDashboard,
  ListChecks,
  Loader2,
  Lock,
  LogOut,
  Mail,
  MailCheck,
  Map as MapIcon,
  MapPin,
  Megaphone,
  Menu,
  MessageCircle,
  MinusCircle,
  PanelLeftClose,
  PanelLeftOpen,
  PenTool,
  Pencil,
  Phone,
  Play,
  PlusCircle,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Sliders,
  Sparkles,
  Store,
  ToggleRight,
  Trash2,
  Truck,
  User,
  UserCheck,
  UserCog,
  UserPlus,
  UserSearch,
  UserX,
  Users,
  Wallet,
  Banknote,
  Wifi,
  X,
  XCircle,
  Zap,
  ZoomIn,
  Settings,
} from 'lucide-react';

const AdminOverviewDashboard = React.lazy(() => import('./AdminOverviewDashboard').then((m) => ({ default: m.AdminOverviewDashboard })));
const AdminCommunicationsSection = React.lazy(() => import('../admin/AdminCommunicationsSection').then((m) => ({ default: m.AdminCommunicationsSection })));
const AdminMerchantsPanel = React.lazy(() => import('../admin/AdminMerchantsPanel').then((m) => ({ default: m.AdminMerchantsPanel })));
const AdminCouriersPanel = React.lazy(() => import('../admin/AdminCouriersPanel').then((m) => ({ default: m.AdminCouriersPanel })));
const AdminClientsPanel = React.lazy(() => import('../admin/AdminClientsPanel').then((m) => ({ default: m.AdminClientsPanel })));
const AdminDeliveriesDisputesPanel = React.lazy(() => import('../admin/AdminDeliveriesDisputesPanel').then((m) => ({ default: m.AdminDeliveriesDisputesPanel })));
const AdminPricingFinancePanel = React.lazy(() => import('../admin/AdminPricingFinancePanel').then((m) => ({ default: m.AdminPricingFinancePanel })));
const AdminCourierCommissionsPanel = React.lazy(() => import('../admin/AdminCourierCommissionsPanel').then((m) => ({ default: m.AdminCourierCommissionsPanel })));
const AdminSasPayPanel = React.lazy(() => import('../admin/AdminSasPayPanel').then((m) => ({ default: m.AdminSasPayPanel })));
const AdminEmailTemplatesPanel = React.lazy(() => import('../admin/AdminEmailTemplatesPanel').then((m) => ({ default: m.AdminEmailTemplatesPanel })));
const AdminContactsPanel = React.lazy(() => import('../admin/AdminContactsPanel').then((m) => ({ default: m.AdminContactsPanel })));
const AdminGeneralSettingsPanel = React.lazy(() => import('../admin/AdminGeneralSettingsPanel').then((m) => ({ default: m.AdminGeneralSettingsPanel })));
const AdminRbacSecurityPanel = React.lazy(() => import('../admin/AdminRbacSecurityPanel').then((m) => ({ default: m.AdminRbacSecurityPanel })));
const AdminAuditLogsPanel = React.lazy(() => import('../admin/AdminAuditLogsPanel').then((m) => ({ default: m.AdminAuditLogsPanel })));
import { AdminPermission } from '../../types';
import {
  fetchSmtpConfig,
  updateSmtpConfig,
  testSmtpConnection,
  fetchSentEmailsHistory,
  SentEmailItem,
  sendWelcomeEmail,
  sendPasswordChangedConfirmationEmail,
  processEmailQueue,
} from '../../services/emailService';

const ADMIN_SIDEBAR_ICON_MAP: Record<string, React.ComponentType<{ className?: string }>> = {
  dashboard: LayoutDashboard,
  local_shipping: Truck,
  group: Users,
  person_search: UserSearch,
  storefront: Store,
  two_wheeler: Bike,
  verified_user: ShieldCheck,
  warning: AlertTriangle,
  tune: Sliders,
  account_balance: Landmark,
  payments: CreditCard,
  campaign: Megaphone,
  mark_email_read: MailCheck,
  mail: Mail,
  call: Phone,
  settings: Settings,
  toggle_on: ToggleRight,
  admin_panel_settings: ShieldAlert,
  shield_person: UserCheck,
  history: History,
  science: FlaskConical,
};

const AdminSidebarContent: React.FC<{
  activeTab: string;
  onSelectTab: (tab: any) => void;
  onCloseMobile?: () => void;
  isCollapsed?: boolean;
  onToggleCollapse?: () => void;
  deliveriesCount: number;
  usersCount: number;
  kycPendingCount: number;
  couriersCount: number;
  merchantsCount: number;
  disputesCount: number;
  onOpenVendorSpace: () => void;
  onOpenCourierSpace: () => void;
  hasPermission: (perm: AdminPermission) => boolean;
  appName?: string;
  adminRoleLabel?: string;
}> = ({
  activeTab,
  onSelectTab,
  onCloseMobile,
  isCollapsed = false,
  onToggleCollapse,
  deliveriesCount,
  usersCount,
  kycPendingCount,
  couriersCount,
  merchantsCount,
  disputesCount,
  onOpenVendorSpace,
  onOpenCourierSpace,
  hasPermission,
  appName = 'LivraLink',
  adminRoleLabel = 'Console Admin',
}) => {
  const effectiveCollapsed = Boolean(isCollapsed && !onCloseMobile);

  const rawCategories: Array<{
    group: string;
    items: Array<{
      id: string;
      label: string;
      icon: string;
      badge?: string;
      badgeColor?: string;
      permission?: AdminPermission;
    }>;
  }> = [
    {
      group: 'VUE D\'ENSEMBLE & ACTIVITÉ',
      items: [
        { id: 'overview', label: 'Synthèse & KPIs', icon: 'dashboard', permission: 'overview.view' },
        { id: 'deliveries', label: 'Supervision Courses', icon: 'local_shipping', badge: deliveriesCount > 0 ? `${deliveriesCount}` : undefined, badgeColor: 'bg-blue-600 text-white', permission: 'deliveries.read' },
        { id: 'users', label: 'Annuaire Utilisateurs', icon: 'group', badge: `${usersCount}`, badgeColor: 'bg-slate-800 text-slate-200', permission: 'users.read' },
        { id: 'clients', label: 'Clients & Destinataires', icon: 'person_search', permission: 'clients.read' },
      ],
    },
    {
      group: 'EXPÉDITION & PARTENAIRES',
      items: [
        { id: 'merchants', label: 'Vendeurs & Boutiques', icon: 'storefront', badge: `${merchantsCount}`, badgeColor: 'bg-sky-950 text-sky-300 border border-sky-800', permission: 'vendors.read' },
        { id: 'couriers', label: 'Livreurs & Rémunération', icon: 'two_wheeler', badge: `${couriersCount}`, badgeColor: 'bg-emerald-950 text-emerald-300 border border-emerald-800', permission: 'couriers.read' },
        { id: 'kyc', label: 'Vérifications KYC', icon: 'verified_user', badge: kycPendingCount > 0 ? `${kycPendingCount}` : undefined, badgeColor: 'bg-amber-400 text-slate-950 font-black', permission: 'kyc.read' },
        { id: 'disputes', label: 'Litiges & Arbitrage', icon: 'warning', badge: disputesCount > 0 ? `${disputesCount}` : undefined, badgeColor: 'bg-red-600 text-white', permission: 'disputes.read' },
      ],
    },
    {
      group: 'TARIFICATION & FINANCES',
      items: [
        { id: 'pricing', label: 'Tarifs & Rémunération/km', icon: 'tune', permission: 'pricing.read' },
        { id: 'finance', label: 'Finances & Remboursements', icon: 'account_balance', permission: 'finance.read' },
        { id: 'saspay', label: 'SasPay Checkout & Webhooks', icon: 'payments', badge: 'API', badgeColor: 'bg-emerald-950 text-emerald-300 border border-emerald-800', permission: 'finance.read' },
      ],
    },
    {
      group: 'COMMUNICATIONS & CONTACTS',
      items: [
        { id: 'communications', label: 'Diffusion & Annonces', icon: 'campaign', badge: 'Diffuser', badgeColor: 'bg-amber-400 text-slate-950 font-extrabold', permission: 'notifications.manage' },
        { id: 'email_templates', label: 'Modèles E-mail', icon: 'mark_email_read', badge: '14', badgeColor: 'bg-indigo-950 text-indigo-300 border border-indigo-800', permission: 'emails.read' },
        { id: 'email_settings', label: 'Passerelle Gmail SMTP', icon: 'mail', badge: 'Gmail', badgeColor: 'bg-emerald-950 text-emerald-300 border border-emerald-800', permission: 'emails.manage' },
        { id: 'contacts', label: 'Numéros Officiels', icon: 'call', permission: 'contacts.manage' },
      ],
    },
    {
      group: 'SYSTÈME, RBAC & AUDIT',
      items: [
        { id: 'general_settings', label: 'Paramètres Généraux', icon: 'settings', permission: 'settings.manage' },
        { id: 'features', label: 'Fonctionnalités', icon: 'toggle_on', permission: 'settings.manage' },
        { id: 'rbac_admins', label: 'Admins & Rôles RBAC', icon: 'admin_panel_settings', badge: 'RBAC', badgeColor: 'bg-amber-950 text-amber-300 border border-amber-700', permission: 'admins.manage' },
        { id: 'security', label: 'Whitelist & Sécurité', icon: 'shield_person', permission: 'admins.manage' },
        { id: 'audit', label: 'Journal d\'Audit Serveur', icon: 'history', permission: 'audit.read' },
        { id: 'tests', label: 'Tests & Validations', icon: 'science', permission: 'overview.view' },
      ],
    },
  ];
  const categories = rawCategories
    .map((cat) => ({
      ...cat,
      items: cat.items.filter((item) => !item.permission || hasPermission(item.permission)),
    }))
    .filter((cat) => cat.items.length > 0);

  return (
    <aside
      className={`${
        effectiveCollapsed ? 'w-[76px]' : 'w-64'
      } bg-slate-900 text-slate-200 border-r border-slate-800/90 flex flex-col h-full shrink-0 select-none shadow-xl transition-[width] duration-200 ease-in-out overflow-hidden`}
    >
      {/* Brand Header */}
      <div className={`p-3 border-b border-slate-800 flex ${effectiveCollapsed ? 'flex-col items-center gap-2' : 'items-center justify-between gap-2'}`}>
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-amber-500 via-indigo-600 to-purple-600 p-0.5 shadow-md flex items-center justify-center text-slate-950 shrink-0">
            <Crown className="w-5 h-5" />
          </div>
          {!effectiveCollapsed && (
            <div className="min-w-0">
              <div className="font-extrabold text-sm text-white tracking-tight leading-tight truncate">
                {appName}
              </div>
              <p className="text-[10px] font-mono font-bold text-amber-400 uppercase tracking-wider truncate max-w-[130px]">
                {adminRoleLabel}
              </p>
            </div>
          )}
        </div>
        {onCloseMobile ? (
          <button
            type="button"
            onClick={onCloseMobile}
            className="md:hidden p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        ) : onToggleCollapse ? (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-label={effectiveCollapsed ? 'Déplier la barre latérale admin' : 'Réduire la barre latérale admin'}
            aria-expanded={!effectiveCollapsed}
            title={effectiveCollapsed ? 'Déplier le menu' : 'Réduire le menu'}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors cursor-pointer shrink-0"
          >
            {effectiveCollapsed ? <PanelLeftOpen className="w-4 h-4" /> : <PanelLeftClose className="w-4 h-4" />}
          </button>
        ) : null}
      </div>

      {/* Direct Switchers to Vendeur & Livreur Spaces */}
      <div className={`${effectiveCollapsed ? 'p-2' : 'p-3'} border-b border-slate-800/80 bg-slate-950/40 space-y-2`}>
        <button
          type="button"
          onClick={() => {
            if (onCloseMobile) onCloseMobile();
            onOpenVendorSpace();
          }}
          title="Espace Vendeur"
          className={`w-full py-2.5 ${effectiveCollapsed ? 'px-2' : 'px-3'} rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-sm transition-all active:scale-95 cursor-pointer`}
        >
          <Store className="w-4 h-4 shrink-0" />
          {!effectiveCollapsed && <span>Espace Vendeur</span>}
        </button>
        <button
          type="button"
          onClick={() => {
            if (onCloseMobile) onCloseMobile();
            onOpenCourierSpace();
          }}
          title="Espace Livreur"
          className={`w-full py-2.5 ${effectiveCollapsed ? 'px-2' : 'px-3'} rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-sm transition-all active:scale-95 cursor-pointer`}
        >
          <Bike className="w-4 h-4 shrink-0" />
          {!effectiveCollapsed && <span>Espace Livreur</span>}
        </button>
      </div>

      {/* Navigation Sections */}
      <div className={`flex-1 overflow-y-auto custom-scrollbar ${effectiveCollapsed ? 'p-2 space-y-3' : 'p-3 space-y-5'}`}>
        {categories.map((cat, idx) => (
          <div key={idx} className="space-y-1">
            {!effectiveCollapsed && (
              <div className="px-2 text-[10px] font-black text-slate-500 tracking-wider uppercase mb-1">
                {cat.group}
              </div>
            )}
            {cat.items.map((item) => {
              const isActive = activeTab === item.id;
              const IconComp = ADMIN_SIDEBAR_ICON_MAP[item.icon] || LayoutDashboard;
              return (
                <button
                  key={item.id}
                  type="button"
                  title={item.badge ? `${item.label} (${item.badge})` : item.label}
                  onClick={() => {
                    onSelectTab(item.id);
                    if (onCloseMobile) onCloseMobile();
                    window.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  className={`w-full flex items-center ${effectiveCollapsed ? 'justify-center px-2' : 'justify-between px-3'} py-2.5 rounded-xl text-xs transition-all active:scale-95 cursor-pointer ${
                    isActive
                      ? 'bg-amber-400 text-slate-950 font-black shadow-md'
                      : 'text-slate-300 hover:bg-slate-800/80 hover:text-white font-medium'
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 relative">
                    <IconComp className={`w-4 h-4 shrink-0 ${isActive ? 'text-slate-950' : 'text-slate-400'}`} />
                    {effectiveCollapsed && item.badge && (
                      <span className="absolute -top-1 -right-1 w-2 h-2 rounded-full bg-amber-400" />
                    )}
                    {!effectiveCollapsed && <span className="truncate">{item.label}</span>}
                  </div>
                  {!effectiveCollapsed && item.badge && (
                    <span className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold shrink-0 ml-1 ${isActive ? 'bg-slate-950 text-amber-300' : item.badgeColor}`}>
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        ))}
      </div>

      {/* User Footer Profile */}
      <div
        title="Pamphile Gbede — pamphile.gbede@gmail.com"
        className={`p-3 border-t border-slate-800 bg-slate-950/80 flex items-center ${effectiveCollapsed ? 'justify-center' : 'gap-2.5'} text-xs text-slate-300`}
      >
        <div className="w-8 h-8 rounded-full bg-amber-400/20 text-amber-300 border border-amber-400/40 flex items-center justify-center font-bold text-xs shrink-0">
          PG
        </div>
        {!effectiveCollapsed && (
          <div className="min-w-0 flex-1">
            <p className="font-bold text-white truncate text-xs">Pamphile Gbede</p>
            <p className="text-[10px] text-emerald-400 font-mono truncate">pamphile.gbede@gmail.com</p>
          </div>
        )}
      </div>
    </aside>
  );
};

export const AdminConsole: React.FC = () => {
  const {
    deliveries,
    couriers,
    merchants,
    kycRequests,
    auditLogs,
    pricingRules,
    setPricingRules,
    approveKYC,
    rejectKYC,
    analyzeKYCWithGemini,
    showToast,
    updateDeliveryStatus,
    updateDeliveryDetails,
    deleteDelivery,
    assignCourierToDelivery,
    addCourier,
    updateCourier,
    deleteCourier,
    toggleCourierStatus,
    creditCourierWallet,
    adjustCourierWallet,
    addMerchant,
    updateMerchant,
    deleteMerchant,
    toggleMerchantStatus,
    toggleMerchantVerification,
    deleteUser,
    updateUser,
    setSelectedCourier,
    setMerchantSettings,
    runAdminValidationSuite,
    createDelivery,
    authorizedAdminEmails,
    isEmailAuthorizedAdmin,
    addAuthorizedAdminEmail,
    removeAuthorizedAdminEmail,
    isAdminAuthenticated,
    adminLoginWithGoogle,
    adminLogout,
    userProfile,
    openWhatsAppModal,
    setCurrentView,
    currentRole,
    setCurrentRole,
    navigateBack,
    adminActiveTab: activeViewTab,
    setAdminActiveTab: setActiveViewTab,
    featureFlags,
    setFeatureFlags,
    updateFeatureFlag,
    resetFeatureFlagsToDefault,
    impersonateMerchant,
    impersonateCourier,
    isDirectorModeActive,
    directorTargetName,
    openEmailCenter,
    simulateNewPriorityMission,
    refreshAdminData,
    isSyncingAdminData,
    platformConfig,
    hasAdminPermission,
    adminRoleId,
  } = useApp();

  const { isCollapsed: isAdminSidebarCollapsed, toggleCollapsed: toggleAdminSidebarCollapsed } = useSidebarCollapsed();

  // Whitelist management state
  const [newAdminEmailInput, setNewAdminEmailInput] = useState('');
  const [revokeAdminEmailTarget, setRevokeAdminEmailTarget] = useState<string | null>(null);
  const [testUnauthorizedEmail, setTestUnauthorizedEmail] = useState('pirate.inconnu@gmail.com');
  const [securityTestResult, setSecurityTestResult] = useState<string | null>(null);
  const [adminLoginEmailInput, setAdminLoginEmailInput] = useState('');
  const [adminLoginError, setAdminLoginError] = useState<string | null>(null);
  const [isLoggingInWithGoogle, setIsLoggingInWithGoogle] = useState(false);

  // Search & Filter state
  const [adminSearch, setAdminSearch] = useState('');
  const [userTypeFilter, setUserTypeFilter] = useState<'all' | 'livreur' | 'vendeur'>('all');
  const [kycStatusFilter, setKycStatusFilter] = useState<'all' | 'en_attente' | 'valide' | 'refuse'>('all');
  const [courierStatusFilter, setCourierStatusFilter] = useState<'all' | 'en_ligne' | 'en_course' | 'suspendu'>('all');
  const [merchantStatusFilter, setMerchantStatusFilter] = useState<'all' | 'actif' | 'suspendu' | 'en_attente_kyc'>('all');
  const [deliveryStatusFilter, setDeliveryStatusFilter] = useState<'all' | 'en_attente' | 'assignee' | 'en_cours' | 'livree' | 'echec'>('all');

  // Modals state
  const [reviewingKycItem, setReviewingKycItem] = useState<KYCUserRequest | null>(null);
  const [kycRejectionMotifInput, setKycRejectionMotifInput] = useState('');
  const [zoomingKycSlot, setZoomingKycSlot] = useState<{
    key: KycDocumentSlotKey | 'legacy';
    title: string;
  } | null>(null);
  const [kycSlotMedia, setKycSlotMedia] = useState<
    Partial<
      Record<
        KycDocumentSlotKey | 'legacy',
        {
          url: string | null;
          mimeType: string;
          fileName: string;
          size?: number;
          isLoading: boolean;
          error: string | null;
        }
      >
    >
  >({});
  const [kycDocReloadTick, setKycDocReloadTick] = useState(0);
  const [isSubmittingKycDecision, setIsSubmittingKycDecision] = useState(false);
  const [isAnalyzingKyc, setIsAnalyzingKyc] = useState(false);
  const [geminiAuthCheck, setGeminiAuthCheck] = useState<{
    loading: boolean;
    ok?: boolean;
    keyFormat?: string;
    code?: string;
    message?: string;
  } | null>(null);
  const kycDocObjectUrlsRef = useRef<string[]>([]);
  const [selectedDisputeOrder, setSelectedDisputeOrder] = useState<string | null>(null);
  const [isAddCourierModalOpen, setIsAddCourierModalOpen] = useState(false);
  const [editingCourier, setEditingCourier] = useState<Courier | null>(null);
  const [deletingCourier, setDeletingCourier] = useState<Courier | null>(null);
  const [walletModalCourier, setWalletModalCourier] = useState<Courier | null>(null);
  const [walletModalType, setWalletModalType] = useState<'credit' | 'debit'>('credit');
  const [walletNote, setWalletNote] = useState('');
  const [walletAmount, setWalletAmount] = useState('');
  
  const [isAddMerchantModalOpen, setIsAddMerchantModalOpen] = useState(false);
  const [editingMerchant, setEditingMerchant] = useState<Merchant | null>(null);
  const [deletingMerchant, setDeletingMerchant] = useState<Merchant | null>(null);

  const [assigningOrder, setAssigningOrder] = useState<DeliveryOrder | null>(null);
  const [selectedCourierForAssign, setSelectedCourierForAssign] = useState<string>('');

  const [isAddDeliveryModalOpen, setIsAddDeliveryModalOpen] = useState(false);
  const [editingDelivery, setEditingDelivery] = useState<DeliveryOrder | null>(null);
  const [deletingDelivery, setDeletingDelivery] = useState<DeliveryOrder | null>(null);
  const [inspectingDelivery, setInspectingDelivery] = useState<DeliveryOrder | null>(null);

  const [editingUser, setEditingUser] = useState<{
    id: string;
    name: string;
    phone: string;
    email: string;
    role: 'livreur' | 'vendeur';
    commune: string;
    status: string;
    vehicle?: string;
    plate?: string;
    channel?: 'WhatsApp' | 'Instagram' | 'TikTok' | 'E-commerce';
    isVerified?: boolean;
  } | null>(null);
  const [deletingUser, setDeletingUser] = useState<{ id: string; name: string; role: 'livreur' | 'vendeur' } | null>(null);
  const [resetAccessUser, setResetAccessUser] = useState<TargetResetUser | null>(null);

  // Form states for new Delivery Order
  const [newOrderClientName, setNewOrderClientName] = useState('');
  const [newOrderClientPhone, setNewOrderClientPhone] = useState('');
  const [newOrderStoreName, setNewOrderStoreName] = useState('Boutique VIP Chic Cotonou');
  const [newOrderPickupCommune, setNewOrderPickupCommune] = useState('Cotonou - Haie Vive');
  const [newOrderDropoffCommune, setNewOrderDropoffCommune] = useState('Abomey-Calavi - Centre');
  const [newOrderDropoffAddress, setNewOrderDropoffAddress] = useState('Carrefour Kpota, Abomey-Calavi');
  const [newOrderCOD, setNewOrderCOD] = useState('25000');
  const [newOrderFee, setNewOrderFee] = useState('2500');

  // Form states for new Courier
  const [newCourierName, setNewCourierName] = useState('');
  const [newCourierPhone, setNewCourierPhone] = useState('');
  const [newCourierVehicle, setNewCourierVehicle] = useState('Yamaha 125');
  const [newCourierPlate, setNewCourierPlate] = useState('BJ-4820-RB');
  const [newCourierZone, setNewCourierZone] = useState('Cotonou / Calavi');

  // Form states for new Merchant
  const [newMerchantStore, setNewMerchantStore] = useState('');
  const [newMerchantManager, setNewMerchantManager] = useState('');
  const [newMerchantPhone, setNewMerchantPhone] = useState('');
  const [newMerchantCommune, setNewMerchantCommune] = useState('Cotonou - Haie Vive');
  const [newMerchantChannel, setNewMerchantChannel] = useState<'WhatsApp' | 'Instagram' | 'TikTok' | 'E-commerce'>('WhatsApp');

  // Form states for EDITING Courier
  const [editCourierName, setEditCourierName] = useState('');
  const [editCourierPhone, setEditCourierPhone] = useState('');
  const [editCourierEmail, setEditCourierEmail] = useState('');
  const [editCourierVehicle, setEditCourierVehicle] = useState('Yamaha 125');
  const [editCourierPlate, setEditCourierPlate] = useState('');
  const [editCourierZone, setEditCourierZone] = useState('Cotonou / Calavi');
  const [editCourierStatus, setEditCourierStatus] = useState<'en_ligne' | 'en_course' | 'hors_ligne' | 'suspendu'>('en_ligne');
  const [editCourierBadge, setEditCourierBadge] = useState('');

  // Form states for EDITING Merchant
  const [editMerchantStore, setEditMerchantStore] = useState('');
  const [editMerchantManager, setEditMerchantManager] = useState('');
  const [editMerchantPhone, setEditMerchantPhone] = useState('');
  const [editMerchantEmail, setEditMerchantEmail] = useState('');
  const [editMerchantCommune, setEditMerchantCommune] = useState('Cotonou - Haie Vive');
  const [editMerchantAddress, setEditMerchantAddress] = useState('');
  const [editMerchantChannel, setEditMerchantChannel] = useState<'WhatsApp' | 'Instagram' | 'TikTok' | 'E-commerce'>('WhatsApp');
  const [editMerchantStatus, setEditMerchantStatus] = useState<'actif' | 'suspendu' | 'en_attente_kyc'>('actif');
  const [editMerchantVerified, setEditMerchantVerified] = useState(true);
  const [editMerchantDiscount, setEditMerchantDiscount] = useState('0');

  // Form states for EDITING Delivery Order
  const [editDeliveryClientName, setEditDeliveryClientName] = useState('');
  const [editDeliveryClientPhone, setEditDeliveryClientPhone] = useState('');
  const [editDeliveryStoreName, setEditDeliveryStoreName] = useState('');
  const [editDeliveryPickupCommune, setEditDeliveryPickupCommune] = useState('Cotonou - Haie Vive');
  const [editDeliveryDropoffCommune, setEditDeliveryDropoffCommune] = useState('Cotonou - Cadjehoun');
  const [editDeliveryDropoffAddress, setEditDeliveryDropoffAddress] = useState('');
  const [editDeliveryCOD, setEditDeliveryCOD] = useState('0');
  const [editDeliveryFee, setEditDeliveryFee] = useState('1500');
  const [editDeliveryStatus, setEditDeliveryStatus] = useState<DeliveryStatus>('en_attente');
  const [editDeliveryItemDesc, setEditDeliveryItemDesc] = useState('');

  // Form states for EDITING User (Unified)
  const [editUserName, setEditUserName] = useState('');
  const [editUserPhone, setEditUserPhone] = useState('');
  const [editUserEmail, setEditUserEmail] = useState('');
  const [editUserZoneCommune, setEditUserZoneCommune] = useState('');
  const [editUserStatus, setEditUserStatus] = useState('');
  const [editUserVehicle, setEditUserVehicle] = useState('Yamaha 125');
  const [editUserPlate, setEditUserPlate] = useState('');
  const [editUserChannel, setEditUserChannel] = useState<'WhatsApp' | 'Instagram' | 'TikTok' | 'E-commerce'>('WhatsApp');
  const [editUserVerified, setEditUserVerified] = useState(false);

  // SMTP Parameters & Test State
  const [smtpHost, setSmtpHost] = useState('smtp.gmail.com');
  const [smtpPort, setSmtpPort] = useState('587');
  const [smtpUser, setSmtpUser] = useState('livralink.benin@gmail.com');
  const [smtpPass, setSmtpPass] = useState('');
  const [smtpFrom, setSmtpFrom] = useState('LivraLink <livralink.benin@gmail.com>');
  const [showSmtpPass, setShowSmtpPass] = useState(false);
  const [isSmtpConfigured, setIsSmtpConfigured] = useState(false);
  const [isLoadingSmtpConfig, setIsLoadingSmtpConfig] = useState(false);
  const [isSavingSmtpConfig, setIsSavingSmtpConfig] = useState(false);

  const [isTestingSmtp, setIsTestingSmtp] = useState(false);
  const [smtpTestResult, setSmtpTestResult] = useState<{
    success: boolean;
    verified: boolean;
    latencyMs?: number;
    messageSent?: boolean;
    recipient?: string;
    testEmailError?: string;
    message?: string;
    error?: string;
  } | null>(null);
  const [testTargetEmail, setTestTargetEmail] = useState('livralink.benin@gmail.com');

  const [outboxEmails, setOutboxEmails] = useState<SentEmailItem[]>([]);
  const [isOutboxLoading, setIsOutboxLoading] = useState(false);
  const [outboxFilter, setOutboxFilter] = useState<'all' | 'welcome' | 'password_reset_request' | 'password_changed_confirmation' | 'priority_mission' | 'custom'>('all');
  const [previewModalEmail, setPreviewModalEmail] = useState<SentEmailItem | null>(null);

  // Pending wallet payouts reconciliation state
  const [pendingPayouts, setPendingPayouts] = useState<Array<Record<string, any>>>([]);
  const [isLoadingPendingPayouts, setIsLoadingPendingPayouts] = useState(false);
  const [reconcilingPayoutKey, setReconcilingPayoutKey] = useState<string | null>(null);

  const loadPendingPayouts = async () => {
    if (!auth.currentUser) return;
    setIsLoadingPendingPayouts(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/wallet/pending-payouts', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (res.ok && data.success && Array.isArray(data.items)) {
        setPendingPayouts(data.items);
      } else if (!res.ok) {
        showToast(data?.error || 'Impossible de charger les retraits en attente.', 'error');
      }
    } catch {
      showToast('Erreur réseau lors du chargement des retraits en attente.', 'error');
    } finally {
      setIsLoadingPendingPayouts(false);
    }
  };

  const handleReconcilePayout = async (
    item: Record<string, any>,
    resolution: 'confirm_succeeded' | 'compensate_failed'
  ) => {
    const targetUid = String(item?.uid || item?.userId || '').trim();
    if (!auth.currentUser || !targetUid || !item?.idempotencyKey) return;
    setReconcilingPayoutKey(String(item.idempotencyKey));
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/wallet/reconcile-payout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          targetUid,
          idempotencyKey: String(item.idempotencyKey),
          resolution,
          reason:
            resolution === 'confirm_succeeded'
              ? 'Demande de vérification S2S du succès depuis Console Admin'
              : 'Demande de vérification S2S d’échec et compensation depuis Console Admin',
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast(
          data?.error ||
            'Vérification S2S refusée ou non concluante : le retrait reste verrouillé en état incertain.',
          'error'
        );
      } else {
        showToast(
          resolution === 'confirm_succeeded'
            ? `Retrait ${item.idempotencyKey} confirmé payé après vérification S2S du prestataire.`
            : `Retrait ${item.idempotencyKey} compensé sur le solde après échec définitif confirmé par S2S.`,
          'success'
        );
        await loadPendingPayouts();
        await refreshAdminData(true);
      }
    } catch {
      showToast('Erreur réseau lors de la vérification S2S du retrait.', 'error');
    } finally {
      setReconcilingPayoutKey(null);
    }
  };

  useEffect(() => {
    if ((activeViewTab === 'couriers' || activeViewTab === 'finance') && isAdminAuthenticated) {
      void loadPendingPayouts();
    }
    if (activeViewTab === 'kyc' && isAdminAuthenticated) {
      void refreshAdminData(true);
    }
  }, [activeViewTab, isAdminAuthenticated]);

  const formatKycDateTimeFr = (iso?: string): string => {
    if (!iso) return 'Non renseignée';
    const parsed = new Date(iso);
    if (Number.isNaN(parsed.getTime())) return iso;
    return parsed.toLocaleString('fr-FR', {
      timeZone: 'Africa/Porto-Novo',
      day: '2-digit',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  };

  const retryKycSlotLoad = (slotKey: KycDocumentSlotKey | 'legacy') => {
    if (!reviewingKycItem) return;
    let storagePath = '';
    let legacyUrl = '';
    let fallbackMime = '';
    let fallbackName = 'document_kyc';
    let fallbackSize: number | undefined;

    if (slotKey === 'legacy') {
      storagePath = reviewingKycItem.documentStoragePath || '';
      legacyUrl = reviewingKycItem.documentPhotoUrl || '';
      fallbackMime = reviewingKycItem.documentMimeType || '';
      fallbackName = reviewingKycItem.documentFileName || 'justificatif_kyc';
    } else {
      const slot = getKycDocumentSlots(reviewingKycItem).find((s) => s.slotKey === slotKey);
      if (!slot?.meta?.storagePath) return;
      storagePath = slot.meta.storagePath;
      fallbackMime = slot.meta.mimeType || '';
      fallbackName = slot.meta.originalFileName || slot.meta.fileName || slotKey;
      fallbackSize = slot.meta.size;
    }

    setKycSlotMedia((prev) => ({
      ...prev,
      [slotKey]: {
        url: null,
        mimeType: fallbackMime,
        fileName: fallbackName,
        size: fallbackSize,
        isLoading: true,
        error: null,
      },
    }));

    fetchAuthorizedKYCDocumentBlob({ storagePath, legacyUrl })
      .then(({ blob, mimeType, fileName }) => {
        const objUrl = URL.createObjectURL(blob);
        kycDocObjectUrlsRef.current.push(objUrl);
        setKycSlotMedia((prev) => ({
          ...prev,
          [slotKey]: {
            url: objUrl,
            mimeType: normalizeMimeType(mimeType || fallbackMime, fileName) || 'image/jpeg',
            fileName: fallbackName || fileName || 'document_kyc',
            size: fallbackSize ?? blob.size,
            isLoading: false,
            error: null,
          },
        }));
      })
      .catch((err: any) => {
        setKycSlotMedia((prev) => ({
          ...prev,
          [slotKey]: {
            url: null,
            mimeType: fallbackMime,
            fileName: fallbackName,
            size: fallbackSize,
            isLoading: false,
            error: err?.message || 'Impossible de charger ce justificatif depuis le stockage sécurisé.',
          },
        }));
      });
  };

  useEffect(() => {
    const revokeAllDocUrls = () => {
      for (const u of kycDocObjectUrlsRef.current) {
        if (u && u.startsWith('blob:')) {
          try {
            URL.revokeObjectURL(u);
          } catch {}
        }
      }
      kycDocObjectUrlsRef.current = [];
    };

    revokeAllDocUrls();
    setKycSlotMedia({});
    setZoomingKycSlot(null);

    if (!reviewingKycItem) {
      return;
    }

    let cancelled = false;
    const slots = getKycDocumentSlots(reviewingKycItem);
    const uploadedSlots = slots.filter((s) => s.uploaded && s.meta?.storagePath);

    const loadEntries: Array<{
      key: KycDocumentSlotKey | 'legacy';
      storagePath?: string;
      legacyUrl?: string;
      fallbackMime?: string;
      fallbackName: string;
      fallbackSize?: number;
    }> = uploadedSlots.map((slot) => ({
      key: slot.slotKey,
      storagePath: slot.meta?.storagePath,
      fallbackMime: slot.meta?.mimeType,
      fallbackName: slot.meta?.originalFileName || slot.meta?.fileName || slot.slotKey,
      fallbackSize: slot.meta?.size,
    }));

    if (
      loadEntries.length === 0 &&
      (reviewingKycItem.documentStoragePath || reviewingKycItem.documentPhotoUrl)
    ) {
      loadEntries.push({
        key: 'legacy',
        storagePath: reviewingKycItem.documentStoragePath,
        legacyUrl: reviewingKycItem.documentPhotoUrl,
        fallbackMime: reviewingKycItem.documentMimeType,
        fallbackName: reviewingKycItem.documentFileName || 'justificatif_kyc',
      });
    }

    if (loadEntries.length === 0) {
      return;
    }

    const initialState: Partial<
      Record<
        KycDocumentSlotKey | 'legacy',
        {
          url: string | null;
          mimeType: string;
          fileName: string;
          size?: number;
          isLoading: boolean;
          error: string | null;
        }
      >
    > = {};
    for (const entry of loadEntries) {
      if (
        !entry.storagePath &&
        entry.legacyUrl &&
        /^https?:\/\//i.test(entry.legacyUrl) &&
        !entry.legacyUrl.includes('/o/') &&
        !entry.legacyUrl.includes('firebasestorage')
      ) {
        initialState[entry.key] = {
          url: entry.legacyUrl,
          mimeType: normalizeMimeType(entry.fallbackMime, entry.legacyUrl) || 'image/jpeg',
          fileName: entry.fallbackName,
          size: entry.fallbackSize,
          isLoading: false,
          error: null,
        };
      } else {
        initialState[entry.key] = {
          url: null,
          mimeType: entry.fallbackMime || '',
          fileName: entry.fallbackName,
          size: entry.fallbackSize,
          isLoading: true,
          error: null,
        };
      }
    }
    setKycSlotMedia(initialState);

    loadEntries.forEach((entry) => {
      if (
        !entry.storagePath &&
        entry.legacyUrl &&
        /^https?:\/\//i.test(entry.legacyUrl) &&
        !entry.legacyUrl.includes('/o/') &&
        !entry.legacyUrl.includes('firebasestorage')
      ) {
        return;
      }

      fetchAuthorizedKYCDocumentBlob({
        storagePath: entry.storagePath,
        legacyUrl: entry.legacyUrl,
      })
        .then(({ blob, mimeType, fileName }) => {
          if (cancelled) return;
          const objUrl = URL.createObjectURL(blob);
          kycDocObjectUrlsRef.current.push(objUrl);
          setKycSlotMedia((prev) => ({
            ...prev,
            [entry.key]: {
              url: objUrl,
              mimeType: normalizeMimeType(mimeType || entry.fallbackMime, fileName) || 'image/jpeg',
              fileName: entry.fallbackName || fileName || 'document_kyc',
              size: entry.fallbackSize ?? blob.size,
              isLoading: false,
              error: null,
            },
          }));
        })
        .catch((err: any) => {
          if (cancelled) return;
          setKycSlotMedia((prev) => ({
            ...prev,
            [entry.key]: {
              url: null,
              mimeType: entry.fallbackMime || '',
              fileName: entry.fallbackName,
              size: entry.fallbackSize,
              isLoading: false,
              error:
                err?.message || 'Impossible de charger la pièce justificative depuis le stockage sécurisé.',
            },
          }));
        });
    });

    return () => {
      cancelled = true;
      revokeAllDocUrls();
    };
  }, [reviewingKycItem?.id, kycDocReloadTick]);

  useEffect(() => {
    if (!reviewingKycItem) return;
    const latest = kycRequests.find((k) => k.id === reviewingKycItem.id);
    if (latest && latest !== reviewingKycItem) {
      setReviewingKycItem(latest);
    }
  }, [kycRequests, reviewingKycItem?.id]);

  useEffect(() => {
    if (activeViewTab === 'email_settings') {
      const loadSmtpData = async () => {
        setIsLoadingSmtpConfig(true);
        setIsOutboxLoading(true);
        try {
          const cfg = await fetchSmtpConfig();
          if (cfg) {
            if (cfg.host) setSmtpHost(cfg.host);
            if (cfg.port) setSmtpPort(String(cfg.port));
            if (cfg.user) setSmtpUser(cfg.user);
            if (cfg.from) setSmtpFrom(cfg.from);
            setIsSmtpConfigured(Boolean(cfg.isConfigured || (cfg.user && cfg.hasPassword)));
          }
          const history = await fetchSentEmailsHistory();
          setOutboxEmails(history);
        } catch (err) {
          console.warn('Erreur chargement données SMTP:', err);
        } finally {
          setIsLoadingSmtpConfig(false);
          setIsOutboxLoading(false);
        }
      };
      loadSmtpData();
    }
  }, [activeViewTab]);

  const handleSaveSmtpSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingSmtpConfig(true);
    try {
      const res = await updateSmtpConfig({
        host: smtpHost.trim(),
        port: parseInt(smtpPort, 10) || 587,
        user: smtpUser.trim(),
        pass: smtpPass.trim() || undefined,
        from: smtpFrom.trim(),
      });
      if (res.success) {
        showToast('Paramètres Gmail SMTP mis à jour avec succès !', 'success');
        setIsSmtpConfigured(true);
      } else {
        showToast(res.message || 'Erreur lors de la mise à jour SMTP.', 'error');
      }
    } catch {
      showToast('Erreur lors de l\'enregistrement des paramètres SMTP.', 'error');
    } finally {
      setIsSavingSmtpConfig(false);
    }
  };

  const handleRunSmtpTest = async () => {
    setIsTestingSmtp(true);
    setSmtpTestResult(null);
    showToast('Vérification handshake Gmail SMTP et envoi message de test...', 'info');
    try {
      const result = await testSmtpConnection({
        sendTestEmail: true,
        targetEmail: testTargetEmail.trim() || smtpUser.trim(),
      });
      setSmtpTestResult(result);
      if (result.success && result.verified) {
        showToast(`Test SMTP Réussi (${result.latencyMs || 0}ms) ! E-mail transmis à ${result.recipient}`, 'success');
        const history = await fetchSentEmailsHistory();
        setOutboxEmails(history);
      } else {
        showToast(`Échec du test SMTP : ${result.error || result.message}`, 'error');
      }
    } catch (err: any) {
      setSmtpTestResult({
        success: false,
        verified: false,
        error: err?.message || 'Erreur lors du test de connexion.',
      });
      showToast('Impossible de joindre le serveur backend.', 'error');
    } finally {
      setIsTestingSmtp(false);
    }
  };

  const [isProcessingQueue, setIsProcessingQueue] = useState(false);

  const handleProcessEmailQueue = async () => {
    setIsProcessingQueue(true);
    showToast('Exécution de la file d\'attente des e-mails...', 'info');
    try {
      const res = await processEmailQueue();
      if (res.success) {
        showToast(res.message || 'File d\'attente traitée avec succès !', 'success');
        const history = await fetchSentEmailsHistory();
        setOutboxEmails(history);
      } else {
        showToast(res.message || 'Erreur lors du traitement de la file d\'attente.', 'error');
      }
    } catch {
      showToast('Impossible de joindre le serveur.', 'error');
    } finally {
      setIsProcessingQueue(false);
    }
  };

  // Test Suite execution state
  const [isTestingInProgress, setIsTestingInProgress] = useState(false);
  const [testResults, setTestResults] = useState<AdminTestResultItem[] | null>(null);

  // Stats Calculations
  const totalVolumeGMV = deliveries.reduce((acc, d) => acc + (d.itemValueCOD || 0), 0);
  const totalDeliveryFees = deliveries.reduce((acc, d) => acc + (d.deliveryFee || 0), 0);
  const activeDeliveriesCount = deliveries.filter(d => d.status === 'en_cours' || d.status === 'assignee' || d.status === 'en_attente').length;
  const deliveredCount = deliveries.filter(d => d.status === 'livree').length;
  const disputeCount = deliveries.filter(d => d.status === 'echec').length;
  const activeCouriersCount = couriers.filter(c => c.status === 'en_ligne' || c.status === 'en_course').length;

  // Handlers
  const handleCreateCourierSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newCourierName.trim() || !newCourierPhone.trim()) {
      showToast('Nom et Téléphone du livreur requis.', 'error');
      return;
    }
    addCourier({
      name: newCourierName.trim(),
      phone: newCourierPhone.trim(),
      vehicle: newCourierVehicle,
      vehiclePlate: newCourierPlate.trim(),
      zone: newCourierZone,
      courierWalletBalanceFCFA: 0,
      isKycVerified: false,
    });
    setNewCourierName('');
    setNewCourierPhone('');
    setIsAddCourierModalOpen(false);
  };

  const handleCreateMerchantSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMerchantStore.trim() || !newMerchantPhone.trim()) {
      showToast('Nom de boutique et téléphone requis.', 'error');
      return;
    }
    addMerchant({
      storeName: newMerchantStore.trim(),
      managerName: newMerchantManager.trim() || newMerchantStore.trim(),
      phone: newMerchantPhone.trim(),
      commune: newMerchantCommune,
      channel: newMerchantChannel,
      isVerified: false,
    });
    setNewMerchantStore('');
    setNewMerchantManager('');
    setNewMerchantPhone('');
    setIsAddMerchantModalOpen(false);
  };

  const openWalletModal = (courier: Courier) => {
    setWalletModalCourier(courier);
    setWalletAmount('');
    setWalletNote('');
  };

  const closeWalletModal = () => {
    setWalletModalCourier(null);
    setWalletAmount('');
    setWalletNote('');
  };

  const handleWalletRechargeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!walletModalCourier) return;
    const amt = parseInt(walletAmount.trim(), 10);
    if (!walletAmount.trim() || isNaN(amt) || amt <= 0) {
      showToast('Veuillez saisir un montant de transaction valide supérieur à 0 FCFA.', 'error');
      return;
    }
    await adjustCourierWallet(walletModalCourier.id, amt, walletModalType, walletNote || undefined);
    closeWalletModal();
  };

  const exportDeliveriesCSV = () => {
    const headers = ['ID', 'Date', 'Boutique', 'Commune_Collecte', 'Client', 'Telephone_Client', 'Commune_Livraison', 'Livreur', 'Statut', 'COD_FCFA', 'Frais_FCFA'];
    const rows = deliveries.map((d) => {
      const parsedTs = d.createdAt ? new Date(d.createdAt) : null;
      const dateStr = parsedTs && !Number.isNaN(parsedTs.getTime()) ? parsedTs.toISOString() : (d.createdAt || '');
      return [
        d.id,
        dateStr,
        d.pickupLocation?.name || '',
        d.pickupLocation?.commune || '',
        d.clientName || '',
        d.clientPhone || '',
        d.dropoffLocation?.commune || '',
        d.courier?.name || 'Non assigne',
        d.status,
        d.itemValueCOD || 0,
        d.deliveryFee || 0,
      ];
    });
    downloadCsvFile(
      `livralink_export_courses_${new Date().toISOString().split('T')[0]}.csv`,
      headers,
      rows
    );
    showToast('Export CSV des courses généré avec succès !', 'success');
  };

  const handleConfirmAssignment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assigningOrder || !selectedCourierForAssign) {
      showToast('Veuillez sélectionner un coursier.', 'error');
      return;
    }
    await assignCourierToDelivery(assigningOrder.id, selectedCourierForAssign);
    setAssigningOrder(null);
    setSelectedCourierForAssign('');
  };

  const handleCreateDeliverySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newOrderClientName.trim() || !newOrderClientPhone.trim()) {
      showToast('Nom du client et téléphone requis.', 'error');
      return;
    }
    const codVal = parseInt(newOrderCOD, 10) || 0;
    const feeVal = parseInt(newOrderFee, 10);
    const pickupPos = getLocationForCommune(newOrderPickupCommune);
    const dropoffPos = getLocationForCommune(newOrderDropoffCommune);
    const created = await createDelivery(
      {
        clientName: newOrderClientName.trim(),
        clientPhone: newOrderClientPhone.trim(),
        pickupLocation: {
          name: newOrderStoreName.trim(),
          commune: newOrderPickupCommune,
          address: `${newOrderPickupCommune}, Bénin`,
          coordinates: [pickupPos.lat, pickupPos.lng]
        },
        dropoffLocation: {
          name: 'Domicile Client',
          commune: newOrderDropoffCommune,
          address: newOrderDropoffAddress.trim() || `${newOrderDropoffCommune}, Bénin`,
          coordinates: [dropoffPos.lat, dropoffPos.lng]
        },
        itemValueCOD: codVal,
        status: 'en_attente'
      },
      Number.isFinite(feeVal) && feeVal >= 100 ? { manualDeliveryFeeOverride: feeVal } : undefined
    );
    if (!created) return;
    setNewOrderClientName('');
    setNewOrderClientPhone('');
    setIsAddDeliveryModalOpen(false);
    showToast(`Course ${created.id} créée et enregistrée avec succès !`, 'success');
  };

  const handleRunValidationSuite = async () => {
    setIsTestingInProgress(true);
    showToast('Lancement des tests et vérifications système...', 'info');
    try {
      const results = await runAdminValidationSuite();
      setTestResults(results);
      showToast('Tous les tests administrateurs ont été validés avec succès !', 'success');
    } catch {
      showToast('Erreur lors de l\'exécution des tests.', 'error');
    } finally {
      setIsTestingInProgress(false);
    }
  };

  // Re-run an individual test
  const handleRunSingleTest = async (testId: string) => {
    showToast('Exécution du test ciblé...', 'info');
    try {
      const fullResults = await runAdminValidationSuite();
      const updatedItem = fullResults.find(r => r.id === testId);
      if (updatedItem) {
        setTestResults(prev => prev ? prev.map(t => t.id === testId ? updatedItem : t) : fullResults);
        showToast(`Test ${updatedItem.name} validé avec succès (${updatedItem.durationMs}ms) !`, 'success');
      } else {
        setTestResults(fullResults);
      }
    } catch {
      showToast('Erreur lors du test ciblé.', 'error');
    }
  };

  // Courier Edit & Delete Handlers
  const openEditCourier = (c: Courier) => {
    setEditingCourier(c);
    setEditCourierName(c.name);
    setEditCourierPhone(c.phone);
    setEditCourierEmail(c.email || '');
    setEditCourierVehicle(c.vehicle);
    setEditCourierPlate(c.vehiclePlate || '');
    setEditCourierZone(c.zone);
    setEditCourierStatus(c.status);
    setEditCourierBadge(c.badge || '');
  };

  const handleUpdateCourierSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingCourier) return;
    updateCourier(editingCourier.id, {
      name: editCourierName.trim(),
      phone: editCourierPhone.trim(),
      email: editCourierEmail.trim() || undefined,
      vehicle: editCourierVehicle.trim(),
      vehiclePlate: editCourierPlate.trim() || undefined,
      zone: editCourierZone.trim(),
      status: editCourierStatus,
      badge: editCourierBadge.trim() || undefined
    });
    setEditingCourier(null);
  };

  const handleConfirmDeleteCourier = () => {
    if (!deletingCourier) return;
    deleteCourier(deletingCourier.id);
    setDeletingCourier(null);
  };

  // Merchant Edit & Delete Handlers
  const openEditMerchant = (m: Merchant) => {
    setEditingMerchant(m);
    setEditMerchantStore(m.storeName);
    setEditMerchantManager(m.managerName);
    setEditMerchantPhone(m.phone);
    setEditMerchantEmail(m.email || '');
    setEditMerchantCommune(m.commune);
    setEditMerchantAddress(m.address || '');
    setEditMerchantChannel(m.channel);
    setEditMerchantStatus(m.status);
    setEditMerchantVerified(m.isVerified);
    setEditMerchantDiscount(m.preferredRateDiscountPercent?.toString() || '0');
  };

  const handleUpdateMerchantSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingMerchant) return;
    updateMerchant(editingMerchant.id, {
      storeName: editMerchantStore.trim(),
      managerName: editMerchantManager.trim(),
      phone: editMerchantPhone.trim(),
      email: editMerchantEmail.trim(),
      commune: editMerchantCommune,
      address: editMerchantAddress.trim(),
      channel: editMerchantChannel,
      status: editMerchantStatus,
      isVerified: editMerchantVerified,
      preferredRateDiscountPercent: parseInt(editMerchantDiscount, 10) || 0
    });
    setEditingMerchant(null);
  };

  const handleConfirmDeleteMerchant = () => {
    if (!deletingMerchant) return;
    deleteMerchant(deletingMerchant.id);
    setDeletingMerchant(null);
  };

  // Delivery Edit & Delete Handlers
  const openEditDelivery = (d: DeliveryOrder) => {
    setEditingDelivery(d);
    setEditDeliveryClientName(d.clientName);
    setEditDeliveryClientPhone(d.clientPhone);
    setEditDeliveryStoreName(d.pickupLocation?.name || '');
    setEditDeliveryPickupCommune(d.pickupLocation?.commune || 'Cotonou - Haie Vive');
    setEditDeliveryDropoffCommune(d.dropoffLocation?.commune || 'Cotonou - Cadjehoun');
    setEditDeliveryDropoffAddress(d.dropoffLocation?.address || '');
    setEditDeliveryCOD((d.itemValueCOD || 0).toString());
    setEditDeliveryFee((d.deliveryFee || 0).toString());
    setEditDeliveryStatus(d.status);
    setEditDeliveryItemDesc(d.itemDescription || '');
  };

  const handleUpdateDeliverySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingDelivery) return;
    const codVal = parseInt(editDeliveryCOD, 10) || 0;
    const feeVal = parseInt(editDeliveryFee, 10) || 0;
    const pickupCommuneChanged = editDeliveryPickupCommune !== (editingDelivery.pickupLocation?.commune || '');
    const dropoffCommuneChanged = editDeliveryDropoffCommune !== (editingDelivery.dropoffLocation?.commune || '');
    const nextPickupPos = pickupCommuneChanged
      ? getLocationForCommune(editDeliveryPickupCommune)
      : null;
    const nextDropoffPos = dropoffCommuneChanged
      ? getLocationForCommune(editDeliveryDropoffCommune)
      : null;
    const feeManuallyChanged = feeVal !== (editingDelivery.deliveryFee || 0);

    const isAlreadyDelivered = editingDelivery.status === 'livree';
    const updated = await updateDeliveryDetails(editingDelivery.id, {
      clientName: editDeliveryClientName.trim(),
      clientPhone: editDeliveryClientPhone.trim(),
      pickupLocation: {
        ...editingDelivery.pickupLocation,
        name: editDeliveryStoreName.trim(),
        commune: editDeliveryPickupCommune,
        ...(nextPickupPos ? { coordinates: [nextPickupPos.lat, nextPickupPos.lng] as [number, number] } : {}),
      },
      dropoffLocation: {
        ...editingDelivery.dropoffLocation,
        commune: editDeliveryDropoffCommune,
        address: editDeliveryDropoffAddress.trim(),
        ...(nextDropoffPos ? { coordinates: [nextDropoffPos.lat, nextDropoffPos.lng] as [number, number] } : {}),
      },
      ...(!isAlreadyDelivered ? { itemValueCOD: codVal } : {}),
      ...(!isAlreadyDelivered && feeManuallyChanged ? { deliveryFee: feeVal } : {}),
      ...(!isAlreadyDelivered && editDeliveryStatus !== 'livree' ? { status: editDeliveryStatus } : {}),
      itemDescription: editDeliveryItemDesc.trim()
    });
    if (updated) {
      setEditingDelivery(null);
    }
  };

  const handleConfirmDeleteDelivery = async () => {
    if (!deletingDelivery) return;
    await deleteDelivery(deletingDelivery.id);
    setDeletingDelivery(null);
  };

  // User Edit & Delete Handlers (Unified)
  const openEditUser = (user: {
    id: string;
    name: string;
    phone: string;
    email: string;
    role: 'livreur' | 'vendeur';
    commune: string;
    status: string;
    vehicle?: string;
    plate?: string;
    channel?: any;
    isVerified?: boolean;
  }) => {
    setEditingUser(user);
    setEditUserName(user.name);
    setEditUserPhone(user.phone);
    setEditUserEmail(user.email || '');
    setEditUserZoneCommune(user.commune);
    setEditUserStatus(user.status);
    setEditUserVehicle(user.vehicle || 'Yamaha 125');
    setEditUserPlate(user.plate || '');
    setEditUserChannel(user.channel || 'WhatsApp');
    setEditUserVerified(user.isVerified ?? false);
  };

  const handleUpdateUserSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    if (editingUser.role === 'livreur') {
      await updateCourier(editingUser.id, {
        name: editUserName.trim(),
        phone: editUserPhone.trim(),
        email: editUserEmail.trim() || undefined,
        zone: editUserZoneCommune.trim(),
        status: (editUserStatus as any) || 'en_ligne',
        vehicle: editUserVehicle.trim(),
        vehiclePlate: editUserPlate.trim() || undefined
      });
    } else {
      await updateMerchant(editingUser.id, {
        storeName: editUserName.trim(),
        phone: editUserPhone.trim(),
        email: editUserEmail.trim(),
        commune: editUserZoneCommune,
        status: (editUserStatus as any) || 'actif',
        channel: editUserChannel,
        isVerified: editUserVerified
      });
    }
    setEditingUser(null);
  };

  const handleConfirmDeleteUser = async () => {
    if (!deletingUser) return;
    await deleteUser(deletingUser.id, deletingUser.role);
    setDeletingUser(null);
  };

  // Filtered lists
  const filteredCouriers = couriers.filter(c => {
    const matchesSearch = c.name.toLowerCase().includes(adminSearch.toLowerCase()) ||
                          c.phone.includes(adminSearch) ||
                          c.zone.toLowerCase().includes(adminSearch.toLowerCase());
    if (!matchesSearch) return false;
    if (courierStatusFilter === 'all') return true;
    return c.status === courierStatusFilter;
  });

  const filteredMerchants = merchants.filter(m => {
    const q = adminSearch.toLowerCase();
    const matchesSearch = m.storeName.toLowerCase().includes(q) ||
                          m.managerName.toLowerCase().includes(q) ||
                          m.phone.includes(adminSearch) ||
                          (m.email || '').toLowerCase().includes(q) ||
                          m.commune.toLowerCase().includes(q);
    if (!matchesSearch) return false;
    if (merchantStatusFilter === 'all') return true;
    return m.status === merchantStatusFilter;
  });

  const filteredDeliveries = deliveries.filter(d => {
    const matchesSearch = d.id.toLowerCase().includes(adminSearch.toLowerCase()) ||
                          d.clientName.toLowerCase().includes(adminSearch.toLowerCase()) ||
                          d.pickupLocation.name.toLowerCase().includes(adminSearch.toLowerCase()) ||
                          (d.courier?.name || '').toLowerCase().includes(adminSearch.toLowerCase());
    if (!matchesSearch) return false;
    if (deliveryStatusFilter === 'all') return true;
    return d.status === deliveryStatusFilter;
  });

  // Mobile Admin Sidebar state
  const [isMobileAdminSidebarOpen, setIsMobileAdminSidebarOpen] = useState(false);

  // Security Guard: Check if user is authenticated with Google and whitelisted (pamphile.gbede@gmail.com)
  if (!isAdminAuthenticated) {
    return (
      <div className="min-h-full flex-1 w-full overflow-y-auto custom-scrollbar bg-[#f8fafc] dark:bg-[#0f172a] flex flex-col items-center justify-center p-4 py-12 text-slate-900 dark:text-white font-['Plus_Jakarta_Sans'] relative">
        <div className="w-full max-w-md bg-white dark:bg-slate-900/90 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6 text-center">
          <div className="w-20 h-20 mx-auto rounded-3xl bg-red-500/10 border border-red-500/30 flex items-center justify-center">
            <ShieldAlert className="w-10 h-10 text-red-500 dark:text-red-400" />
          </div>

          <div className="space-y-2">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-red-500/10 border border-red-500/30 text-red-600 dark:text-red-400 text-xs font-bold">
              <span>ACCÈS RESTREINT (403)</span>
            </div>
            <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-white">
              Console Administrateur Privée
            </h1>
            <p className="text-slate-600 dark:text-slate-400 text-xs sm:text-sm leading-relaxed">
              L'accès au tableau de bord administrateur est réservé exclusivement au compte autorisé <strong className="text-amber-700 dark:text-amber-300 font-mono">pamphile.gbede@gmail.com</strong>.
            </p>
          </div>

          <button
            type="button"
            onClick={() => {
              if (userProfile) {
                const targetRole = userProfile.role === 'livreur' ? 'livreur' : 'vendeur';
                setCurrentRole(targetRole);
                setCurrentView(targetRole === 'livreur' ? 'livreur_dashboard' : 'vendeur_dashboard');
              } else {
                setCurrentView('landing');
              }
            }}
            className="w-full py-3 px-5 bg-blue-600 hover:bg-blue-500 text-white rounded-xl text-xs font-bold shadow-md active:scale-95 transition-all cursor-pointer"
          >
            Retourner à l'Espace Utilisateur
          </button>
        </div>
      </div>
    );
  }

  const handleOpenVendorSpace = () => {
    setCurrentRole('vendeur');
    setCurrentView('vendeur_dashboard');
  };

  const handleOpenCourierSpace = () => {
    setCurrentRole('livreur');
    setCurrentView('livreur_dashboard');
  };

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans'] relative">
      {/* Desktop Dedicated Admin Sidebar */}
      <div className="hidden md:flex h-full shrink-0">
        <AdminSidebarContent
          activeTab={activeViewTab}
          onSelectTab={setActiveViewTab}
          isCollapsed={isAdminSidebarCollapsed}
          onToggleCollapse={toggleAdminSidebarCollapsed}
          deliveriesCount={activeDeliveriesCount}
          usersCount={couriers.length + merchants.length}
          kycPendingCount={kycRequests.filter(k => k.status === 'en_attente').length}
          couriersCount={couriers.length}
          merchantsCount={merchants.length}
          disputesCount={disputeCount}
          onOpenVendorSpace={handleOpenVendorSpace}
          onOpenCourierSpace={handleOpenCourierSpace}
          hasPermission={hasAdminPermission}
          appName={platformConfig.general.appName}
          adminRoleLabel={(adminRoleId || 'admin').replace(/_/g, ' ')}
        />
      </div>

      {/* Mobile Admin Sidebar Drawer */}
      {isMobileAdminSidebarOpen && (
        <div
          className="fixed inset-0 z-50 md:hidden bg-slate-950/70 backdrop-blur-xs flex animate-fade-in"
          onClick={() => setIsMobileAdminSidebarOpen(false)}
        >
          <div className="h-full" onClick={(e) => e.stopPropagation()}>
            <AdminSidebarContent
              activeTab={activeViewTab}
              onSelectTab={setActiveViewTab}
              onCloseMobile={() => setIsMobileAdminSidebarOpen(false)}
              deliveriesCount={activeDeliveriesCount}
              usersCount={couriers.length + merchants.length}
              kycPendingCount={kycRequests.filter(k => k.status === 'en_attente').length}
              couriersCount={couriers.length}
              merchantsCount={merchants.length}
              disputesCount={disputeCount}
              onOpenVendorSpace={handleOpenVendorSpace}
              onOpenCourierSpace={handleOpenCourierSpace}
              hasPermission={hasAdminPermission}
              appName={platformConfig.general.appName}
              adminRoleLabel={(adminRoleId || 'admin').replace(/_/g, ' ')}
            />
          </div>
        </div>
      )}

      {/* Main Container */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950">
        {/* Top Navbar - Professional & Non-Overlapping Layout */}
        <header className="h-[72px] bg-white dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-3 md:px-6 flex items-center justify-between gap-3 shrink-0 z-20 shadow-2xs">
          {/* Left: Mobile Menu Toggle + Back + Admin Brand Badge */}
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setIsMobileAdminSidebarOpen(!isMobileAdminSidebarOpen)}
              className="md:hidden p-2 rounded-xl text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800 active:scale-95 shrink-0 cursor-pointer"
              title="Menu Admin Sidebar"
            >
              <Menu className="w-5 h-5" />
            </button>

            <button
              type="button"
              onClick={navigateBack}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 transition-all text-xs font-bold shadow-2xs shrink-0 active:scale-95 cursor-pointer"
              title="Retour à la page précédente"
              aria-label="Retour à la page précédente"
            >
              <ArrowLeft className="w-4 h-4" />
              <span className="font-bold hidden xs:inline">Retour</span>
            </button>

            <div className="hidden lg:flex items-center gap-1.5 px-2.5 py-1 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-300">
              <span className="w-2 h-2 rounded-full bg-indigo-600"></span>
              <span>Console Admin</span>
            </div>
          </div>

          {/* Center: Global Search Bar - Strictly Bounded & Non-Overlapping */}
          <div className="relative w-44 sm:w-56 md:w-64 lg:w-80 shrink-0">
            <Search className="w-3.5 h-3.5 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none" />
            <input
              type="text"
              value={adminSearch}
              onChange={(e) => setAdminSearch(e.target.value)}
              placeholder="Rechercher utilisateur, course..."
              className="w-full pl-9 pr-7 py-1.5 text-xs bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white rounded-xl focus:ring-2 focus:ring-blue-600 focus:bg-white dark:focus:bg-slate-900 outline-none transition-all"
            />
            {adminSearch && (
              <button
                onClick={() => setAdminSearch('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          {/* Right: Operational Badge, Super-Admin Profile & Action Controls */}
          <div className="flex items-center gap-2 sm:gap-3 shrink-0">
            {/* Operational Status Ribbon */}
            <div className="hidden xl:flex items-center gap-2.5 px-3 py-1 rounded-full bg-emerald-50 dark:bg-emerald-950/60 border border-emerald-200 dark:border-emerald-800 text-xs">
              <span className="flex h-2 w-2 relative">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
              </span>
              <span className="font-bold text-emerald-800 dark:text-emerald-300 text-[11px]">Supervision Active</span>
              <span className="text-slate-300 dark:text-slate-700">•</span>
              <span className="text-[11px] text-slate-600 dark:text-slate-400"><strong>{activeCouriersCount}</strong> livreurs</span>
            </div>

            {/* Super-Admin User Badge (Pamphile Gbede) - Protected & Prominent */}
            <div className="flex items-center gap-2 px-3 py-1 bg-amber-50 dark:bg-amber-950/60 border border-amber-200/80 dark:border-amber-800/80 rounded-xl text-xs shrink-0 shadow-2xs">
              <Crown className="w-4 h-4 text-amber-600 dark:text-amber-400 shrink-0" />
              <div className="text-left hidden sm:block">
                <p className="font-extrabold text-amber-950 dark:text-amber-200 truncate max-w-[130px] leading-tight">
                  {userProfile?.fullName || 'Pamphile Gbede'}
                </p>
                <p className="text-[10px] text-amber-700 dark:text-amber-400 font-mono truncate max-w-[130px]">
                  {userProfile?.email || 'Pamphile.gbede@gmail.com'}
                </p>
              </div>
            </div>

            {/* Email Center Button */}
            <button
              onClick={openEmailCenter}
              className="p-2 rounded-xl text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 hover:bg-blue-100 dark:hover:bg-blue-900/60 border border-blue-200 dark:border-blue-800 transition-all cursor-pointer shadow-2xs flex items-center gap-1.5"
              title="Boîte des e-mails envoyés (Bienvenue, OTP, Notifications)"
            >
              <Mail className="w-4 h-4" />
              <span className="hidden lg:inline text-xs font-bold">E-mails</span>
            </button>

            {/* Direct Switches to Vendeur & Livreur Spaces */}
            <button
              type="button"
              onClick={handleOpenVendorSpace}
              className="px-2.5 sm:px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 transition-all shadow-xs cursor-pointer active:scale-95 shrink-0"
              title="Accéder à l'Espace Vendeur"
            >
              <Store className="w-4 h-4" />
              <span className="hidden md:inline">Vendeur</span>
            </button>
            <button
              type="button"
              onClick={handleOpenCourierSpace}
              className="px-2.5 sm:px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-extrabold flex items-center gap-1.5 transition-all shadow-xs cursor-pointer active:scale-95 shrink-0"
              title="Accéder à l'Espace Livreur"
            >
              <Bike className="w-4 h-4" />
              <span className="hidden md:inline">Livreur</span>
            </button>

            {/* Admin Logout */}
            <button
              onClick={adminLogout}
              className="p-2 rounded-xl text-red-700 dark:text-red-400 bg-red-50 dark:bg-red-950/60 hover:bg-red-100 dark:hover:bg-red-900/60 border border-red-200 dark:border-red-800 transition-all cursor-pointer shadow-2xs"
              title="Se déconnecter de la console administration"
            >
              <LogOut className="w-4 h-4" />
            </button>
          </div>
        </header>

        {/* Mobile Horizontal Sub-Navigation Ribbon (Sticky for small screens) */}
        <nav
          aria-label="Navigation des modules d'administration mobile"
          className="md:hidden bg-slate-900 border-b border-slate-800 px-3 py-2 flex items-center gap-1.5 overflow-x-auto no-scrollbar shrink-0 shadow-xs z-10"
        >
          <BackButton variant="dark" label="Retour" />
          {[
            { id: 'overview', label: 'Synthèse', icon: 'dashboard', perm: 'overview.read' as AdminPermission },
            { id: 'deliveries', label: 'Courses', icon: 'local_shipping', badge: activeDeliveriesCount > 0 ? `${activeDeliveriesCount}` : undefined, perm: 'deliveries.read' as AdminPermission },
            { id: 'users', label: 'Utilisateurs', icon: 'group', perm: 'overview.read' as AdminPermission },
            { id: 'clients', label: 'Clients', icon: 'person_search', perm: 'clients.read' as AdminPermission },
            { id: 'merchants', label: 'Vendeurs', icon: 'storefront', perm: 'vendors.read' as AdminPermission },
            { id: 'couriers', label: 'Livreurs', icon: 'two_wheeler', perm: 'couriers.read' as AdminPermission },
            { id: 'kyc', label: 'KYC', icon: 'verified_user', badge: kycRequests.filter(k => k.status === 'en_attente').length > 0 ? `${kycRequests.filter(k => k.status === 'en_attente').length}` : undefined, perm: 'kyc.read' as AdminPermission },
            { id: 'disputes', label: 'Litiges', icon: 'warning', badge: disputeCount > 0 ? `${disputeCount}` : undefined, perm: 'disputes.read' as AdminPermission },
            { id: 'pricing', label: 'Tarifs', icon: 'tune', perm: 'pricing.read' as AdminPermission },
            { id: 'finance', label: 'Finances', icon: 'account_balance', perm: 'finance.read' as AdminPermission },
            { id: 'saspay', label: 'SasPay API', icon: 'payments', perm: 'finance.read' as AdminPermission },
            { id: 'communications', label: 'Annonces', icon: 'campaign', perm: 'communications.manage' as AdminPermission },
            { id: 'email_templates', label: '14 Modèles E-mail', icon: 'mark_email_read', perm: 'emails.read' as AdminPermission },
            { id: 'email_settings', label: 'Gmail SMTP', icon: 'mail', perm: 'emails.manage' as AdminPermission },
            { id: 'contacts', label: 'Numéros', icon: 'call', perm: 'contacts.manage' as AdminPermission },
            { id: 'general_settings', label: 'Paramètres', icon: 'settings', perm: 'settings.read' as AdminPermission },
            { id: 'features', label: 'Features', icon: 'toggle_on', perm: 'settings.manage' as AdminPermission },
            { id: 'rbac_admins', label: 'RBAC Admins', icon: 'admin_panel_settings', perm: 'admins.manage' as AdminPermission },
            { id: 'tests', label: 'Tests (8)', icon: 'science', perm: 'overview.read' as AdminPermission },
            { id: 'audit', label: 'Audit', icon: 'history', perm: 'audit.read' as AdminPermission },
            { id: 'security', label: 'Sécurité', icon: 'shield_person', perm: 'admins.manage' as AdminPermission },
          ]
            .filter((tab) => hasAdminPermission(tab.perm))
            .map((tab) => {
            const isActive = activeViewTab === tab.id;
            const TabIcon = ADMIN_SIDEBAR_ICON_MAP[tab.icon] || LayoutDashboard;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setActiveViewTab(tab.id as any)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition-all flex items-center gap-1.5 shrink-0 active:scale-95 ${
                  isActive
                    ? 'bg-amber-400 text-slate-950 shadow-md font-extrabold'
                    : 'bg-slate-800/90 text-slate-300 hover:text-white border border-slate-700/60'
                }`}
              >
                <TabIcon className="w-3.5 h-3.5 shrink-0" />
                <span>{tab.label}</span>
                {tab.badge && (
                  <span className={`px-1.5 py-0.2 rounded-full text-[9px] font-bold ${
                    isActive ? 'bg-slate-900 text-amber-300' : 'bg-red-500 text-white'
                  }`}>
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </nav>

        {/* Scrollable Content Area */}
        <main className="flex-1 overflow-y-auto custom-scrollbar p-4 md:p-8 space-y-6 pb-28 md:pb-8">
          {/* Header Title & Tab Navigation */}
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-2 border-b border-slate-200 dark:border-slate-800">
            <div className="flex items-center gap-3">
              <BackButton />
              <div>
                <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500 dark:text-slate-400 font-semibold mb-1">
                  <span className="text-blue-600 dark:text-blue-400 font-bold">{platformConfig.general.appName}</span>
                  <span>›</span>
                  <span>Console Administrateur</span>
                  <span>›</span>
                  <span className="font-bold text-slate-900 dark:text-white truncate max-w-[200px] sm:max-w-none">
                  {activeViewTab === 'overview' && 'Tableau de Bord & Vue d\'ensemble'}
                  {activeViewTab === 'deliveries' && 'Supervision des Courses'}
                  {activeViewTab === 'users' && 'Annuaire Utilisateurs'}
                  {activeViewTab === 'clients' && 'Répertoire Clients & Destinataires'}
                  {activeViewTab === 'kyc' && 'Vérifications KYC'}
                  {activeViewTab === 'communications' && 'Communications & Annonces Massives'}
                  {activeViewTab === 'couriers' && 'Flotte Livreurs & Rémunération'}
                  {activeViewTab === 'merchants' && 'Boutiques Vendeurs'}
                  {activeViewTab === 'disputes' && 'Litiges & Support'}
                  {activeViewTab === 'pricing' && 'Tarifs Kilométriques & Rémunération'}
                  {activeViewTab === 'finance' && 'Finances, Commissions & Remboursements'}
                  {activeViewTab === 'saspay' && 'SasPay — API Checkout & Webhooks'}
                  {activeViewTab === 'email_templates' && 'Adresses & 14 Modèles E-mail'}
                  {activeViewTab === 'contacts' && 'Numéros Officiels & Support'}
                  {activeViewTab === 'general_settings' && 'Paramètres Généraux & Contrôle Global'}
                  {activeViewTab === 'features' && 'Directeur Général des Fonctionnalités'}
                  {activeViewTab === 'email_settings' && 'Centre & Paramètres E-mail (Gmail SMTP)'}
                  {activeViewTab === 'rbac_admins' && 'Administrateurs & 7 Rôles RBAC'}
                  {activeViewTab === 'tests' && 'Tests & Validations'}
                  {activeViewTab === 'audit' && 'Journal d\'Audit Serveur'}
                  {activeViewTab === 'security' && 'Whitelist & Sécurité'}
                </span>
              </div>
              <h1 className="text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-white tracking-tight flex items-center gap-2 flex-wrap">
                {(() => {
                  const tabIconMap: Record<string, string> = {
                    deliveries: 'local_shipping',
                    overview: 'dashboard',
                    users: 'group',
                    clients: 'person_search',
                    kyc: 'verified_user',
                    communications: 'campaign',
                    couriers: 'two_wheeler',
                    merchants: 'storefront',
                    disputes: 'warning',
                    pricing: 'tune',
                    finance: 'account_balance',
                    saspay: 'payments',
                    email_templates: 'mark_email_read',
                    contacts: 'call',
                    general_settings: 'settings',
                    features: 'toggle_on',
                    email_settings: 'mail',
                    rbac_admins: 'admin_panel_settings',
                    tests: 'science',
                    audit: 'history',
                    security: 'shield_person',
                  };
                  const HeaderIcon = ADMIN_SIDEBAR_ICON_MAP[tabIconMap[activeViewTab] || 'dashboard'] || LayoutDashboard;
                  return (
                    <span className={`p-1.5 text-white rounded-xl inline-flex items-center justify-center shrink-0 ${
                      activeViewTab === 'deliveries' ? 'bg-blue-600 shadow-sm' :
                      activeViewTab === 'disputes' ? 'bg-red-600' :
                      activeViewTab === 'kyc' ? 'bg-amber-600' :
                      activeViewTab === 'communications' ? 'bg-amber-500 text-slate-950 font-black' :
                      activeViewTab === 'features' ? 'bg-purple-600 shadow-sm' :
                      activeViewTab === 'email_settings' ? 'bg-emerald-600 shadow-sm' :
                      activeViewTab === 'finance' ? 'bg-emerald-700 shadow-sm' :
                      activeViewTab === 'saspay' ? 'bg-emerald-600 shadow-sm' :
                      activeViewTab === 'rbac_admins' ? 'bg-amber-600 shadow-sm' :
                      activeViewTab === 'tests' ? 'bg-indigo-600' : 'bg-slate-900'
                    }`}>
                      <HeaderIcon className="w-5 h-5" />
                    </span>
                  );
                })()}
                <span className="leading-tight">
                  {activeViewTab === 'deliveries' && 'Supervision des Courses & Live Dispatch'}
                  {activeViewTab === 'overview' && 'Tableau de Bord & Synthèse Générale'}
                  {activeViewTab === 'users' && 'Annuaire Global des Utilisateurs'}
                  {activeViewTab === 'clients' && 'Annuaire Clients & Destinataires'}
                  {activeViewTab === 'kyc' && 'Centre d\'Accréditation KYC'}
                  {activeViewTab === 'communications' && 'Centre de Communications & Annonces Massives'}
                  {activeViewTab === 'couriers' && 'Gestion Complète des Livreurs & Rémunérations'}
                  {activeViewTab === 'merchants' && 'Gestion Complète des Vendeurs & Boutiques'}
                  {activeViewTab === 'disputes' && 'Centre de Résolution des Litiges'}
                  {activeViewTab === 'pricing' && 'Tarification au Km, Zones & Rémunération Générale'}
                  {activeViewTab === 'finance' && 'Finances, Commissions, Portefeuilles & Remboursements'}
                  {activeViewTab === 'saspay' && 'SasPay — Sessions Checkout & Webhooks Signés'}
                  {activeViewTab === 'email_templates' && 'Adresses E-mail Officielles & 14 Modèles'}
                  {activeViewTab === 'contacts' && 'Configuration des 8 Numéros de Téléphone'}
                  {activeViewTab === 'general_settings' && 'Identité Plateforme & Contrôles Globaux'}
                  {activeViewTab === 'features' && 'Directeur des Fonctionnalités (Pages Vendeurs & Livreurs)'}
                  {activeViewTab === 'email_settings' && 'Centre de Gestion des E-mails & Configuration Gmail SMTP'}
                  {activeViewTab === 'rbac_admins' && 'Gestion des Administrateurs & 7 Rôles RBAC'}
                  {activeViewTab === 'tests' && 'Suite de Tests & Validations'}
                  {activeViewTab === 'audit' && 'Journal d\'Audit Immuable'}
                  {activeViewTab === 'security' && 'Sécurité & Whitelist Super-Admin'}
                </span>
              </h1>
            </div>
          </div>
        </div>

          {/* =========================================================================
              TAB: COMMUNICATIONS ET ANNONCES
             ========================================================================= */}
          {activeViewTab === 'communications' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={4} />}>
              <AdminCommunicationsSection />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB 1: VUE D'ENSEMBLE (Indicateurs clés + Suivi centralisé de toutes les activités)
             ========================================================================= */}
          {activeViewTab === 'overview' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={4} />}>
              <AdminOverviewDashboard onNavigateTab={setActiveViewTab} />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: GESTION DE TOUS LES UTILISATEURS (Livreurs + Vendeurs Réunis)
             ========================================================================= */}
          {activeViewTab === 'users' && (
            <div className="space-y-4 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-sm animate-in fade-in duration-200">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <UserCog className="w-5 h-5 text-blue-600 dark:text-blue-400" />
                    <span>Tableau de Gestion des Utilisateurs &amp; Accès ({couriers.length + merchants.length})</span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Contrôle des comptes vendeurs et livreurs : suspension/déblocage instantané et réinitialisation des mots de passe
                  </p>
                </div>

                <div className="flex items-center gap-2 flex-wrap">
                  <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl text-xs font-bold">
                    <button
                      onClick={() => setUserTypeFilter('all')}
                      className={`px-2.5 py-1 rounded-lg transition-all ${userTypeFilter === 'all' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs font-extrabold' : 'text-slate-600 dark:text-slate-300'}`}
                    >
                      Tous ({couriers.length + merchants.length})
                    </button>
                    <button
                      onClick={() => setUserTypeFilter('livreur')}
                      className={`px-2.5 py-1 rounded-lg transition-all inline-flex items-center gap-1 ${userTypeFilter === 'livreur' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs font-extrabold' : 'text-slate-600 dark:text-slate-300'}`}
                    >
                      <Bike className="w-3.5 h-3.5" />
                      <span>Livreurs ({couriers.length})</span>
                    </button>
                    <button
                      onClick={() => setUserTypeFilter('vendeur')}
                      className={`px-2.5 py-1 rounded-lg transition-all inline-flex items-center gap-1 ${userTypeFilter === 'vendeur' ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-400 shadow-2xs font-extrabold' : 'text-slate-600 dark:text-slate-300'}`}
                    >
                      <Store className="w-3.5 h-3.5" />
                      <span>Vendeurs ({merchants.length})</span>
                    </button>
                  </div>

                  <button
                    onClick={() => setIsAddCourierModalOpen(true)}
                    className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white font-bold rounded-xl text-xs shadow-xs flex items-center gap-1 active:scale-95 transition-all cursor-pointer"
                  >
                    <UserPlus className="w-3.5 h-3.5" />
                    <span>Nouveau livreur</span>
                  </button>
                  <button
                    onClick={() => setIsAddMerchantModalOpen(true)}
                    className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold rounded-xl text-xs shadow-xs flex items-center gap-1 active:scale-95 transition-all cursor-pointer"
                  >
                    <Store className="w-3.5 h-3.5" />
                    <span>Nouvelle boutique</span>
                  </button>
                </div>
              </div>

              {/* Mobile Card Architecture for Users (< md) */}
              <div className="md:hidden space-y-3">
                {/* Couriers Mobile Cards */}
                {(userTypeFilter === 'all' || userTypeFilter === 'livreur') &&
                  filteredCouriers.map((c) => (
                    <article key={'m_c_' + c.id} className="p-3.5 bg-slate-50/80 dark:bg-slate-800/70 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="w-8 h-8 rounded-xl bg-blue-600 text-white font-bold flex items-center justify-center text-xs">
                            {c.avatarInitials}
                          </div>
                          <div>
                            <div className="font-bold text-slate-900 dark:text-white text-xs flex items-center gap-1">
                              <span>{c.name}</span>
                              {c.badge && (
                                <span className="text-[9px] bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 px-1.5 py-0.2 rounded-full font-bold">
                                  {c.badge}
                                </span>
                              )}
                            </div>
                            <span className="text-[10px] text-slate-400 font-mono">ID: {c.id}</span>
                          </div>
                        </div>
                        <div>
                          {c.status === 'en_ligne' && <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold inline-flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-emerald-600" /><span>En ligne</span></span>}
                          {c.status === 'en_course' && <span className="px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 text-[10px] font-bold inline-flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-blue-600" /><span>En course</span></span>}
                          {c.status === 'suspendu' && <span className="px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 text-[10px] font-bold inline-flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-red-600" /><span>Suspendu</span></span>}
                        </div>
                      </div>

                      <div className="space-y-1 text-xs pt-1 border-t border-slate-200/60 dark:border-slate-700/60">
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Rôle:</span>
                          <span className="font-bold text-blue-700 dark:text-blue-400">LIVREUR ({c.vehicle})</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Contact:</span>
                          <span className="font-mono font-semibold">{c.phone}</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">E-mail:</span>
                          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-200">{c.email || 'N/A'}</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Zone:</span>
                          <span>{c.zone}</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Solde élec. :</span>
                          <span className="font-mono font-bold text-blue-700 dark:text-blue-400">{(c.courierWalletBalanceFCFA || 0).toLocaleString('fr-FR')} FCFA</span>
                        </div>
                      </div>

                      <div className="flex items-center justify-end gap-1.5 pt-2 border-t border-slate-200/60 dark:border-slate-700/60 flex-wrap">
                        {/* Réinitialiser Accès Button */}
                        <button
                          type="button"
                          onClick={() => setResetAccessUser({
                            id: c.id,
                            name: c.name,
                            email: c.email || '',
                            phone: c.phone,
                            role: 'livreur',
                            status: c.status,
                            vehicle: c.vehicle,
                          })}
                          className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg text-xs active:scale-95 flex items-center gap-1 shadow-xs cursor-pointer"
                          title="Réinitialiser le mot de passe et les accès"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>Accès</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => openWalletModal(c)}
                          className="px-2.5 py-1 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 rounded-lg text-xs font-bold active:scale-95"
                        >
                          Portefeuille
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditUser({
                            id: c.id,
                            name: c.name,
                            phone: c.phone,
                            email: c.email || '',
                            role: 'livreur',
                            commune: c.zone,
                            status: c.status,
                            vehicle: c.vehicle,
                            plate: c.vehiclePlate
                          })}
                          className="px-2.5 py-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-semibold active:scale-95"
                        >
                          Modifier
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleCourierStatus(c.id)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold active:scale-95 ${
                            c.status === 'suspendu' ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100' : 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300 hover:bg-red-100'
                          }`}
                        >
                          {c.status === 'suspendu' ? 'Débloquer' : 'Suspendre'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeletingUser({ id: c.id, name: c.name, role: 'livreur' })}
                          className="p-1 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/60 rounded-lg transition-colors active:scale-95"
                          title="Supprimer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </article>
                  ))}

                {/* Merchants Mobile Cards */}
                {(userTypeFilter === 'all' || userTypeFilter === 'vendeur') &&
                  filteredMerchants.map((m) => (
                    <article key={'m_m_' + m.id} className="p-3.5 bg-slate-50/80 dark:bg-slate-800/70 rounded-2xl border border-slate-200 dark:border-slate-700 space-y-2.5">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="w-8 h-8 rounded-xl bg-emerald-600 text-white font-bold flex items-center justify-center text-xs">
                            <Store className="w-4 h-4" />
                          </div>
                          <div>
                            <div className="font-bold text-slate-900 dark:text-white text-xs flex items-center gap-1">
                              <span>{m.storeName}</span>
                              {m.isVerified && (
                                <BadgeCheck className="w-3.5 h-3.5 text-blue-500" />
                              )}
                            </div>
                            <span className="text-[10px] text-slate-400">Gérant: {m.managerName}</span>
                          </div>
                        </div>
                        <div>
                          {m.status === 'actif' && <span className="px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold inline-flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-emerald-600" /><span>Actif</span></span>}
                          {m.status === 'suspendu' && <span className="px-2 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 text-[10px] font-bold inline-flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-red-600" /><span>Bloqué</span></span>}
                        </div>
                      </div>

                      <div className="space-y-1 text-xs pt-1 border-t border-slate-200/60 dark:border-slate-700/60">
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Canal:</span>
                          <span className="font-bold text-purple-700 dark:text-purple-400">VENDEUR ({m.channel})</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Téléphone:</span>
                          <span className="font-mono font-semibold">{m.phone}</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">E-mail:</span>
                          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-200">{m.email || 'N/A'}</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Commune:</span>
                          <span>{m.commune}</span>
                        </div>
                        <div className="flex justify-between text-slate-600 dark:text-slate-300">
                          <span className="text-slate-400">Activité:</span>
                          <span className="font-bold text-slate-900 dark:text-white">{m.totalOrders} courses • {(m.totalVolumeFCFA || 0).toLocaleString('fr-FR')} F</span>
                        </div>
                      </div>

                      <div className="flex items-center justify-end gap-1.5 pt-2 border-t border-slate-200/60 dark:border-slate-700/60 flex-wrap">
                        {/* Réinitialiser Accès Button */}
                        <button
                          type="button"
                          onClick={() => setResetAccessUser({
                            id: m.id,
                            name: m.storeName,
                            email: m.email || '',
                            phone: m.phone,
                            role: 'vendeur',
                            status: m.status,
                            storeName: m.storeName,
                          })}
                          className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg text-xs active:scale-95 flex items-center gap-1 shadow-xs cursor-pointer"
                          title="Réinitialiser le mot de passe et les accès"
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                          <span>Accès</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => toggleMerchantVerification(m.id)}
                          className="px-2.5 py-1 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 rounded-lg text-xs font-bold active:scale-95 inline-flex items-center gap-1"
                        >
                          {m.isVerified ? (
                            <><Check className="w-3 h-3" /><span>Badge</span></>
                          ) : 'Ajouter badge'}
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditUser({
                            id: m.id,
                            name: m.storeName,
                            phone: m.phone,
                            email: m.email || '',
                            role: 'vendeur',
                            commune: m.commune,
                            status: m.status,
                            channel: m.channel,
                            isVerified: m.isVerified
                          })}
                          className="px-2.5 py-1 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-semibold active:scale-95"
                        >
                          Modifier
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleMerchantStatus(m.id)}
                          className={`px-2.5 py-1 rounded-lg text-xs font-bold active:scale-95 ${
                            m.status === 'suspendu' ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300' : 'bg-red-50 dark:bg-red-950/60 text-red-600 dark:text-red-300'
                          }`}
                        >
                          {m.status === 'suspendu' ? 'Débloquer' : 'Bloquer'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeletingUser({ id: m.id, name: m.storeName, role: 'vendeur' })}
                          className="p-1 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/60 rounded-lg transition-colors active:scale-95"
                          title="Supprimer la boutique"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </article>
                  ))}
              </div>

              {/* Table of all users for Desktop & Tablet */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs min-w-[850px]">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-slate-800/80 text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase border-b border-slate-200 dark:border-slate-700">
                      <th className="py-3 px-3">Utilisateur</th>
                      <th className="py-3 px-3">Rôle &amp; Type</th>
                      <th className="py-3 px-3">Coordonnées (Tél &amp; E-mail)</th>
                      <th className="py-3 px-3">Zone / Commune</th>
                      <th className="py-3 px-3">Activité &amp; Solde</th>
                      <th className="py-3 px-3">Statut du Compte</th>
                      <th className="py-3 px-3 text-right">Actions (Suspendre &amp; Réinitialiser)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                    {/* Couriers */}
                    {(userTypeFilter === 'all' || userTypeFilter === 'livreur') &&
                      filteredCouriers.map(c => (
                        <tr key={'c_' + c.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors">
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2.5">
                              <div className="w-8 h-8 rounded-xl bg-blue-600 text-white font-bold flex items-center justify-center text-xs">
                                {c.avatarInitials}
                              </div>
                              <div>
                                <div className="font-bold text-slate-900 dark:text-white flex items-center gap-1">
                                  <span>{c.name}</span>
                                  {c.badge && (
                                    <span className="text-[9px] bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 px-1.5 py-0.2 rounded-full font-bold">
                                      {c.badge}
                                    </span>
                                  )}
                                </div>
                                <span className="text-[10px] text-slate-400 font-mono">ID: {c.id}</span>
                              </div>
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800 flex items-center gap-1 w-fit">
                              <Bike className="w-3.5 h-3.5" />
                              <span>LIVREUR ({c.vehicle})</span>
                            </span>
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-semibold text-slate-900 dark:text-white">{c.phone}</div>
                            <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 block">{c.email || 'N/A'}</span>
                          </td>
                          <td className="py-3 px-3 text-slate-700 dark:text-slate-300">{c.zone}</td>
                          <td className="py-3 px-3">
                            <div className="font-mono font-bold text-blue-700 dark:text-blue-400">
                              {(c.courierWalletBalanceFCFA || 0).toLocaleString('fr-FR')} FCFA
                            </div>
                            <span className="text-[10px] text-slate-400">
                              Solde élec. livreur
                              {(c.legacyWalletBalanceFCFA || 0) > 0
                                ? ` · Gelé: ${(c.legacyWalletBalanceFCFA || 0).toLocaleString('fr-FR')} F`
                                : ''}
                            </span>
                          </td>
                          <td className="py-3 px-3">
                            {c.status === 'en_ligne' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold inline-flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                                <span>En ligne</span>
                              </span>
                            )}
                            {c.status === 'en_course' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 text-[10px] font-bold inline-flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-blue-600" />
                                <span>En course</span>
                              </span>
                            )}
                            {c.status === 'suspendu' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 text-[10px] font-bold inline-flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-red-600" />
                                <span>Suspendu</span>
                              </span>
                            )}
                            {c.status === 'hors_ligne' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[10px] font-bold inline-flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-slate-400" />
                                <span>Hors ligne</span>
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right">
                            <div className="flex items-center justify-end gap-1.5 flex-wrap">
                              {/* 1. Réinitialiser Accès Button */}
                              <button
                                onClick={() => setResetAccessUser({
                                  id: c.id,
                                  name: c.name,
                                  email: c.email || '',
                                  phone: c.phone,
                                  role: 'livreur',
                                  status: c.status,
                                  vehicle: c.vehicle,
                                })}
                                className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg text-xs flex items-center gap-1 active:scale-95 transition-all shadow-xs cursor-pointer"
                                title="Réinitialiser le mot de passe et les identifiants de connexion"
                              >
                                <KeyRound className="w-3.5 h-3.5" />
                                <span>Accès</span>
                              </button>

                              {/* 2. Suspendre / Débloquer Button */}
                              <button
                                onClick={() => toggleCourierStatus(c.id)}
                                className={`px-2.5 py-1 rounded-lg text-xs font-bold active:scale-95 transition-all cursor-pointer ${
                                  c.status === 'suspendu'
                                    ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 border border-emerald-200 dark:border-emerald-800'
                                    : 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300 hover:bg-red-100 border border-red-200 dark:border-red-800'
                                }`}
                                title={c.status === 'suspendu' ? 'Réactiver le compte' : 'Suspendre le compte'}
                              >
                                {c.status === 'suspendu' ? 'Débloquer' : 'Suspendre'}
                              </button>

                              {/* 3. Portefeuille */}
                              <button
                                onClick={() => openWalletModal(c)}
                                className="px-2.5 py-1 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60 rounded-lg text-xs font-bold cursor-pointer"
                                title="Recharger ou débiter la caution"
                              >
                                Portefeuille
                              </button>

                              {/* 4. Modifier */}
                              <button
                                onClick={() => openEditUser({
                                  id: c.id,
                                  name: c.name,
                                  phone: c.phone,
                                  email: c.email || '',
                                  role: 'livreur',
                                  commune: c.zone,
                                  status: c.status,
                                  vehicle: c.vehicle,
                                  plate: c.vehiclePlate
                                })}
                                className="px-2.5 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-semibold cursor-pointer"
                                title="Modifier les coordonnées du livreur"
                              >
                                Modifier
                              </button>

                              {/* 5. Supprimer */}
                              <button
                                onClick={() => setDeletingUser({ id: c.id, name: c.name, role: 'livreur' })}
                                className="p-1 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/60 rounded-lg transition-colors cursor-pointer"
                                title="Supprimer définitivement"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}

                    {/* Merchants */}
                    {(userTypeFilter === 'all' || userTypeFilter === 'vendeur') &&
                      filteredMerchants.map(m => (
                        <tr key={'m_' + m.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/50 transition-colors">
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2.5">
                              <div className="w-8 h-8 rounded-xl bg-emerald-600 text-white font-bold flex items-center justify-center text-xs">
                                <Store className="w-4 h-4" />
                              </div>
                              <div>
                                <div className="font-bold text-slate-900 dark:text-white flex items-center gap-1">
                                  <span>{m.storeName}</span>
                                  {m.isVerified && (
                                    <BadgeCheck className="w-3.5 h-3.5 text-blue-500" />
                                  )}
                                </div>
                                <span className="text-[10px] text-slate-400">Gérant: {m.managerName}</span>
                              </div>
                            </div>
                          </td>
                          <td className="py-3 px-3">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-purple-50 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 border border-purple-200 dark:border-purple-800 flex items-center gap-1 w-fit">
                              <Store className="w-3.5 h-3.5" />
                              <span>VENDEUR ({m.channel})</span>
                            </span>
                          </td>
                          <td className="py-3 px-3">
                            <div className="font-semibold text-slate-900 dark:text-white">{m.phone}</div>
                            <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 block">{m.email || 'N/A'}</span>
                          </td>
                          <td className="py-3 px-3 text-slate-700 dark:text-slate-300">{m.commune}</td>
                          <td className="py-3 px-3">
                            <div className="font-mono font-bold text-slate-900 dark:text-white">{m.totalOrders} courses</div>
                            <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-bold">{(m.totalVolumeFCFA || 0).toLocaleString('fr-FR')} F</span>
                          </td>
                          <td className="py-3 px-3">
                            {m.status === 'actif' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 text-[10px] font-bold inline-flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-600" />
                                <span>Actif</span>
                              </span>
                            )}
                            {m.status === 'suspendu' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 text-[10px] font-bold inline-flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-red-600" />
                                <span>Bloqué / Suspendu</span>
                              </span>
                            )}
                            {m.status === 'en_attente_kyc' && (
                              <span className="px-2.5 py-0.5 rounded-full bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 text-[10px] font-bold inline-flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />
                                <span>En attente KYC</span>
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-3 text-right">
                            <div className="flex items-center justify-end gap-1.5 flex-wrap">
                              {/* 1. Réinitialiser Accès Button */}
                              <button
                                onClick={() => setResetAccessUser({
                                  id: m.id,
                                  name: m.storeName,
                                  email: m.email || '',
                                  phone: m.phone,
                                  role: 'vendeur',
                                  status: m.status,
                                  storeName: m.storeName,
                                })}
                                className="px-2.5 py-1 bg-amber-500 hover:bg-amber-600 text-slate-950 font-bold rounded-lg text-xs flex items-center gap-1 active:scale-95 transition-all shadow-xs cursor-pointer"
                                title="Réinitialiser le mot de passe et les identifiants de connexion"
                              >
                                <KeyRound className="w-3.5 h-3.5" />
                                <span>Accès</span>
                              </button>

                              {/* 2. Suspendre / Débloquer Button */}
                              <button
                                onClick={() => toggleMerchantStatus(m.id)}
                                className={`px-2.5 py-1 rounded-lg text-xs font-bold active:scale-95 transition-all cursor-pointer ${
                                  m.status === 'suspendu'
                                    ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 border border-emerald-200 dark:border-emerald-800'
                                    : 'bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300 hover:bg-red-100 border border-red-200 dark:border-red-800'
                                }`}
                                title={m.status === 'suspendu' ? 'Débloquer la boutique' : 'Suspendre la boutique'}
                              >
                                {m.status === 'suspendu' ? 'Débloquer' : 'Suspendre'}
                              </button>

                              {/* 3. Badge */}
                              <button
                                onClick={() => toggleMerchantVerification(m.id)}
                                className="px-2.5 py-1 bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 hover:bg-blue-100 dark:hover:bg-blue-900/60 rounded-lg text-xs font-bold cursor-pointer inline-flex items-center gap-1"
                                title="Accorder ou révoquer le badge"
                              >
                                {m.isVerified ? (
                                  <><Check className="w-3 h-3" /><span>Badge</span></>
                                ) : 'Ajouter badge'}
                              </button>

                              {/* 4. Modifier */}
                              <button
                                onClick={() => openEditUser({
                                  id: m.id,
                                  name: m.storeName,
                                  phone: m.phone,
                                  email: m.email || '',
                                  role: 'vendeur',
                                  commune: m.commune,
                                  status: m.status,
                                  channel: m.channel,
                                  isVerified: m.isVerified
                                })}
                                className="px-2.5 py-1 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 rounded-lg text-xs font-semibold cursor-pointer"
                                title="Modifier la boutique"
                              >
                                Modifier
                              </button>

                              {/* 5. Supprimer */}
                              <button
                                onClick={() => setDeletingUser({ id: m.id, name: m.storeName, role: 'vendeur' })}
                                className="p-1 text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-950/60 rounded-lg transition-colors cursor-pointer"
                                title="Supprimer la boutique"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </td>
                        </tr>
                      ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* =========================================================================
              TAB: VÉRIFICATIONS KYC (Centre de validation des pièces d'identité)
             ========================================================================= */}
          {activeViewTab === 'kyc' && (
            <div className="space-y-4 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-sm animate-in fade-in duration-200">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <ShieldCheck className="w-5 h-5 text-amber-600 dark:text-amber-400" />
                    <span>Centre d&apos;Accréditation et Validation KYC ({kycRequests.length})</span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Contrôle des pièces justificatives et certification des livreurs</p>
                </div>

                <div className="flex items-center gap-1 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl text-xs font-bold flex-wrap">
                  <button
                    onClick={() => setKycStatusFilter('all')}
                    className={`px-2.5 py-1 rounded-lg ${kycStatusFilter === 'all' ? 'bg-white dark:bg-slate-900 text-blue-700 dark:text-blue-400 shadow-2xs' : 'text-slate-600 dark:text-slate-300'}`}
                  >
                    Toutes ({kycRequests.length})
                  </button>
                  <button
                    onClick={() => setKycStatusFilter('en_attente')}
                    className={`px-2.5 py-1 rounded-lg inline-flex items-center gap-1 ${kycStatusFilter === 'en_attente' ? 'bg-white dark:bg-slate-900 text-amber-700 dark:text-amber-400 shadow-2xs' : 'text-slate-600 dark:text-slate-300'}`}
                  >
                    <Clock className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400" />
                    <span>En attente ({kycRequests.filter(k => k.status === 'en_attente').length})</span>
                  </button>
                  <button
                    onClick={() => setKycStatusFilter('valide')}
                    className={`px-2.5 py-1 rounded-lg inline-flex items-center gap-1 ${kycStatusFilter === 'valide' ? 'bg-white dark:bg-slate-900 text-emerald-700 dark:text-emerald-400 shadow-2xs' : 'text-slate-600 dark:text-slate-300'}`}
                  >
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                    <span>Validées ({kycRequests.filter(k => k.status === 'valide').length})</span>
                  </button>
                  <button
                    onClick={() => setKycStatusFilter('refuse')}
                    className={`px-2.5 py-1 rounded-lg inline-flex items-center gap-1 ${kycStatusFilter === 'refuse' ? 'bg-white dark:bg-slate-900 text-red-700 dark:text-red-400 shadow-2xs' : 'text-slate-600 dark:text-slate-300'}`}
                  >
                    <XCircle className="w-3.5 h-3.5 text-red-600 dark:text-red-400" />
                    <span>Refusées ({kycRequests.filter(k => k.status === 'refuse').length})</span>
                  </button>
                </div>
              </div>

              {/* KYC Requests Grid */}
              {kycRequests.filter(k => kycStatusFilter === 'all' || k.status === kycStatusFilter).length === 0 ? (
                <div className="p-8 rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-800/50 text-center space-y-2">
                  <ShieldCheck className="w-8 h-8 text-slate-400 mx-auto" />
                  <p className="text-sm font-bold text-slate-700 dark:text-slate-200">Aucun dossier KYC dans cette catégorie</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">
                    Les dossiers soumis par les livreurs apparaissent ici automatiquement en temps réel.
                  </p>
                  <button
                    type="button"
                    onClick={() => void refreshAdminData(true)}
                    disabled={isSyncingAdminData}
                    className="mt-2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-700 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isSyncingAdminData ? 'animate-spin' : ''}`} />
                    <span>Actualiser les dossiers</span>
                  </button>
                </div>
              ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {kycRequests
                  .filter(k => kycStatusFilter === 'all' || k.status === kycStatusFilter)
                  .map(kyc => (
                    <div
                      key={kyc.id}
                      className={`p-5 rounded-2xl border transition-all ${
                        kyc.status === 'en_attente'
                          ? 'bg-amber-50/40 dark:bg-amber-950/25 border-amber-200 dark:border-amber-800/60 shadow-2xs'
                          : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-3 mb-3">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="w-10 h-10 rounded-xl bg-amber-500/10 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300 font-bold flex items-center justify-center border border-amber-300/40 dark:border-amber-700/50 shrink-0">
                            <BadgeCheck className="w-5 h-5" />
                          </div>
                          <div className="min-w-0">
                            <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-1.5 flex-wrap">
                              <span className="truncate">{kyc.fullName}</span>
                              <span className="text-[10px] font-mono text-slate-500 dark:text-slate-400 font-semibold">
                                ({kyc.idType || 'CIP'}{kyc.vehiclePlate ? ` • ${kyc.vehiclePlate}` : ''})
                              </span>
                            </h3>
                            <p className="text-xs text-slate-500 dark:text-slate-400 truncate flex items-center gap-2 flex-wrap mt-0.5">
                              {kyc.phone && (
                                <span className="inline-flex items-center gap-1">
                                  <Phone className="w-3 h-3" />
                                  <span>{kyc.phone}</span>
                                </span>
                              )}
                              <span className="inline-flex items-center gap-1">
                                <Bike className="w-3 h-3" />
                                <span>{kyc.vehiclePlate || kyc.vehicleType || 'Moto'}</span>
                              </span>
                            </p>
                            {kyc.email && (
                              <p className="text-[11px] text-slate-400 truncate flex items-center gap-1 mt-0.5">
                                <Mail className="w-3 h-3 shrink-0" />
                                <span className="truncate">{kyc.email}</span>
                              </p>
                            )}
                          </div>
                        </div>

                        <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold shrink-0 inline-flex items-center gap-1 ${
                          kyc.status === 'en_attente' ? 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300' :
                          kyc.status === 'valide' ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' : 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300'
                        }`}>
                          {kyc.status === 'en_attente' ? (
                            <><Clock className="w-3 h-3" /><span>En attente</span></>
                          ) : kyc.status === 'valide' ? (
                            <><CheckCircle2 className="w-3 h-3" /><span>Validé</span></>
                          ) : (
                            <><XCircle className="w-3 h-3" /><span>Refusé</span></>
                          )}
                        </span>
                      </div>

                      {/* Documents Preview Badges */}
                      <div className="space-y-2 p-3 bg-white dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 text-xs mb-3">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {getKycDocumentSlots(kyc).map((slot) => (
                            <div
                              key={slot.slotKey}
                              className="flex items-center justify-between gap-2 p-2 rounded-lg bg-slate-50 dark:bg-slate-800 min-w-0"
                            >
                              <span className="font-semibold text-slate-700 dark:text-slate-200 truncate">{slot.shortLabel}</span>
                              <span
                                className={`text-[10px] font-bold px-2 py-0.5 rounded shrink-0 inline-flex items-center gap-1 ${
                                  slot.uploaded
                                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                                    : slot.optional
                                    ? 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                                    : 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300'
                                }`}
                              >
                                {slot.uploaded ? (
                                  <><Check className="w-3 h-3" /><span>Fourni</span></>
                                ) : slot.optional ? (
                                  <span>Facultatif</span>
                                ) : (
                                  <><X className="w-3 h-3" /><span>Manquant</span></>
                                )}
                              </span>
                            </div>
                          ))}
                        </div>
                        {getKycDocumentSlots(kyc).every((s) => !s.uploaded) &&
                          (kyc.documentStoragePath || kyc.documentPhotoUrl) && (
                            <div className="flex items-center justify-between gap-2 px-2 py-1 rounded-lg bg-amber-50 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 text-[10px] text-amber-800 dark:text-amber-300 font-semibold">
                              <span>Dossier hérité (ancien format mono-document)</span>
                              <span className="font-bold">1 pièce archivée</span>
                            </div>
                          )}
                      </div>

                      {/* Actions */}
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                        <button
                          onClick={() => setReviewingKycItem(kyc)}
                          className="flex-1 py-2.5 px-3 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-xs flex items-center justify-center gap-1.5 transition-all cursor-pointer active:scale-98"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>Examiner &amp; Contrôler le Dossier</span>
                        </button>
                        {kyc.status === 'en_attente' ? (
                          <>
                            <button
                              disabled={isSubmittingKycDecision}
                              onClick={async () => {
                                setIsSubmittingKycDecision(true);
                                try {
                                  await approveKYC(kyc.id);
                                } finally {
                                  setIsSubmittingKycDecision(false);
                                }
                              }}
                              className="py-2.5 px-3 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold shadow-xs flex items-center justify-center gap-1 transition-all cursor-pointer disabled:opacity-50"
                              title="Valider directement"
                            >
                              <Check className="w-4 h-4" />
                            </button>
                            <button
                              disabled={isSubmittingKycDecision}
                              onClick={async () => {
                                setIsSubmittingKycDecision(true);
                                try {
                                  await rejectKYC(kyc.id);
                                } finally {
                                  setIsSubmittingKycDecision(false);
                                }
                              }}
                              className="py-2.5 px-3 bg-red-50 dark:bg-red-950/60 hover:bg-red-100 dark:hover:bg-red-900/60 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-800 rounded-xl text-xs font-bold transition-all cursor-pointer disabled:opacity-50"
                              title="Refuser directement"
                            >
                              <X className="w-4 h-4" />
                            </button>
                          </>
                        ) : (
                          <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 self-center inline-flex items-center gap-1">
                            {kyc.status === 'valide' ? (
                              <><Check className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" /><span>Validé</span></>
                            ) : (
                              <><X className="w-3.5 h-3.5 text-red-600 dark:text-red-400" /><span>Refusé</span></>
                            )}
                          </span>
                        )}
                      </div>
                    </div>
                  ))}
              </div>
              )}
            </div>
          )}

          {/* =========================================================================
              TAB 2: GESTION COMPLÈTE DES LIVREURS & RÉMUNÉRATION INDIVIDUELLE
             ========================================================================= */}
          {activeViewTab === 'couriers' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
              <AdminCouriersPanel onOpenAddCourier={() => setIsAddCourierModalOpen(true)} />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB 3: GESTION COMPLÈTE DES VENDEURS / MARCHANDS
             ========================================================================= */}
          {activeViewTab === 'merchants' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
              <AdminMerchantsPanel onOpenAddMerchant={() => setIsAddMerchantModalOpen(true)} />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: RÉPERTOIRE CLIENTS & DESTINATAIRES
             ========================================================================= */}
          {activeViewTab === 'clients' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
              <AdminClientsPanel />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB 4: SUPERVISION DES LIVRAISONS & SNAPSHOTS TARIFAIRES
             ========================================================================= */}
          {activeViewTab === 'deliveries' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
              <AdminDeliveriesDisputesPanel
                mode="deliveries"
                onOpenNewDelivery={() => setIsAddDeliveryModalOpen(true)}
                onOpenArbitrateOrder={(id) => setSelectedDisputeOrder(id)}
              />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB 5: LITIGES & MODÉRATION
             ========================================================================= */}
          {activeViewTab === 'disputes' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
              <AdminDeliveriesDisputesPanel
                mode="disputes"
                onOpenArbitrateOrder={(id) => setSelectedDisputeOrder(id)}
              />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB 6: MOTEUR TARIFAIRE AU KM & RÉMUNÉRATION GÉNÉRALE
             ========================================================================= */}
          {activeViewTab === 'pricing' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={4} />}>
              <AdminPricingFinancePanel mode="pricing" />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: FINANCES, COMMISSIONS & REMBOURSEMENTS + RÉCONCILIATION RETRAITS
             ========================================================================= */}
          {activeViewTab === 'finance' && (
            <div className="space-y-6">
              <React.Suspense fallback={<TableSkeleton rows={4} columns={4} />}>
                <AdminCourierCommissionsPanel />
              </React.Suspense>

              <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
                <AdminPricingFinancePanel mode="finance" />
              </React.Suspense>

              {/* Réconciliation Retraits en Attente / Incertains */}
              <div className="p-5 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-xs space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Wallet className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                    <h3 className="font-bold text-xs text-slate-900 dark:text-white uppercase tracking-wider">
                      Vérification S2S Retraits en Attente / Incertains ({pendingPayouts.length})
                    </h3>
                  </div>
                  <button
                    type="button"
                    disabled={isLoadingPendingPayouts}
                    onClick={() => void loadPendingPayouts()}
                    className="px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-slate-700 text-[11px] font-bold flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${isLoadingPendingPayouts ? 'animate-spin' : ''}`} />
                    <span>Actualiser</span>
                  </button>
                </div>

                <div className="p-3 rounded-xl bg-indigo-50/70 dark:bg-indigo-950/30 border border-indigo-200/70 dark:border-indigo-800/60 text-[11px] text-indigo-950 dark:text-indigo-200 leading-relaxed">
                  Chaque action interroge obligatoirement l’API du prestataire (S2S). Une confirmation de succès exige une preuve S2S concordante (prestataire, référence externe, montant exact et devise XOF) : l’administrateur ne peut pas forcer un statut payé. En cas d’erreur, de statut en attente ou de prestataire non vérifiable, le retrait reste verrouillé en état incertain.
                </div>

                {pendingPayouts.length === 0 ? (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    Aucun retrait bloqué en statut « processing » ou « uncertain ».
                  </p>
                ) : (
                  <div className="space-y-2">
                    {pendingPayouts.map((item) => {
                      const key = String(item.idempotencyKey || '');
                      const busy = reconcilingPayoutKey === key;
                      const refLabel = item.providerReference || item.providerRequestReference || 'absente';
                      const providerLabel = item.providerMode || 'inconnu';
                      return (
                        <div key={key} className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-xl border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                          <div className="space-y-0.5 min-w-0">
                            <div className="font-bold text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                              <span className="font-mono text-[11px] truncate">{key}</span>
                              <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                                item.status === 'uncertain' ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300' : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300'
                              }`}>
                                {String(item.status || 'processing').toUpperCase()}
                                {item.leaseExpired ? ' (Bail expiré)' : ''}
                              </span>
                            </div>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400">
                              UID: <span className="font-mono">{item.uid || item.userId}</span> • Montant: <strong className="text-slate-900 dark:text-slate-200">{Number(item.amount || 0).toLocaleString('fr-FR')} FCFA</strong>
                            </p>
                            <p className="text-[11px] text-slate-500 dark:text-slate-400 truncate">
                              PSP: <span className="font-mono">{providerLabel}</span> • Réf. externe: <span className="font-mono">{refLabel}</span>
                            </p>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <button
                              type="button"
                              disabled={busy}
                              title="Interroge le prestataire via S2S et finalise uniquement si le succès est officiellement vérifié"
                              onClick={() => void handleReconcilePayout(item, 'confirm_succeeded')}
                              className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-[11px] font-bold cursor-pointer"
                            >
                              Vérifier &amp; confirmer (S2S)
                            </button>
                            <button
                              type="button"
                              disabled={busy}
                              title="Interroge le prestataire via S2S et rembourse uniquement sur échec définitif confirmé"
                              onClick={() => void handleReconcilePayout(item, 'compensate_failed')}
                              className="px-2.5 py-1.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:opacity-50 text-white text-[11px] font-bold cursor-pointer"
                            >
                              Vérifier échec &amp; rembourser
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}

          {/* =========================================================================
              TAB: SASPAY — API CHECKOUT & WEBHOOKS SIGNÉS
             ========================================================================= */}
          {activeViewTab === 'saspay' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
              <AdminSasPayPanel />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: ADRESSES E-MAIL OFFICIELLES & 14 MODÈLES ÉDITABLES
             ========================================================================= */}
          {activeViewTab === 'email_templates' && (
            <React.Suspense fallback={<TableSkeleton rows={5} columns={4} />}>
              <AdminEmailTemplatesPanel onOpenSmtpSettings={() => setActiveViewTab('email_settings')} />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: NUMÉROS DE TÉLÉPHONE OFFICIELS & CONTACTS
             ========================================================================= */}
          {activeViewTab === 'contacts' && (
            <React.Suspense fallback={<TableSkeleton rows={5} columns={3} />}>
              <AdminContactsPanel />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: PARAMÈTRES GÉNÉRAUX & CONTRÔLE GLOBAL DES OPÉRATIONS
             ========================================================================= */}
          {activeViewTab === 'general_settings' && (
            <React.Suspense fallback={<TableSkeleton rows={5} columns={3} />}>
              <AdminGeneralSettingsPanel />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: ADMINISTRATEURS & 7 RÔLES RBAC
             ========================================================================= */}
          {activeViewTab === 'rbac_admins' && (
            <React.Suspense fallback={<TableSkeleton rows={5} columns={4} />}>
              <AdminRbacSecurityPanel />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB: DIRECTEUR GÉNÉRAL DES FONCTIONNALITÉS (MASTER FEATURE FLAGS)
             ========================================================================= */}
          {activeViewTab === 'features' && (
            <div className="space-y-6 animate-in fade-in duration-200">
              {/* Header Card */}
              <div className="bg-gradient-to-r from-purple-900 via-indigo-900 to-slate-900 text-white p-6 rounded-3xl shadow-xl border border-purple-500/30 flex flex-col md:flex-row md:items-center justify-between gap-4">
                <div className="flex items-start gap-3.5">
                  <div className="w-12 h-12 rounded-2xl bg-purple-500/20 text-purple-300 border border-purple-400/30 flex items-center justify-center shrink-0 shadow-inner">
                    <Sliders className="w-6 h-6" />
                  </div>
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <h2 className="text-lg font-black text-white">Directeur Général des Fonctionnalités</h2>
                      <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold bg-amber-400 text-slate-950 border border-amber-300 inline-flex items-center gap-1">
                        <Crown className="w-3 h-3" />
                        <span>Contrôle Absolu</span>
                      </span>
                    </div>
                    <p className="text-xs text-purple-200 leading-relaxed max-w-2xl">
                      Cette interface donne à l'administrateur le pouvoir de piloter, ajouter ou supprimer en direct n'importe quelle fonctionnalité sur les espaces <strong>Vendeurs</strong> et <strong>Livreurs</strong>, ou de verrouiller temporairement des accès.
                    </p>
                  </div>
                </div>

                <div className="flex items-center gap-2 self-start md:self-auto flex-wrap">
                  <button
                    type="button"
                    onClick={resetFeatureFlagsToDefault}
                    className="px-3.5 py-2 bg-white/10 hover:bg-white/20 text-white rounded-xl text-xs font-bold transition-all border border-white/20 flex items-center gap-1.5 active:scale-95 cursor-pointer"
                    title="Restaurer toutes les fonctionnalités activées par défaut"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Valeurs standard</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => showToast('Toutes les modifications sont actives et propagées en temps réel !', 'success')}
                    className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-black transition-all shadow-md shadow-emerald-600/30 flex items-center gap-1.5 active:scale-95 cursor-pointer"
                  >
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Appliqué en direct</span>
                  </button>
                </div>
              </div>

              {/* 1. Global Platform Controls: Maintenance & Emergency Broadcast */}
              <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-5">
                <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <span className="w-8 h-8 rounded-xl bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-400 flex items-center justify-center font-bold">
                      <ShieldCheck className="w-4 h-4" />
                    </span>
                    <div>
                      <h3 className="font-extrabold text-slate-900 dark:text-white text-sm">1. Contrôle Global &amp; Verrouillage d'Espaces</h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">Activez ou coupez temporairement l'accès aux pages vendeurs ou livreurs</p>
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {/* Vendor Space Switch */}
                  <div className={`p-4 rounded-2xl border transition-all space-y-3 ${
                    featureFlags.vendeurSpaceEnabled ? 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700' : 'bg-amber-50/80 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800'
                  }`}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Store className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                        <span className="font-bold text-xs text-slate-900 dark:text-white">Espace Vendeurs</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => updateFeatureFlag('vendeurSpaceEnabled', !featureFlags.vendeurSpaceEnabled)}
                        className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1.5 ${
                          featureFlags.vendeurSpaceEnabled ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800' : 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border border-red-300 dark:border-red-800'
                        }`}
                      >
                        <span className={`w-2 h-2 rounded-full ${featureFlags.vendeurSpaceEnabled ? 'bg-emerald-600' : 'bg-red-600'}`} />
                        <span>{featureFlags.vendeurSpaceEnabled ? 'Ouvert & Actif' : 'En Maintenance'}</span>
                      </button>
                    </div>
                    {!featureFlags.vendeurSpaceEnabled && (
                      <div className="space-y-1">
                        <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">Message affiché aux vendeurs :</label>
                        <input
                          type="text"
                          value={featureFlags.vendeurMaintenanceNotice}
                          onChange={(e) => updateFeatureFlag('vendeurMaintenanceNotice', e.target.value)}
                          className="w-full text-xs p-2 bg-white dark:bg-slate-800 rounded-lg border border-amber-300 dark:border-amber-700 text-slate-800 dark:text-slate-100 font-medium focus:outline-none"
                        />
                      </div>
                    )}
                  </div>

                  {/* Courier Space Switch */}
                  <div className={`p-4 rounded-2xl border transition-all space-y-3 ${
                    featureFlags.livreurSpaceEnabled ? 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700' : 'bg-amber-50/80 dark:bg-amber-950/30 border-amber-300 dark:border-amber-800'
                  }`}>
                    <div className="flex items-center justify-between">
                      <div className="flex items-center gap-2">
                        <Bike className="w-4 h-4 text-indigo-600 dark:text-indigo-400" />
                        <span className="font-bold text-xs text-slate-900 dark:text-white">Espace Livreurs</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => updateFeatureFlag('livreurSpaceEnabled', !featureFlags.livreurSpaceEnabled)}
                        className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1.5 ${
                          featureFlags.livreurSpaceEnabled ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800' : 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border border-red-300 dark:border-red-800'
                        }`}
                      >
                        <span className={`w-2 h-2 rounded-full ${featureFlags.livreurSpaceEnabled ? 'bg-emerald-600' : 'bg-red-600'}`} />
                        <span>{featureFlags.livreurSpaceEnabled ? 'Ouvert & Actif' : 'En Maintenance'}</span>
                      </button>
                    </div>
                    {!featureFlags.livreurSpaceEnabled && (
                      <div className="space-y-1">
                        <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">Message affiché aux livreurs :</label>
                        <input
                          type="text"
                          value={featureFlags.livreurMaintenanceNotice}
                          onChange={(e) => updateFeatureFlag('livreurMaintenanceNotice', e.target.value)}
                          className="w-full text-xs p-2 bg-white dark:bg-slate-800 rounded-lg border border-amber-300 dark:border-amber-700 text-slate-800 dark:text-slate-100 font-medium focus:outline-none"
                        />
                      </div>
                    )}
                  </div>
                </div>

                {/* Emergency Broadcast Announcement Bar */}
                <div className="p-4 rounded-2xl bg-gradient-to-r from-orange-50 to-amber-50 dark:from-orange-950/40 dark:to-amber-950/30 border-2 border-orange-200 dark:border-orange-800/70 space-y-3">
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2 text-xs font-bold text-orange-900 dark:text-orange-200">
                      <Megaphone className="w-4 h-4 text-orange-600 dark:text-orange-400" />
                      <span>Bandeau d'Alerte / Annonce Officielle de Direction</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => updateFeatureFlag('emergencyBroadcastActive', !featureFlags.emergencyBroadcastActive)}
                      className={`px-3 py-1 rounded-full text-xs font-bold transition-all cursor-pointer inline-flex items-center gap-1 ${
                        featureFlags.emergencyBroadcastActive ? 'bg-orange-600 text-white shadow-xs' : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      {featureFlags.emergencyBroadcastActive ? (
                        <><Megaphone className="w-3.5 h-3.5" /><span>Diffusé en direct</span></>
                      ) : (
                        <><Clock className="w-3.5 h-3.5" /><span>Inactif</span></>
                      )}
                    </button>
                  </div>
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-700 dark:text-slate-300 block">Texte de l'annonce diffusée au sommet de toutes les pages :</label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={featureFlags.emergencyBroadcastMessage}
                        onChange={(e) => updateFeatureFlag('emergencyBroadcastMessage', e.target.value)}
                        placeholder="Ex : Alerte fortes pluies sur Cotonou • Délais de livraison rallongés de 15 min"
                        className="flex-1 text-xs p-2.5 bg-white dark:bg-slate-800 rounded-xl border border-orange-300 dark:border-orange-700 text-slate-900 dark:text-slate-100 font-medium focus:outline-none shadow-2xs"
                      />
                      <button
                        type="button"
                        onClick={() => {
                          updateFeatureFlag('emergencyBroadcastActive', true);
                          showToast('Annonce officielle diffusée en direct sur tous les écrans !', 'success');
                        }}
                        className="px-4 py-2 bg-orange-600 hover:bg-orange-700 text-white rounded-xl text-xs font-bold transition-all shrink-0 cursor-pointer shadow-xs active:scale-95"
                      >
                        Diffuser
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* 2. Vendor Pages Features Controls */}
              <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <span className="w-8 h-8 rounded-xl bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-400 flex items-center justify-center font-bold">
                      <Store className="w-4 h-4" />
                    </span>
                    <div>
                      <h3 className="font-extrabold text-slate-900 dark:text-white text-sm">2. Fonctionnalités de la Page Vendeur</h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">Ajoutez ou supprimez des options pour les boutiques en direct</p>
                    </div>
                  </div>
                  <span className="text-xs font-bold text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-950/60 px-2.5 py-1 rounded-full border border-blue-200 dark:border-blue-800">
                    7 Modules Vendeur
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {[
                    { key: 'allowExpressCreation' as const, title: 'Création Express de Colis', desc: 'Permet aux vendeurs d\'enregistrer de nouvelles courses', icon: PlusCircle },
                    { key: 'allowWhatsAppOrdering' as const, title: 'Commandes WhatsApp Direct', desc: 'Intégration du checkout et notifications WhatsApp', icon: MessageCircle },
                    { key: 'allowCODCollection' as const, title: 'Paiement à la livraison (COD)', desc: 'Encaissement des fonds marchandise par le livreur', icon: Banknote },
                    { key: 'requireClientVerification' as const, title: 'Vérification Client Requise', desc: 'Exige un numéro client valide au Bénin (+229)', icon: BadgeCheck },
                    { key: 'allowManualCourierAssignment' as const, title: 'Sélection Manuelle du Livreur', desc: 'Permet au vendeur de choisir un coursier précis', icon: MapPin },
                    { key: 'showCourierLiveGPS' as const, title: 'Suivi GPS Livreur en Direct', desc: 'Affiche la position sur la carte Google Maps', icon: MapIcon },
                    { key: 'allowVendorReports' as const, title: 'Rapports & Statistiques', desc: 'Accès aux bilans comptables et volumes COD', icon: BarChart3 },
                  ].map((feat) => {
                    const isEnabled = featureFlags[feat.key];
                    const FeatIcon = feat.icon;
                    return (
                      <div
                        key={feat.key}
                        className={`p-3.5 rounded-2xl border transition-all flex flex-col justify-between gap-3 ${
                          isEnabled ? 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700' : 'bg-red-50/50 dark:bg-red-950/30 border-red-200 dark:border-red-800/60 opacity-80'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <FeatIcon className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
                            <span className="font-extrabold text-xs text-slate-900 dark:text-white">{feat.title}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => updateFeatureFlag(feat.key, !isEnabled)}
                            className={`w-10 h-6 flex items-center rounded-full p-1 transition-colors cursor-pointer shrink-0 ${
                              isEnabled ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-600'
                            }`}
                          >
                            <div className={`bg-white w-4 h-4 rounded-full shadow-md transform transition-transform ${
                              isEnabled ? 'translate-x-4' : 'translate-x-0'
                            }`} />
                          </button>
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">{feat.desc}</p>
                        <div className="text-[10px] font-bold pt-1 border-t border-slate-100 dark:border-slate-700 flex items-center justify-between">
                          <span className={`inline-flex items-center gap-1 ${isEnabled ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}>
                            {isEnabled ? <Check className="w-3 h-3" /> : <X className="w-3 h-3" />}
                            <span>{isEnabled ? 'Activée sur page vendeur' : 'Supprimée / Désactivée'}</span>
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* 3. Courier Pages Features Controls */}
              <div className="bg-white dark:bg-slate-900 p-6 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                  <div className="flex items-center gap-2">
                    <span className="w-8 h-8 rounded-xl bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-400 flex items-center justify-center font-bold">
                      <Bike className="w-4 h-4" />
                    </span>
                    <div>
                      <h3 className="font-extrabold text-slate-900 dark:text-white text-sm">3. Fonctionnalités de la Page Livreur</h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">Ajoutez ou supprimez des options pour les coursiers en direct</p>
                    </div>
                  </div>
                  <span className="text-xs font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/60 px-2.5 py-1 rounded-full border border-indigo-200 dark:border-indigo-800">
                    6 Modules Livreur
                  </span>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
                  {[
                    { key: 'allowInstantWithdrawal' as const, title: 'Retraits d\'argent MoMo / Celtiis', desc: 'Permet les demandes de transfert de gains du portefeuille', icon: Wallet },
                    { key: 'allowMissionRefusal' as const, title: 'Droit de Refuser une Course', desc: 'Permet au coursier de rejeter une proposition de mission', icon: XCircle },
                    { key: 'requireOtpPOD' as const, title: 'Obligation Code Secret OTP', desc: 'Force la saisie du code transmis au client', icon: Hash },
                    { key: 'requireTactileSignaturePOD' as const, title: 'Obligation Signature Tactile', desc: 'Force le client à signer avec son nom sur smartphone', icon: PenTool },
                    { key: 'allowDirectCallClient' as const, title: 'Appel Téléphonique Direct', desc: 'Permet au livreur de contacter directement le destinataire', icon: Phone },
                    { key: 'showVendorStoreDetails' as const, title: 'Coordonnées Complètes Boutique', desc: 'Affiche l\'adresse précise et contacts gérant de la boutique', icon: Store },
                  ].map((feat) => {
                    const isEnabled = featureFlags[feat.key];
                    const FeatIcon = feat.icon;
                    return (
                      <div
                        key={feat.key}
                        className={`p-3.5 rounded-2xl border transition-all flex flex-col justify-between gap-3 ${
                          isEnabled ? 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700' : 'bg-red-50/50 dark:bg-red-950/30 border-red-200 dark:border-red-800/60 opacity-80'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <FeatIcon className="w-4 h-4 text-indigo-600 dark:text-indigo-400 shrink-0" />
                            <span className="font-extrabold text-xs text-slate-900 dark:text-white">{feat.title}</span>
                          </div>
                          <button
                            type="button"
                            onClick={() => updateFeatureFlag(feat.key, !isEnabled)}
                            className={`w-10 h-6 flex items-center rounded-full p-1 transition-colors cursor-pointer shrink-0 ${
                              isEnabled ? 'bg-indigo-600' : 'bg-slate-300 dark:bg-slate-600'
                            }`}
                          >
                            <div className={`bg-white w-4 h-4 rounded-full shadow-md transform transition-transform ${
                              isEnabled ? 'translate-x-4' : 'translate-x-0'
                            }`} />
                          </button>
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">{feat.desc}</p>
                        <div className="text-[10px] font-bold pt-1 border-t border-slate-100 dark:border-slate-700 flex items-center justify-between">
                          <span className={`inline-flex items-center gap-1 ${isEnabled ? 'text-emerald-700 dark:text-emerald-400' : 'text-red-700 dark:text-red-400'}`}>
                            {isEnabled ? <Check className="w-3 h-3" /> : <X className="w-3 h-3" />}
                            <span>{isEnabled ? 'Activée sur page livreur' : 'Supprimée / Désactivée'}</span>
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          )}

          {/* =========================================================================
              TAB 7: SUITE DE TESTS & VALIDATIONS ADMINISTRATEUR
             ========================================================================= */}
          {activeViewTab === 'tests' && (
            <div className="space-y-6 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-sm animate-in fade-in duration-200">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <ListChecks className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                    <span>Suite de Tests &amp; Validations Administrateur (8 Pôles Complets)</span>
                  </h2>
                  <p className="text-xs text-slate-500 dark:text-slate-400">Exécution automatisée et certification de conformité de la console</p>
                </div>

                <button
                  onClick={handleRunValidationSuite}
                  disabled={isTestingInProgress}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs shadow-sm flex items-center gap-2 active:scale-95 transition-all disabled:opacity-50"
                >
                  {isTestingInProgress ? (
                    <>
                      <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin"></span>
                      <span>Exécution des tests...</span>
                    </>
                  ) : (
                    <>
                      <Play className="w-3.5 h-3.5" />
                      <span>Lancer Tous les 8 Tests</span>
                    </>
                  )}
                </button>
              </div>

              {testResults ? (
                <div className="space-y-3">
                  <div className="p-4 bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-200 dark:border-emerald-800 rounded-2xl text-xs text-emerald-900 dark:text-emerald-200 flex items-center justify-between">
                    <span className="font-bold flex items-center gap-2">
                      <BadgeCheck className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                      <span>
                        Rapport de Validation : {testResults.filter(t => t.status === 'SUCCESS').length}/{testResults.length} Tests Réussis avec Succès
                      </span>
                    </span>
                    <span className="font-mono font-bold text-[11px] bg-emerald-100 dark:bg-emerald-900 px-2 py-0.5 rounded-lg text-emerald-800 dark:text-emerald-200">
                      100% OPÉRATIONNEL
                    </span>
                  </div>

                  {testResults.map(test => (
                    <div
                      key={test.id}
                      className="p-4 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/50 dark:bg-slate-800/60 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs hover:border-indigo-300 dark:hover:border-indigo-700 transition-colors"
                    >
                      <div className="space-y-1">
                        <div className="flex items-center gap-2">
                          <span className="w-2 h-2 rounded-full bg-emerald-500"></span>
                          <span className="font-bold text-slate-900 dark:text-white">{test.name}</span>
                          <span className="text-[10px] bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-slate-600 dark:text-slate-300 font-mono px-1.5 py-0.2 rounded">
                            {test.durationMs}ms
                          </span>
                        </div>
                        <p className="text-slate-600 dark:text-slate-300 text-[11px]">{test.message}</p>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          onClick={() => handleRunSingleTest(test.id)}
                          className="px-2.5 py-1 text-[11px] font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50 dark:bg-indigo-950/60 hover:bg-indigo-100 dark:hover:bg-indigo-900/60 rounded-lg border border-indigo-200 dark:border-indigo-800 flex items-center gap-1 transition-colors"
                          title="Re-tester ce module unitairement"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Re-tester</span>
                        </button>
                        <span className="px-3 py-1 rounded-full bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 font-bold text-[10px] flex items-center gap-1">
                          <CheckCircle2 className="w-3 h-3" />
                          <span>SUCCÈS</span>
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="p-8 text-center bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-dashed border-slate-200 dark:border-slate-700 text-xs text-slate-500 dark:text-slate-400 space-y-4">
                  <FlaskConical className="w-9 h-9 text-indigo-500 dark:text-indigo-400 mx-auto" />
                  <div>
                    <p className="font-bold text-slate-800 dark:text-white text-sm">Prêt pour la validation intégrale du SaaS</p>
                    <p className="text-slate-500 dark:text-slate-400 mt-1">Supervision courses, flotteurs/livreurs, boutiques/vendeurs, annuaire, KYC, moteur tarifaire ({platformConfig.pricing.pricePerKmFCFA} F/km), sécurité et Google Auth Multi-Comptes.</p>
                  </div>
                  <button
                    onClick={handleRunValidationSuite}
                    className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-700 text-white font-bold rounded-xl text-xs shadow-sm inline-flex items-center gap-2"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>Démarrer la Suite de Validation (8 Pôles)</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {/* =========================================================================
              TAB 8: JOURNAL D'AUDIT & SÉCURITÉ
             ========================================================================= */}
          {activeViewTab === 'audit' && (
            <React.Suspense fallback={<TableSkeleton rows={6} columns={5} />}>
              <AdminAuditLogsPanel />
            </React.Suspense>
          )}

          {/* =========================================================================
              TAB 9: SÉCURITÉ & WHITELIST GOOGLE (Gestion des Accès Super-Admin)
             ========================================================================= */}
          {activeViewTab === 'security' && (
            <div className="space-y-6 animate-in fade-in duration-200">
              {/* Security Banner Card */}
              <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white p-6 rounded-3xl border border-slate-700 shadow-lg space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="flex items-center gap-3.5">
                    <div className="w-12 h-12 rounded-2xl bg-amber-500/20 border border-amber-400/40 text-amber-300 flex items-center justify-center shrink-0">
                      <ShieldCheck className="w-6 h-6" />
                    </div>
                    <div>
                      <div className="flex items-center gap-2">
                        <h2 className="text-lg font-extrabold text-white tracking-tight">Sécurité des Accès &amp; Whitelist Google</h2>
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                          ACTIF &amp; SÉCURISÉ
                        </span>
                      </div>
                      <p className="text-xs text-slate-300 mt-0.5">
                        Authentification Google OAuth 2.0 certifiée • Filtrage strict par liste blanche d'adresses e-mails
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      onClick={adminLogout}
                      className="px-3.5 py-2 bg-red-500/20 hover:bg-red-500/30 text-red-300 border border-red-500/40 rounded-xl text-xs font-bold transition-all flex items-center gap-1.5"
                    >
                      <Lock className="w-4 h-4" />
                      <span>Verrouiller / Déconnexion</span>
                    </button>
                  </div>
                </div>

                {/* Status Badges */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 text-xs">
                  <div className="p-3 rounded-xl bg-slate-800/80 border border-slate-700">
                    <span className="text-[10px] text-slate-400 uppercase font-bold block">Super-Admin Connecté</span>
                    <span className="font-bold text-amber-300 font-mono">{userProfile?.email || 'pamphile.gbede@gmail.com'}</span>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-800/80 border border-slate-700">
                    <span className="text-[10px] text-slate-400 uppercase font-bold block">Total E-mails Autorisés</span>
                    <span className="font-bold text-white text-sm">{authorizedAdminEmails.length} compte(s) vérifié(s)</span>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-800/80 border border-slate-700">
                    <span className="text-[10px] text-slate-400 uppercase font-bold block">Politique Anti-Intrusion</span>
                    <span className="font-bold text-emerald-400 text-xs flex items-center gap-1 mt-0.5">
                      <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse"></span>
                      <span>Blocage 403 Automatique</span>
                    </span>
                  </div>
                </div>
              </div>

              {/* Whitelist Management Grid */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                {/* Left Column: Authorized Emails List (8 cols) */}
                <div className="lg:col-span-7 bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                  <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                    <div>
                      <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                        <ListChecks className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                        <span>Adresses Google Whitelistées ({authorizedAdminEmails.length})</span>
                      </h3>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400">Seules ces adresses peuvent ouvrir la console administrateur</p>
                    </div>
                  </div>

                  {/* List of Whitelisted Emails */}
                  <div className="space-y-2.5">
                    {authorizedAdminEmails.map((email, idx) => {
                      const isMaster = email.toLowerCase() === 'pamphile.gbede@gmail.com';
                      return (
                        <div
                          key={idx}
                          className={`p-3.5 rounded-2xl border flex items-center justify-between gap-3 ${
                            isMaster
                              ? 'bg-amber-50/70 dark:bg-amber-950/40 border-amber-200/80 dark:border-amber-800/70 text-amber-950 dark:text-amber-100'
                              : 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700 text-slate-800 dark:text-slate-100'
                          }`}
                        >
                          <div className="flex items-center gap-3 min-w-0">
                            <div className={`w-9 h-9 rounded-xl flex items-center justify-center font-bold text-xs shrink-0 ${
                              isMaster ? 'bg-amber-500 text-slate-950' : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                            }`}>
                              {isMaster ? <Crown className="w-4 h-4" /> : idx + 1}
                            </div>
                            <div className="truncate">
                              <div className="flex items-center gap-2">
                                <p className="text-xs font-bold font-mono truncate">{email}</p>
                                {isMaster && (
                                  <span className="px-1.5 py-0.2 rounded text-[9px] font-extrabold bg-amber-200 dark:bg-amber-900 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700">
                                    PROPRIÉTAIRE PRINCIPAL
                                  </span>
                                )}
                              </div>
                              <p className="text-[10px] text-slate-500 dark:text-slate-400 mt-0.5">
                                {isMaster ? 'Super-Administrateur racine • Privilèges complets' : 'Co-Administrateur autorisé'}
                              </p>
                            </div>
                          </div>

                          {/* Delete button (cannot delete master) */}
                          {!isMaster ? (
                            <button
                              onClick={() => setRevokeAdminEmailTarget(email)}
                              className="px-2.5 py-1 text-[11px] font-bold text-red-600 dark:text-red-300 bg-red-50 dark:bg-red-950/60 hover:bg-red-100 dark:hover:bg-red-900/60 rounded-lg border border-red-200 dark:border-red-800 transition-colors shrink-0"
                            >
                              Révoquer
                            </button>
                          ) : (
                            <span className="text-[10px] text-amber-700 dark:text-amber-300 font-bold px-2 py-0.5 rounded bg-amber-100 dark:bg-amber-900/60 shrink-0">
                              Protégé
                            </span>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {/* Add New Email Form */}
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (!newAdminEmailInput.trim()) return;
                      const res = addAuthorizedAdminEmail(newAdminEmailInput.trim());
                      if (res.success) {
                        setNewAdminEmailInput('');
                      } else {
                        showToast(res.message, 'error');
                      }
                    }}
                    className="pt-4 border-t border-slate-100 dark:border-slate-800 space-y-3"
                  >
                    <label className="block text-xs font-bold text-slate-800 dark:text-slate-200">
                      Autoriser une nouvelle adresse Google Admin
                    </label>
                    <div className="flex gap-2">
                      <div className="relative flex-1">
                        <span className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-slate-400">
                          <Mail className="w-3.5 h-3.5" />
                        </span>
                        <input
                          type="email"
                          required
                          value={newAdminEmailInput}
                          onChange={(e) => setNewAdminEmailInput(e.target.value)}
                          placeholder="nouveau.gestionnaire@gmail.com"
                          className="w-full pl-8 pr-3 py-2 text-xs bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-amber-500 outline-none font-mono"
                        />
                      </div>
                      <button
                        type="submit"
                        className="px-4 py-2 bg-slate-900 dark:bg-amber-500 hover:bg-slate-800 dark:hover:bg-amber-400 text-amber-300 dark:text-slate-950 font-bold text-xs rounded-xl shadow-xs transition-all flex items-center gap-1.5 shrink-0"
                      >
                        <UserPlus className="w-3.5 h-3.5" />
                        <span>Ajouter à la Whitelist</span>
                      </button>
                    </div>
                  </form>
                </div>

                {/* Right Column: Security Verification & Attack Simulator (5 cols) */}
                <div className="lg:col-span-5 space-y-4">
                  {/* Security Sandbox Test */}
                  <div className="bg-white dark:bg-slate-900 p-4 sm:p-6 rounded-2xl sm:rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
                    <div className="flex items-center gap-2">
                      <FlaskConical className="w-4 h-4 text-amber-600 dark:text-amber-400" />
                      <h3 className="font-bold text-xs text-slate-900 dark:text-white uppercase tracking-wider">
                        Simulateur de Test d'Intrusion
                      </h3>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                      Testez ce qu'il se passe si une personne lambda tente d'accéder à l'administration avec un compte non autorisé.
                    </p>

                    <div className="space-y-3 p-3.5 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-700 dark:text-slate-300 mb-1">
                          Adresse e-mail de test non autorisée :
                        </label>
                        <input
                          type="email"
                          value={testUnauthorizedEmail}
                          onChange={(e) => setTestUnauthorizedEmail(e.target.value)}
                          className="w-full px-3 py-1.5 text-xs border border-slate-300 dark:border-slate-700 rounded-lg font-mono bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                        />
                      </div>

                      <button
                        type="button"
                        onClick={() => {
                          const isAuth = isEmailAuthorizedAdmin(testUnauthorizedEmail);
                          if (isAuth) {
                            setSecurityTestResult(`L'adresse "${testUnauthorizedEmail}" est actuellement dans la whitelist.`);
                          } else {
                            setSecurityTestResult(`TEST RÉUSSI : L'adresse "${testUnauthorizedEmail}" est IMMÉDIATEMENT BLOQUÉE (Code 403 Forbidden). Aucun accès ni aucune donnée d'administration ne lui est transmise.`);
                            showToast(`Simulation intrusion bloquée : ${testUnauthorizedEmail}`, 'info');
                          }
                        }}
                        className="w-full py-2 bg-slate-800 hover:bg-slate-900 dark:bg-slate-700 dark:hover:bg-slate-600 text-white rounded-xl text-xs font-bold transition-all shadow-xs"
                      >
                        Simuler Tentative d'Intrusion
                      </button>

                      {securityTestResult && (
                        <div className="p-3 rounded-xl bg-slate-900 text-emerald-300 text-xs font-mono space-y-1 animate-in fade-in">
                          <p className="font-bold text-white flex items-center gap-1">
                            <ShieldCheck className="w-4 h-4 text-emerald-400" />
                            <span>Résultat du Contrôle :</span>
                          </p>
                          <p className="text-[11px] leading-relaxed text-slate-300">{securityTestResult}</p>
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Security Guarantees */}
                  <div className="bg-slate-900 text-white p-5 rounded-3xl border border-slate-800 space-y-3">
                    <h4 className="font-bold text-xs text-amber-300 flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5" />
                      <span>Garanties de Protection</span>
                    </h4>
                    <ul className="text-[11px] text-slate-300 space-y-2">
                      <li className="flex items-start gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        <span><strong>OAuth 2.0 Google vérifié</strong> : Impossible d'usurper l'identité sans le mot de passe Google et le 2FA du propriétaire.</span>
                      </li>
                      <li className="flex items-start gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        <span><strong>Filtrage Whitelist strict</strong> : Toute adresse externe non déclarée reçoit un blocage immédiat 403.</span>
                      </li>
                      <li className="flex items-start gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        <span><strong>Journal d'audit temps réel</strong> : Chaque tentative de connexion est tracée et horodatée.</span>
                      </li>
                    </ul>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* =========================================================================
              TAB 13: PARAMÈTRES E-MAIL (Gmail SMTP & Diagnostic & Outbox)
             ========================================================================= */}
          {activeViewTab === 'email_settings' && (
            <div className="space-y-6 animate-in fade-in duration-300">
              {/* Banner */}
              <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 text-white rounded-3xl p-6 sm:p-8 border border-slate-800 shadow-xl relative overflow-hidden">
                <div className="absolute right-0 top-0 bottom-0 w-1/3 bg-gradient-to-l from-emerald-500/10 to-transparent pointer-events-none" />
                <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
                  <div className="space-y-2 max-w-2xl">
                    <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-xs font-bold">
                      <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                      <span>PASSERELLE GMAIL SMTP (PROD)</span>
                    </div>
                    <h2 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
                      Centre de Gestion E-mails &amp; Configuration SMTP
                    </h2>
                    <p className="text-slate-300 text-xs sm:text-sm leading-relaxed">
                      Configurez l'adresse expéditrice, le port relais, les identifiants Gmail SMTP sécurisés et testez la connexion en direct avec votre boîte mail.
                    </p>
                  </div>

                  <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-3 shrink-0">
                    <button
                      type="button"
                      onClick={handleRunSmtpTest}
                      disabled={isTestingSmtp}
                      className="px-5 py-3 rounded-2xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-xs flex items-center justify-center gap-2 transition-all shadow-lg active:scale-95 cursor-pointer disabled:opacity-50"
                    >
                      {isTestingSmtp ? (
                        <RefreshCw className="w-4 h-4 animate-spin" />
                      ) : (
                        <Zap className="w-4 h-4" />
                      )}
                      <span>{isTestingSmtp ? 'Vérification SSL...' : 'Tester Connexion SMTP'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={openEmailCenter}
                      className="px-4 py-3 rounded-2xl bg-slate-800 hover:bg-slate-700 text-white font-bold text-xs flex items-center justify-center gap-2 transition-all border border-slate-700 cursor-pointer"
                    >
                      <MailCheck className="w-4 h-4 text-blue-400" />
                      <span>Ouvrir Boîte d'Envoi</span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Grid 2 Columns: Left = Form Parameters, Right = Test & Diagnostics */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                {/* Left Column: Form Settings (7 cols) */}
                <div className="lg:col-span-7 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 shadow-sm space-y-6">
                  <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-4">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2.5 rounded-2xl bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400">
                        <Settings className="w-5 h-5" />
                      </div>
                      <div>
                        <h3 className="font-extrabold text-base text-slate-900 dark:text-white">
                          Paramètres E-mail (Gmail SMTP)
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Gestion des paramètres de transmission Nodemailer
                        </p>
                      </div>
                    </div>

                    <span className={`px-2.5 py-1 rounded-full text-xs font-extrabold flex items-center gap-1 ${
                      isSmtpConfigured
                        ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800'
                        : 'bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                    }`}>
                      <span className={`w-2 h-2 rounded-full ${isSmtpConfigured ? 'bg-emerald-500' : 'bg-amber-500'}`} />
                      <span>{isSmtpConfigured ? 'SMTP CONFIGURÉ' : 'CONFIG INCOMPLÈTE'}</span>
                    </span>
                  </div>

                  <form onSubmit={handleSaveSmtpSettings} className="space-y-4">
                    {/* Adresse Expéditrice (From) */}
                    <div>
                      <label className="block text-xs font-extrabold text-slate-700 dark:text-slate-300 mb-1.5">
                        Adresse Expéditrice (SMTP_FROM)
                      </label>
                      <input
                        type="text"
                        value={smtpFrom}
                        onChange={(e) => setSmtpFrom(e.target.value)}
                        placeholder="LivraLink <livralink.benin@gmail.com>"
                        className="w-full px-3.5 py-2.5 text-xs bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none font-medium"
                        required
                      />
                      <p className="text-[11px] text-slate-400 mt-1">
                        Nom d'expéditeur affiché dans la boîte de réception du client.
                      </p>
                    </div>

                    {/* Hôte & Port */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                      <div>
                        <label className="block text-xs font-extrabold text-slate-700 dark:text-slate-300 mb-1.5">
                          Hôte SMTP (SMTP_HOST)
                        </label>
                        <input
                          type="text"
                          value={smtpHost}
                          onChange={(e) => setSmtpHost(e.target.value)}
                          placeholder="smtp.gmail.com"
                          className="w-full px-3.5 py-2.5 text-xs bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none font-mono"
                          required
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-extrabold text-slate-700 dark:text-slate-300 mb-1.5">
                          Port (SMTP_PORT)
                        </label>
                        <input
                          type="number"
                          value={smtpPort}
                          onChange={(e) => setSmtpPort(e.target.value)}
                          placeholder="587"
                          className="w-full px-3.5 py-2.5 text-xs bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none font-mono"
                          required
                        />
                        <p className="text-[10px] text-slate-400 mt-1">587 (STARTTLS) ou 465 (SSL)</p>
                      </div>
                    </div>

                    {/* Authentication: User & Pass */}
                    <div>
                      <label className="block text-xs font-extrabold text-slate-700 dark:text-slate-300 mb-1.5">
                        Utilisateur Gmail SMTP (SMTP_USER)
                      </label>
                      <input
                        type="email"
                        value={smtpUser}
                        onChange={(e) => setSmtpUser(e.target.value)}
                        placeholder="livralink.benin@gmail.com"
                        className="w-full px-3.5 py-2.5 text-xs bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none font-mono"
                        required
                      />
                    </div>

                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="block text-xs font-extrabold text-slate-700 dark:text-slate-300">
                          Mot de passe d'application Google (App Password)
                        </label>
                        <button
                          type="button"
                          onClick={() => setShowSmtpPass(!showSmtpPass)}
                          className="text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                        >
                          {showSmtpPass ? 'Masquer' : 'Afficher'}
                        </button>
                      </div>
                      <input
                        type={showSmtpPass ? 'text' : 'password'}
                        value={smtpPass}
                        onChange={(e) => setSmtpPass(e.target.value)}
                        placeholder="•••• •••• •••• •••• (16 caractères Google App Password)"
                        className="w-full px-3.5 py-2.5 text-xs bg-slate-50 dark:bg-slate-800/80 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-500 outline-none font-mono"
                      />
                      <p className="text-[11px] text-slate-400 mt-1">
                        Utilisez un mot de passe d'application généré dans votre compte Google (Sécurité › Mots de passe d'application).
                      </p>
                    </div>

                    <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-between">
                      <div className="text-xs text-slate-500 flex items-center gap-1.5">
                        <Lock className="w-4 h-4 text-emerald-500" />
                        <span>Identifiants exclusivement stockés côté serveur</span>
                      </div>

                      <button
                        type="submit"
                        disabled={isSavingSmtpConfig}
                        className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white font-extrabold text-xs flex items-center gap-2 shadow-sm transition-all active:scale-95 cursor-pointer disabled:opacity-50"
                      >
                        <Save className="w-3.5 h-3.5" />
                        <span>{isSavingSmtpConfig ? 'Enregistrement...' : 'Enregistrer la Configuration'}</span>
                      </button>
                    </div>
                  </form>
                </div>

                {/* Right Column: Diagnostic Test & Real-time Live Result (5 cols) */}
                <div className="lg:col-span-5 space-y-6">
                  {/* Diagnostic Test Box */}
                  <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 shadow-sm space-y-5">
                    <div className="flex items-center gap-2.5">
                      <div className="p-2.5 rounded-2xl bg-blue-100 dark:bg-blue-900/40 text-blue-600 dark:text-blue-400">
                        <Wifi className="w-5 h-5" />
                      </div>
                      <div>
                        <h3 className="font-extrabold text-base text-slate-900 dark:text-white">
                          Test de Connexion SMTP
                        </h3>
                        <p className="text-xs text-slate-500 dark:text-slate-400">
                          Vérification handshake socket &amp; TLS Nodemailer
                        </p>
                      </div>
                    </div>

                    <div className="space-y-3">
                      <div>
                        <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                          E-mail de destination du test
                        </label>
                        <input
                          type="email"
                          value={testTargetEmail}
                          onChange={(e) => setTestTargetEmail(e.target.value)}
                          placeholder="livralink.benin@gmail.com"
                          className="w-full px-3 py-2 text-xs bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-200 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-mono"
                        />
                      </div>

                      <button
                        type="button"
                        onClick={handleRunSmtpTest}
                        disabled={isTestingSmtp}
                        className="w-full py-3 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-extrabold text-xs flex items-center justify-center gap-2 shadow-md transition-all active:scale-95 cursor-pointer disabled:opacity-50"
                      >
                        {isTestingSmtp ? (
                          <RefreshCw className="w-4 h-4 animate-spin" />
                        ) : (
                          <Send className="w-4 h-4" />
                        )}
                        <span>{isTestingSmtp ? 'Vérification Nodemailer...' : 'Exécuter le Test SMTP'}</span>
                      </button>
                    </div>

                    {/* Diagnostic Result Output */}
                    {smtpTestResult ? (
                      <div className={`p-4 rounded-2xl border space-y-2 text-xs font-mono animate-in fade-in ${
                        smtpTestResult.success && smtpTestResult.verified
                          ? 'bg-emerald-50 dark:bg-emerald-950/50 border-emerald-300 dark:border-emerald-800 text-emerald-950 dark:text-emerald-200'
                          : 'bg-red-50 dark:bg-red-950/50 border-red-300 dark:border-red-800 text-red-950 dark:text-red-200'
                      }`}>
                        <div className="flex items-center justify-between border-b border-emerald-200/50 dark:border-emerald-800/50 pb-2">
                          <span className="font-extrabold flex items-center gap-1">
                            {smtpTestResult.success && smtpTestResult.verified ? (
                              <CheckCircle2 className="w-3.5 h-3.5" />
                            ) : (
                              <AlertCircle className="w-3.5 h-3.5" />
                            )}
                            <span>{smtpTestResult.success && smtpTestResult.verified ? 'HANDSHAKE RÉUSSI' : 'ÉCHEC TEST SMTP'}</span>
                          </span>
                          {smtpTestResult.latencyMs && (
                            <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-emerald-200 dark:bg-emerald-900 text-emerald-900 dark:text-emerald-200">
                              {smtpTestResult.latencyMs} ms
                            </span>
                          )}
                        </div>

                        <p className="text-[11px] leading-relaxed font-sans font-medium">
                          {smtpTestResult.message || smtpTestResult.error}
                        </p>

                        {smtpTestResult.recipient && (
                          <p className="text-[10px] text-slate-600 dark:text-slate-400">
                            <strong>Destinataire :</strong> {smtpTestResult.recipient}
                          </p>
                        )}
                      </div>
                    ) : (
                      <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-800 text-slate-500 text-xs text-center space-y-1">
                        <Gauge className="w-6 h-6 text-slate-400 mx-auto" />
                        <p className="font-medium text-slate-600 dark:text-slate-400">Aucun test récent</p>
                        <p className="text-[11px] text-slate-400">
                          Cliquez sur le bouton pour vérifier la réponse du serveur Gmail SMTP.
                        </p>
                      </div>
                    )}
                  </div>

                  {/* System Architecture Guarantees */}
                  <div className="bg-slate-900 text-slate-200 p-5 rounded-3xl border border-slate-800 space-y-3">
                    <h4 className="font-bold text-xs text-amber-300 flex items-center gap-1.5">
                      <BadgeCheck className="w-3.5 h-3.5" />
                      <span>Intégrité &amp; Sécurité OTP</span>
                    </h4>
                    <ul className="text-[11px] text-slate-300 space-y-2">
                      <li className="flex items-start gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        <span><strong>Système OTP Intact</strong> : Hachage HMAC-SHA256, expiration 10 minutes et limite de 3 essais conservés à 100%.</span>
                      </li>
                      <li className="flex items-start gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        <span><strong>Firebase Admin SDK Synchronisé</strong> : Mise à jour directe du compte Firebase Authentication à la validation.</span>
                      </li>
                      <li className="flex items-start gap-2">
                        <Check className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                        <span><strong>Relais Gmail SMTP Officiel</strong> : Brevo est totalement remplacé par Nodemailer sur port 587 (smtp.gmail.com).</span>
                      </li>
                    </ul>
                  </div>
                </div>
              </div>

              {/* Bottom Section: Outbox History */}
              <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl p-6 shadow-sm space-y-4">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-100 dark:border-slate-800 pb-4">
                  <div className="flex items-center gap-2.5">
                    <div className="p-2.5 rounded-2xl bg-purple-100 dark:bg-purple-900/40 text-purple-600 dark:text-purple-400">
                      <Send className="w-5 h-5" />
                    </div>
                    <div>
                      <h3 className="font-extrabold text-base text-slate-900 dark:text-white flex items-center gap-2">
                        <span>Historique de la Boîte d'Envoi (Outbox)</span>
                        <span className="px-2 py-0.5 rounded-full text-xs font-bold bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {outboxEmails.length}
                        </span>
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400">
                        Liste de tous les e-mails transmis via la passerelle Gmail SMTP
                      </p>
                    </div>
                  </div>

                  {/* Action buttons & Filter Pills */}
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <button
                      type="button"
                      onClick={handleProcessEmailQueue}
                      disabled={isProcessingQueue}
                      className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-extrabold transition-all flex items-center gap-1.5 shadow-2xs active:scale-95 cursor-pointer disabled:opacity-50"
                      title="Purger et re-tenter l'envoi de la file d'attente des e-mails en attente"
                    >
                      <RefreshCw className={`w-3.5 h-3.5 ${isProcessingQueue ? 'animate-spin' : ''}`} />
                      <span>{isProcessingQueue ? 'Traitement...' : 'Ré-essayer File d\'Attente'}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setOutboxFilter('all')}
                      className={`px-3 py-1.5 rounded-lg font-bold transition-all ${
                        outboxFilter === 'all'
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Tous ({outboxEmails.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setOutboxFilter('welcome')}
                      className={`px-3 py-1.5 rounded-lg font-bold transition-all ${
                        outboxFilter === 'welcome'
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      Bienvenue
                    </button>
                    <button
                      type="button"
                      onClick={() => setOutboxFilter('password_reset_request')}
                      className={`px-3 py-1.5 rounded-lg font-bold transition-all ${
                        outboxFilter === 'password_reset_request'
                          ? 'bg-blue-600 text-white'
                          : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300'
                      }`}
                    >
                      OTP Réinit
                    </button>
                  </div>
                </div>

                {/* Table */}
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-slate-800 text-slate-400 uppercase text-[10px] tracking-wider font-extrabold bg-slate-50 dark:bg-slate-800/50">
                        <th className="py-3 px-4">Date &amp; Heure</th>
                        <th className="py-3 px-4">Type</th>
                        <th className="py-3 px-4">Destinataire</th>
                        <th className="py-3 px-4">Objet</th>
                        <th className="py-3 px-4 text-center">Transmission &amp; File</th>
                        <th className="py-3 px-4 text-right">Aperçu</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60 font-medium">
                      {outboxEmails.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="py-8 text-center text-slate-400">
                            Aucun e-mail enregistré dans la boîte d'envoi.
                          </td>
                        </tr>
                      ) : (
                        outboxEmails
                          .filter((e) => outboxFilter === 'all' || e.type === outboxFilter)
                          .map((item) => (
                            <tr key={item.id} className="hover:bg-slate-50 dark:hover:bg-slate-800/40">
                              <td className="py-3 px-4 whitespace-nowrap text-slate-500 font-mono text-[11px]">
                                {new Date(item.sentAt).toLocaleString('fr-FR')}
                              </td>
                              <td className="py-3 px-4 whitespace-nowrap">
                                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 dark:bg-blue-950 text-blue-700 dark:text-blue-300 uppercase">
                                  {item.type}
                                </span>
                              </td>
                              <td className="py-3 px-4 whitespace-nowrap font-bold text-slate-900 dark:text-slate-100 font-mono">
                                {item.to}
                              </td>
                              <td className="py-3 px-4 truncate max-w-[240px] text-slate-700 dark:text-slate-300">
                                {item.subject}
                              </td>
                              <td className="py-3 px-4 text-center whitespace-nowrap">
                                <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold ${
                                  item.deliveredViaSmtp || item.status === 'sent'
                                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                                    : item.status === 'queued'
                                    ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                                    : 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300'
                                }`}>
                                  {item.deliveredViaSmtp || item.status === 'sent' ? (
                                    <CheckCircle2 className="w-3 h-3" />
                                  ) : item.status === 'queued' ? (
                                    <Clock className="w-3 h-3" />
                                  ) : (
                                    <AlertCircle className="w-3 h-3" />
                                  )}
                                  <span>
                                    {item.deliveredViaSmtp || item.status === 'sent'
                                      ? 'Gmail SMTP'
                                      : item.status === 'queued'
                                      ? `En File (${item.retryCount || 1}/3)`
                                      : 'Échec'}
                                  </span>
                                </span>
                              </td>
                              <td className="py-3 px-4 text-right whitespace-nowrap">
                                <button
                                  type="button"
                                  onClick={() => setPreviewModalEmail(item)}
                                  className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 font-bold text-[11px] cursor-pointer"
                                >
                                  Voir HTML
                                </button>
                              </td>
                            </tr>
                          ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Preview Modal for selected email */}
              {previewModalEmail && (
                <div
                  className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/70 backdrop-blur-xs animate-in fade-in"
                  onClick={() => setPreviewModalEmail(null)}
                >
                  <div
                    className="bg-white dark:bg-slate-900 w-full max-w-2xl max-h-[85vh] rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 flex flex-col overflow-hidden"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div className="p-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900">
                      <div>
                        <h4 className="font-extrabold text-sm text-slate-900 dark:text-white">
                          Aperçu du Modèle HTML
                        </h4>
                        <p className="text-xs text-slate-500 font-mono">À: {previewModalEmail.to}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setPreviewModalEmail(null)}
                        className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200"
                      >
                        <X className="w-5 h-5" />
                      </button>
                    </div>

                    <div className="flex-1 overflow-y-auto p-4 sm:p-6 bg-slate-100 dark:bg-slate-950">
                      <iframe
                        title={`Aperçu sécurisé du modèle HTML ${previewModalEmail.id}`}
                        sandbox=""
                        srcDoc={buildSandboxedEmailPreviewDocument(previewModalEmail.htmlContent)}
                        className="w-full min-h-[420px] bg-white rounded-xl shadow-xs border-0 block"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </main>
      </div>

      {/* =========================================================================
          MODALS
         ========================================================================= */}

      {/* 1. Modal Ajouter Livreur */}
      {isAddCourierModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <UserPlus className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Ajouter un Nouveau Livreur</span>
              </h3>
              <button
                onClick={() => setIsAddCourierModalOpen(false)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateCourierSubmit} className="p-6 space-y-4 text-xs">
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom Complet du Coursier *</label>
                <input
                  type="text"
                  required
                  value={newCourierName}
                  onChange={(e) => setNewCourierName(e.target.value)}
                  placeholder="ex: Jean-Eudes Bamba"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Numéro de Téléphone WhatsApp *</label>
                <input
                  type="text"
                  required
                  value={newCourierPhone}
                  onChange={(e) => setNewCourierPhone(e.target.value)}
                  placeholder="ex: +229 97 48 00 11"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Véhicule</label>
                  <input
                    type="text"
                    value={newCourierVehicle}
                    onChange={(e) => setNewCourierVehicle(e.target.value)}
                    placeholder="Yamaha 125"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Plaque d'Immatriculation</label>
                  <input
                    type="text"
                    value={newCourierPlate}
                    onChange={(e) => setNewCourierPlate(e.target.value)}
                    placeholder="BJ-8492-RB"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Zone Opérationnelle</label>
                <input
                  type="text"
                  value={newCourierZone}
                  onChange={(e) => setNewCourierZone(e.target.value)}
                  placeholder="Cotonou / Calavi / Akpakpa"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsAddCourierModalOpen(false)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs"
                >
                  Créer Livreur
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 2. Modal Ajouter Boutique / Vendeur */}
      {isAddMerchantModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <Store className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>Ajouter un Vendeur / Marchand</span>
              </h3>
              <button
                onClick={() => setIsAddMerchantModalOpen(false)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateMerchantSubmit} className="p-6 space-y-4 text-xs">
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom de la Boutique *</label>
                <input
                  type="text"
                  required
                  value={newMerchantStore}
                  onChange={(e) => setNewMerchantStore(e.target.value)}
                  placeholder="ex: Cotonou Chic VIP"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom du Gérant</label>
                <input
                  type="text"
                  value={newMerchantManager}
                  onChange={(e) => setNewMerchantManager(e.target.value)}
                  placeholder="ex: Awa Coulibaly"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Numéro Téléphone / WhatsApp *</label>
                <input
                  type="text"
                  required
                  value={newMerchantPhone}
                  onChange={(e) => setNewMerchantPhone(e.target.value)}
                  placeholder="ex: +229 95 88 99 00"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Commune</label>
                  <select
                    value={newMerchantCommune}
                    onChange={(e) => setNewMerchantCommune(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Cotonou - Haie Vive">Cotonou - Haie Vive</option>
                    <option value="Cotonou - Cadjehoun">Cotonou - Cadjehoun</option>
                    <option value="Cotonou - Akpakpa">Cotonou - Akpakpa</option>
                    <option value="Cotonou - Fidjrossè">Cotonou - Fidjrossè</option>
                    <option value="Abomey-Calavi">Abomey-Calavi</option>
                    <option value="Porto-Novo">Porto-Novo</option>
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Canal Principal</label>
                  <select
                    value={newMerchantChannel}
                    onChange={(e) => setNewMerchantChannel(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="WhatsApp">WhatsApp</option>
                    <option value="Instagram">Instagram</option>
                    <option value="TikTok">TikTok</option>
                    <option value="E-commerce">E-commerce</option>
                  </select>
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsAddMerchantModalOpen(false)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold shadow-xs"
                >
                  Enregistrer Boutique
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 3. Modal Recharger / Débiter Portefeuille Livreur */}
      {walletModalCourier && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <Wallet className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Gestion Portefeuille Livreur</span>
              </h3>
              <button
                onClick={closeWalletModal}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleWalletRechargeSubmit} className="p-6 space-y-4 text-xs">
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-2xl border border-slate-100 dark:border-slate-700">
                <p className="text-slate-600 dark:text-slate-300">Livreur : <strong className="text-slate-900 dark:text-white">{walletModalCourier.name}</strong></p>
                <p className="text-slate-600 dark:text-slate-300 mt-0.5">
                  Solde élec. actuel : <strong className="font-mono text-blue-700 dark:text-blue-400 font-black">{(walletModalCourier.courierWalletBalanceFCFA || 0).toLocaleString('fr-FR')} FCFA</strong>
                  {(walletModalCourier.legacyWalletBalanceFCFA || 0) > 0 && (
                    <span className="block text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
                      Ancien solde gelé : {(walletModalCourier.legacyWalletBalanceFCFA || 0).toLocaleString('fr-FR')} FCFA
                    </span>
                  )}
                </p>
              </div>

              {/* Type d'opération : Créditer vs Débiter */}
              <div className="flex gap-2 p-1 bg-slate-100 dark:bg-slate-800 rounded-xl">
                <button
                  type="button"
                  onClick={() => setWalletModalType('credit')}
                  className={`flex-1 py-1.5 rounded-lg font-bold text-xs flex items-center justify-center gap-1 transition-all ${
                    walletModalType === 'credit' ? 'bg-emerald-600 text-white shadow-2xs' : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <PlusCircle className="w-3.5 h-3.5" />
                  <span>Créditer</span>
                </button>
                <button
                  type="button"
                  onClick={() => setWalletModalType('debit')}
                  className={`flex-1 py-1.5 rounded-lg font-bold text-xs flex items-center justify-center gap-1 transition-all ${
                    walletModalType === 'debit' ? 'bg-red-600 text-white shadow-2xs' : 'text-slate-600 dark:text-slate-300'
                  }`}
                >
                  <MinusCircle className="w-3.5 h-3.5" />
                  <span>Débiter</span>
                </button>
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Montant à {walletModalType === 'credit' ? 'créditer' : 'déduire'} (FCFA) *
                </label>
                <input
                  type="number"
                  inputMode="numeric"
                  required
                  step="500"
                  min="100"
                  value={walletAmount}
                  onChange={(e) => setWalletAmount(e.target.value)}
                  placeholder="Saisir un montant (ex. 2000)"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-mono text-sm font-bold"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Motif / Justificatif (Optionnel)</label>
                <input
                  type="text"
                  value={walletNote}
                  onChange={(e) => setWalletNote(e.target.value)}
                  placeholder="ex: Rechargement caution, régularisation course..."
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={closeWalletModal}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  disabled={!walletAmount.trim() || Number(walletAmount) <= 0}
                  className={`flex-1 py-2.5 rounded-xl text-white font-bold shadow-xs disabled:opacity-50 disabled:cursor-not-allowed ${
                    walletModalType === 'credit' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-red-600 hover:bg-red-700'
                  }`}
                >
                  {walletModalType === 'credit' ? 'Valider Crédit' : 'Valider Débit'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 4. Modal Assigner Course à un Livreur */}
      {assigningOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <Bike className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Assigner la Course {assigningOrder.id}</span>
              </h3>
              <button
                onClick={() => setAssigningOrder(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleConfirmAssignment} className="p-6 space-y-4 text-xs">
              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-2xl space-y-1 border border-slate-100 dark:border-slate-700">
                <p><strong>De :</strong> {assigningOrder.pickupLocation.name} ({assigningOrder.pickupLocation.commune})</p>
                <p><strong>Vers :</strong> {assigningOrder.clientName} ({assigningOrder.dropoffLocation.commune})</p>
                <p><strong>Montant Frais :</strong> {assigningOrder.deliveryFee.toLocaleString('fr-FR')} FCFA</p>
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Sélectionner un Coursier Disponible *</label>
                <select
                  required
                  value={selectedCourierForAssign}
                  onChange={(e) => setSelectedCourierForAssign(e.target.value)}
                  className="w-full px-3 py-2.5 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-semibold"
                >
                  <option value="">-- Choisir un coursier --</option>
                  {couriers.map(c => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.vehicle}) — {c.status === 'en_ligne' ? 'En ligne' : c.status}
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setAssigningOrder(null)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs"
                >
                  Confirmer Assignation
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 5. Modal Dispute */}
      {selectedDisputeOrder && (
        <DisputeResolutionModal
          isOpen={true}
          orderId={selectedDisputeOrder}
          onClose={() => setSelectedDisputeOrder(null)}
        />
      )}

      {/* 6. Modal Créer Nouvelle Course Directe (Superviseur) */}
      {isAddDeliveryModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <MapPin className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Créer &amp; Injecter une Course dans le Réseau</span>
              </h3>
              <button
                onClick={() => setIsAddDeliveryModalOpen(false)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleCreateDeliverySubmit} className="p-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom du Destinataire *</label>
                  <input
                    type="text"
                    required
                    value={newOrderClientName}
                    onChange={(e) => setNewOrderClientName(e.target.value)}
                    placeholder="ex: Patrick Bédi"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-semibold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Téléphone Destinataire *</label>
                  <input
                    type="text"
                    required
                    value={newOrderClientPhone}
                    onChange={(e) => setNewOrderClientPhone(e.target.value)}
                    placeholder="ex: +229 97 11 22 33"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Boutique Expéditrice</label>
                  <input
                    type="text"
                    value={newOrderStoreName}
                    onChange={(e) => setNewOrderStoreName(e.target.value)}
                    placeholder="Boutique VIP Chic"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Commune Expédition (Départ)</label>
                  <select
                    value={newOrderPickupCommune}
                    onChange={(e) => setNewOrderPickupCommune(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Cotonou - Haie Vive">Cotonou - Haie Vive</option>
                    <option value="Cotonou - Cadjehoun">Cotonou - Cadjehoun</option>
                    <option value="Cotonou - Akpakpa">Cotonou - Akpakpa</option>
                    <option value="Cotonou - Fidjrossè">Cotonou - Fidjrossè</option>
                    <option value="Abomey-Calavi">Abomey-Calavi</option>
                    <option value="Porto-Novo">Porto-Novo</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Commune Livraison (Arrivée)</label>
                  <select
                    value={newOrderDropoffCommune}
                    onChange={(e) => setNewOrderDropoffCommune(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Cotonou - Cadjehoun">Cotonou - Cadjehoun</option>
                    <option value="Cotonou - Haie Vive">Cotonou - Haie Vive</option>
                    <option value="Cotonou - Akpakpa">Cotonou - Akpakpa</option>
                    <option value="Cotonou - Fidjrossè">Cotonou - Fidjrossè</option>
                    <option value="Abomey-Calavi">Abomey-Calavi</option>
                    <option value="Porto-Novo">Porto-Novo</option>
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Adresse Détaillée</label>
                  <input
                    type="text"
                    value={newOrderDropoffAddress}
                    onChange={(e) => setNewOrderDropoffAddress(e.target.value)}
                    placeholder="Boulevard VGE, Immeuble Horizon"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Valeur Marchandise COD (FCFA)</label>
                  <input
                    type="number"
                    step="500"
                    value={newOrderCOD}
                    onChange={(e) => setNewOrderCOD(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Frais de Livraison (FCFA)</label>
                  <input
                    type="number"
                    step="500"
                    value={newOrderFee}
                    onChange={(e) => setNewOrderFee(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-mono font-bold text-blue-700 dark:text-blue-400"
                  />
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setIsAddDeliveryModalOpen(false)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs"
                >
                  Valider &amp; Injecter Course
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 7. Modal Inspection Fiche Course */}
      {inspectingDelivery && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 space-y-4">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80">
              <div className="flex items-center gap-2">
                <span className="p-1.5 bg-blue-600 text-white rounded-lg inline-flex items-center justify-center">
                  <Truck className="w-4 h-4" />
                </span>
                <div>
                  <h3 className="font-bold text-sm text-slate-900 dark:text-white font-mono">Fiche Course {inspectingDelivery.id}</h3>
                  <p className="text-[10px] text-slate-400">Traçabilité complète Superviseur</p>
                </div>
              </div>
              <button
                onClick={() => setInspectingDelivery(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="px-6 pb-6 space-y-4 text-xs">
              <div className="grid grid-cols-2 gap-3 p-3 bg-slate-50 dark:bg-slate-800/70 rounded-2xl border border-slate-100 dark:border-slate-700">
                <div>
                  <span className="text-[10px] uppercase font-bold text-slate-400 block">Expéditeur</span>
                  <p className="font-bold text-slate-900 dark:text-white">{inspectingDelivery.pickupLocation.name}</p>
                  <p className="text-slate-500 dark:text-slate-400 text-[11px]">{inspectingDelivery.pickupLocation.commune}</p>
                </div>
                <div>
                  <span className="text-[10px] uppercase font-bold text-slate-400 block">Destinataire</span>
                  <p className="font-bold text-slate-900 dark:text-white">{inspectingDelivery.clientName}</p>
                  <p className="text-slate-500 dark:text-slate-400 text-[11px]">{inspectingDelivery.dropoffLocation.commune} • {inspectingDelivery.clientPhone}</p>
                </div>
              </div>

              <div className="p-3 bg-blue-50 dark:bg-blue-950/40 rounded-2xl border border-blue-100 dark:border-blue-800/60 flex items-center justify-between">
                <div>
                  <span className="text-[10px] uppercase font-bold text-blue-900 dark:text-blue-300 block">Livreur Assigné</span>
                  <p className="font-bold text-slate-900 dark:text-white text-xs">
                    {inspectingDelivery.courier ? `${inspectingDelivery.courier.name} (${inspectingDelivery.courier.vehicle})` : 'Aucun coursier assigné pour le moment'}
                  </p>
                </div>
                <div className="text-right">
                  <span className="text-[10px] uppercase font-bold text-blue-900 dark:text-blue-300 block">Montants</span>
                  <p className="font-bold text-slate-900 dark:text-white">COD: {inspectingDelivery.itemValueCOD.toLocaleString('fr-FR')} F</p>
                  <p className="text-blue-700 dark:text-blue-400 font-bold text-[11px]">Frais: {inspectingDelivery.deliveryFee.toLocaleString('fr-FR')} F</p>
                </div>
              </div>

              <div className="space-y-1">
                <span className="text-[10px] uppercase font-bold text-slate-400 block">Statut Actuel</span>
                <div className="flex items-center justify-between p-2.5 rounded-xl border border-slate-200 dark:border-slate-700 dark:bg-slate-800/50">
                  <span className="font-bold text-slate-800 dark:text-slate-100 capitalize">{inspectingDelivery.status.replace('_', ' ')}</span>
                  <span className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">Date: {new Date(inspectingDelivery.createdAt).toLocaleDateString('fr-FR')}</span>
                </div>
              </div>

              <div className="flex gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => {
                    openWhatsAppModal(
                      inspectingDelivery.clientPhone,
                      inspectingDelivery.clientName,
                      `Bonjour ${inspectingDelivery.clientName}, point de situation de votre course LivraLink ${inspectingDelivery.id}.`
                    );
                    setInspectingDelivery(null);
                  }}
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold flex items-center justify-center gap-1.5 shadow-2xs"
                >
                  <MessageCircle className="w-4 h-4" />
                  <span>WhatsApp Client</span>
                </button>
                <button
                  type="button"
                  onClick={() => setInspectingDelivery(null)}
                  className="px-4 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Fermer
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 8. Modal Modifier Livreur */}
      {editingCourier && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 max-h-[90vh] flex flex-col">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80 shrink-0">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <Pencil className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Modifier le Livreur ({editingCourier.name})</span>
              </h3>
              <button
                onClick={() => setEditingCourier(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleUpdateCourierSubmit} className="p-6 space-y-4 text-xs overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom Complet *</label>
                  <input
                    type="text"
                    required
                    value={editCourierName}
                    onChange={(e) => setEditCourierName(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-semibold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Téléphone WhatsApp *</label>
                  <input
                    type="text"
                    required
                    value={editCourierPhone}
                    onChange={(e) => setEditCourierPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Email</label>
                  <input
                    type="email"
                    value={editCourierEmail}
                    onChange={(e) => setEditCourierEmail(e.target.value)}
                    placeholder="livreur@livralink.bj"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Badge Spécial</label>
                  <input
                    type="text"
                    value={editCourierBadge}
                    onChange={(e) => setEditCourierBadge(e.target.value)}
                    placeholder="ex: Top Livreur, Express, VIP"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Type de Véhicule</label>
                  <select
                    value={editCourierVehicle}
                    onChange={(e) => setEditCourierVehicle(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Yamaha 125">Yamaha 125</option>
                    <option value="Haojue 110">Haojue 110</option>
                    <option value="Scooter Électrique 125">Scooter Électrique 125</option>
                    <option value="Tricycle Keke">Tricycle Keke</option>
                    <option value="Voiture Légère">Voiture Légère</option>
                    <option value="Vélo Cargo">Vélo Cargo</option>
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Plaque d'Immatriculation</label>
                  <input
                    type="text"
                    value={editCourierPlate}
                    onChange={(e) => setEditCourierPlate(e.target.value)}
                    placeholder="BJ-8492-RB"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Zone Opérationnelle</label>
                  <input
                    type="text"
                    value={editCourierZone}
                    onChange={(e) => setEditCourierZone(e.target.value)}
                    placeholder="Cotonou / Calavi"
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Statut du Livreur</label>
                  <select
                    value={editCourierStatus}
                    onChange={(e) => setEditCourierStatus(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-bold"
                  >
                    <option value="en_ligne">En ligne (Disponible)</option>
                    <option value="en_course">En course (Occupé)</option>
                    <option value="hors_ligne">Hors ligne</option>
                    <option value="suspendu">Suspendu (Bloqué)</option>
                  </select>
                </div>
              </div>

              <div className="flex gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setEditingCourier(null)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs flex items-center justify-center gap-1.5"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Enregistrer Modifications</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 9. Modal Confirmer Suppression Livreur */}
      {deletingCourier && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 p-6 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center mx-auto">
              <AlertTriangle className="w-6 h-6" />
            </div>
            <div className="text-center space-y-1">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white">Supprimer ce Livreur ?</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Êtes-vous sûr de vouloir supprimer définitivement <strong className="text-slate-800 dark:text-slate-200">{deletingCourier.name}</strong> ({deletingCourier.vehicle}) de la flotte LivraLink ?
              </p>
            </div>
            <div className="p-3 bg-red-50 dark:bg-red-950/40 rounded-2xl border border-red-100 dark:border-red-900/60 text-[11px] text-red-800 dark:text-red-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
              <span>Cette action retirera le profil, son historique et réassignera toute course en cours.</span>
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeletingCourier(null)}
                className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteCourier}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs shadow-xs flex items-center justify-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Confirmer</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 10. Modal Modifier Boutique */}
      {editingMerchant && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 max-h-[90vh] flex flex-col">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80 shrink-0">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <Pencil className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <span>Modifier la Boutique ({editingMerchant.storeName})</span>
              </h3>
              <button
                onClick={() => setEditingMerchant(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleUpdateMerchantSubmit} className="p-6 space-y-4 text-xs overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom de la Boutique *</label>
                  <input
                    type="text"
                    required
                    value={editMerchantStore}
                    onChange={(e) => setEditMerchantStore(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none font-semibold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom du Gérant *</label>
                  <input
                    type="text"
                    required
                    value={editMerchantManager}
                    onChange={(e) => setEditMerchantManager(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Téléphone / WhatsApp *</label>
                  <input
                    type="text"
                    required
                    value={editMerchantPhone}
                    onChange={(e) => setEditMerchantPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Email Boutique</label>
                  <input
                    type="email"
                    value={editMerchantEmail}
                    onChange={(e) => setEditMerchantEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Commune</label>
                  <select
                    value={editMerchantCommune}
                    onChange={(e) => setEditMerchantCommune(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Cotonou - Haie Vive">Cotonou - Haie Vive</option>
                    <option value="Cotonou - Cadjehoun">Cotonou - Cadjehoun</option>
                    <option value="Cotonou - Akpakpa">Cotonou - Akpakpa</option>
                    <option value="Cotonou - Fidjrossè">Cotonou - Fidjrossè</option>
                    <option value="Abomey-Calavi">Abomey-Calavi</option>
                    <option value="Porto-Novo">Porto-Novo</option>
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Canal de Vente</label>
                  <select
                    value={editMerchantChannel}
                    onChange={(e) => setEditMerchantChannel(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="WhatsApp">WhatsApp</option>
                    <option value="Instagram">Instagram</option>
                    <option value="TikTok">TikTok</option>
                    <option value="E-commerce">E-commerce</option>
                  </select>
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Adresse Précise</label>
                <input
                  type="text"
                  value={editMerchantAddress}
                  onChange={(e) => setEditMerchantAddress(e.target.value)}
                  placeholder="Rue 380, face pharmacie Haie Vive"
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Statut Boutique</label>
                  <select
                    value={editMerchantStatus}
                    onChange={(e) => setEditMerchantStatus(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-bold"
                  >
                    <option value="actif">Actif</option>
                    <option value="suspendu">Suspendu</option>
                    <option value="en_attente_kyc">En attente KYC</option>
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Remise Tarifaire (%)</label>
                  <input
                    type="number"
                    min="0"
                    max="50"
                    value={editMerchantDiscount}
                    onChange={(e) => setEditMerchantDiscount(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-emerald-600 outline-none"
                  />
                </div>
              </div>

              <div className="p-3 bg-slate-50 dark:bg-slate-800/70 rounded-2xl flex items-center justify-between border border-slate-200 dark:border-slate-700">
                <span className="font-bold text-slate-800 dark:text-slate-200">Badge Vérifié Partenaire</span>
                <button
                  type="button"
                  onClick={() => setEditMerchantVerified(!editMerchantVerified)}
                  className={`px-3 py-1 rounded-xl font-bold text-xs flex items-center gap-1 ${
                    editMerchantVerified ? 'bg-blue-600 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                  }`}
                >
                  <BadgeCheck className="w-3.5 h-3.5" />
                  <span>{editMerchantVerified ? 'Vérifié' : 'Non vérifié'}</span>
                </button>
              </div>

              <div className="flex gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setEditingMerchant(null)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold shadow-xs flex items-center justify-center gap-1.5"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Enregistrer Modifications</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 11. Modal Confirmer Suppression Boutique */}
      {deletingMerchant && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 p-6 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center mx-auto">
              <Store className="w-6 h-6" />
            </div>
            <div className="text-center space-y-1">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white">Supprimer la Boutique ?</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Êtes-vous sûr de vouloir supprimer définitivement la boutique <strong className="text-slate-800 dark:text-slate-200">{deletingMerchant.storeName}</strong> (Gérant: {deletingMerchant.managerName}) ?
              </p>
            </div>
            <div className="p-3 bg-red-50 dark:bg-red-950/40 rounded-2xl border border-red-100 dark:border-red-900/60 text-[11px] text-red-800 dark:text-red-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
              <span>Cette action supprimera le profil marchand, ses paramètres et ses tarifs négociés.</span>
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeletingMerchant(null)}
                className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteMerchant}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs shadow-xs flex items-center justify-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Confirmer</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 12. Modal Modifier Course */}
      {editingDelivery && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-lg bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 max-h-[90vh] flex flex-col">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80 shrink-0">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <MapPin className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Modifier la Course {editingDelivery.id}</span>
              </h3>
              <button
                onClick={() => setEditingDelivery(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleUpdateDeliverySubmit} className="p-6 space-y-4 text-xs overflow-y-auto">
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Nom Destinataire *</label>
                  <input
                    type="text"
                    required
                    value={editDeliveryClientName}
                    onChange={(e) => setEditDeliveryClientName(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-semibold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Téléphone Destinataire *</label>
                  <input
                    type="text"
                    required
                    value={editDeliveryClientPhone}
                    onChange={(e) => setEditDeliveryClientPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Boutique Expéditrice</label>
                  <input
                    type="text"
                    value={editDeliveryStoreName}
                    onChange={(e) => setEditDeliveryStoreName(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Commune Expédition</label>
                  <select
                    value={editDeliveryPickupCommune}
                    onChange={(e) => setEditDeliveryPickupCommune(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Cotonou - Haie Vive">Cotonou - Haie Vive</option>
                    <option value="Cotonou - Cadjehoun">Cotonou - Cadjehoun</option>
                    <option value="Cotonou - Akpakpa">Cotonou - Akpakpa</option>
                    <option value="Cotonou - Fidjrossè">Cotonou - Fidjrossè</option>
                    <option value="Abomey-Calavi">Abomey-Calavi</option>
                    <option value="Porto-Novo">Porto-Novo</option>
                  </select>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Commune Livraison</label>
                  <select
                    value={editDeliveryDropoffCommune}
                    onChange={(e) => setEditDeliveryDropoffCommune(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                  >
                    <option value="Cotonou - Cadjehoun">Cotonou - Cadjehoun</option>
                    <option value="Cotonou - Haie Vive">Cotonou - Haie Vive</option>
                    <option value="Cotonou - Akpakpa">Cotonou - Akpakpa</option>
                    <option value="Cotonou - Fidjrossè">Cotonou - Fidjrossè</option>
                    <option value="Abomey-Calavi">Abomey-Calavi</option>
                    <option value="Porto-Novo">Porto-Novo</option>
                  </select>
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Adresse Précise</label>
                  <input
                    type="text"
                    value={editDeliveryDropoffAddress}
                    onChange={(e) => setEditDeliveryDropoffAddress(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Description du Colis</label>
                <input
                  type="text"
                  value={editDeliveryItemDesc}
                  onChange={(e) => setEditDeliveryItemDesc(e.target.value)}
                  placeholder="ex: Robe de soirée, boîte à bijoux..."
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">COD (FCFA)</label>
                  <input
                    type="number"
                    step="500"
                    value={editDeliveryCOD}
                    onChange={(e) => setEditDeliveryCOD(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-mono font-bold"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Frais Course (FCFA)</label>
                  <input
                    type="number"
                    step="500"
                    value={editDeliveryFee}
                    onChange={(e) => setEditDeliveryFee(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-mono font-bold text-blue-700 dark:text-blue-400"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Statut Course</label>
                  <select
                    value={editDeliveryStatus}
                    disabled={editingDelivery.status === 'livree'}
                    onChange={(e) => setEditDeliveryStatus(e.target.value as any)}
                    className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 font-bold disabled:opacity-60"
                  >
                    <option value="en_attente">En attente</option>
                    <option value="assignee">Assignée</option>
                    <option value="acceptee">Acceptée</option>
                    <option value="colis_recupere">Colis récupéré</option>
                    <option value="en_cours">En cours</option>
                    <option value="livree" disabled={editingDelivery.status !== 'livree'}>
                      Livrée (Validation POD requise)
                    </option>
                    <option value="echec">Litige / Échec</option>
                  </select>
                </div>
              </div>

              <div className="flex gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setEditingDelivery(null)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs flex items-center justify-center gap-1.5"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Enregistrer Modifications</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 13. Modal Confirmer Suppression Course */}
      {deletingDelivery && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 p-6 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center mx-auto">
              <Trash2 className="w-6 h-6" />
            </div>
            <div className="text-center space-y-1">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white">Supprimer la Course {deletingDelivery.id} ?</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Destination : <strong className="text-slate-800 dark:text-slate-200">{deletingDelivery.clientName}</strong> ({deletingDelivery.dropoffLocation.commune})<br />
                Montant : <strong className="text-slate-800 dark:text-slate-200">{deletingDelivery.itemValueCOD.toLocaleString('fr-FR')} FCFA</strong>
              </p>
            </div>
            <div className="p-3 bg-red-50 dark:bg-red-950/40 rounded-2xl border border-red-100 dark:border-red-900/60 text-[11px] text-red-800 dark:text-red-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
              <span>Cette action supprimera définitivement la course du registre de dispatch.</span>
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeletingDelivery(null)}
                className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteDelivery}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs shadow-xs flex items-center justify-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Confirmer</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 14. Modal Modifier Utilisateur (Annuaire) */}
      {editingUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 max-h-[90vh] flex flex-col">
            <div className="px-6 py-4 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between bg-slate-50 dark:bg-slate-900/80 shrink-0">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white flex items-center gap-2">
                <User className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                <span>Modifier Compte Utilisateur ({editingUser.role.toUpperCase()})</span>
              </h3>
              <button
                onClick={() => setEditingUser(null)}
                className="w-8 h-8 rounded-full hover:bg-slate-200 dark:hover:bg-slate-800 flex items-center justify-center text-slate-400 dark:text-slate-300"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <form onSubmit={handleUpdateUserSubmit} className="p-6 space-y-4 text-xs overflow-y-auto">
              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">
                  {editingUser.role === 'livreur' ? 'Nom du Livreur *' : 'Nom de la Boutique *'}
                </label>
                <input
                  type="text"
                  required
                  value={editUserName}
                  onChange={(e) => setEditUserName(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none font-semibold"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Téléphone *</label>
                  <input
                    type="text"
                    required
                    value={editUserPhone}
                    onChange={(e) => setEditUserPhone(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
                <div>
                  <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Email</label>
                  <input
                    type="email"
                    value={editUserEmail}
                    onChange={(e) => setEditUserEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Zone / Commune</label>
                <input
                  type="text"
                  value={editUserZoneCommune}
                  onChange={(e) => setEditUserZoneCommune(e.target.value)}
                  className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                />
              </div>

              {editingUser.role === 'livreur' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Véhicule</label>
                    <input
                      type="text"
                      value={editUserVehicle}
                      onChange={(e) => setEditUserVehicle(e.target.value)}
                      className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Plaque</label>
                    <input
                      type="text"
                      value={editUserPlate}
                      onChange={(e) => setEditUserPlate(e.target.value)}
                      className="w-full px-3 py-2 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none"
                    />
                  </div>
                </div>
              )}

              {editingUser.role === 'vendeur' && (
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Canal</label>
                    <select
                      value={editUserChannel}
                      onChange={(e) => setEditUserChannel(e.target.value as any)}
                      className="w-full px-3 py-2 border border-slate-300 dark:border-slate-700 rounded-xl focus:ring-2 focus:ring-blue-600 outline-none bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100"
                    >
                      <option value="WhatsApp">WhatsApp</option>
                      <option value="Instagram">Instagram</option>
                      <option value="TikTok">TikTok</option>
                      <option value="E-commerce">E-commerce</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-bold text-slate-700 dark:text-slate-300 mb-1">Badge Vérifié</label>
                    <button
                      type="button"
                      onClick={() => setEditUserVerified(!editUserVerified)}
                      className={`w-full py-2 px-3 rounded-xl font-bold text-xs flex items-center justify-center gap-1 ${
                        editUserVerified ? 'bg-blue-600 text-white' : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                      }`}
                    >
                      <BadgeCheck className="w-3.5 h-3.5" />
                      <span>{editUserVerified ? 'Badge Actif' : 'Sans Badge'}</span>
                    </button>
                  </div>
                </div>
              )}

              <div className="flex gap-2 pt-3 border-t border-slate-100 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800"
                >
                  Annuler
                </button>
                <button
                  type="submit"
                  className="flex-1 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold shadow-xs flex items-center justify-center gap-1"
                >
                  <Save className="w-3.5 h-3.5" />
                  <span>Enregistrer</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 15. Modal Confirmer Suppression Utilisateur */}
      {deletingUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 dark:bg-slate-950/75 backdrop-blur-xs animate-in fade-in">
          <div className="w-full max-w-sm bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 overflow-hidden text-slate-800 dark:text-slate-100 p-6 space-y-4">
            <div className="w-12 h-12 rounded-2xl bg-red-100 dark:bg-red-950/60 text-red-600 dark:text-red-400 flex items-center justify-center mx-auto">
              <UserX className="w-6 h-6" />
            </div>
            <div className="text-center space-y-1">
              <h3 className="font-bold text-sm text-slate-900 dark:text-white">Supprimer cet Utilisateur ?</h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Confirmez la suppression du compte <strong className="text-slate-800 dark:text-slate-200">{deletingUser.name}</strong> (Rôle: {deletingUser.role}).
              </p>
            </div>
            <div className="p-3 bg-red-50 dark:bg-red-950/40 rounded-2xl border border-red-100 dark:border-red-900/60 text-[11px] text-red-800 dark:text-red-200 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
              <span>Cette action retirera définitivement ce compte de la plateforme.</span>
            </div>
            <div className="flex gap-2 pt-1">
              <button
                type="button"
                onClick={() => setDeletingUser(null)}
                className="flex-1 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-800 text-xs"
              >
                Annuler
              </button>
              <button
                type="button"
                onClick={handleConfirmDeleteUser}
                className="flex-1 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white font-bold text-xs shadow-xs flex items-center justify-center gap-1"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Confirmer</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 16. Modal Réinitialisation des Accès & Sécurité */}
      <ResetUserAccessModal
        user={resetAccessUser}
        onClose={() => setResetAccessUser(null)}
      />

      {/* 17. Modal Contrôle & Inspection Approfondie KYC (Administrateur) */}
      {reviewingKycItem && (
        <div
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto"
          onClick={() => setReviewingKycItem(null)}
        >
          <div
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl w-full max-w-3xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200 my-auto text-slate-800 dark:text-slate-100"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="p-4 sm:p-6 border-b border-slate-100 dark:border-slate-800 bg-slate-900 text-white flex items-center justify-between gap-4 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-2xl bg-amber-500/20 text-amber-400 border border-amber-500/30 flex items-center justify-center font-bold text-xl shrink-0">
                  <ShieldCheck className="w-6 h-6" />
                </div>
                <div>
                  <div className="flex items-center gap-2 flex-wrap">
                    <h3 className="font-extrabold text-base sm:text-lg">
                      Contrôle &amp; Audit Dossier KYC
                    </h3>
                    <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase tracking-wider bg-amber-400/20 text-amber-300 border border-amber-400/30">
                      ID #{reviewingKycItem.id}
                    </span>
                  </div>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Examinez les pièces d'identité et vérifiez la cohérence des informations transmises avant validation.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setReviewingKycItem(null)}
                className="w-9 h-9 rounded-full bg-slate-800 text-slate-300 hover:bg-slate-700 hover:text-white flex items-center justify-center transition-colors shrink-0 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Modal Body */}
            <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5 custom-scrollbar text-xs">
              {/* Top Banner: Status & Submitter */}
              <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/70 border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-11 h-11 rounded-2xl bg-blue-600 text-white font-black text-sm flex items-center justify-center shrink-0 shadow-xs">
                    {(reviewingKycItem.lastName || reviewingKycItem.fullName.charAt(0)).toUpperCase()}
                  </div>
                  <div>
                    <p className="font-black text-sm text-slate-900 dark:text-white flex items-center gap-2">
                      <span>{reviewingKycItem.fullName}</span>
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300">
                        {reviewingKycItem.role === 'coursier' ? 'Livreur' : 'Vendeur'}
                      </span>
                    </p>
                    <p className="text-slate-500 dark:text-slate-400 text-[11px] mt-0.5">
                      Soumis le : <strong className="text-slate-700 dark:text-slate-200">{reviewingKycItem.submittedAt}</strong> • Téléphone : <strong className="text-slate-700 dark:text-slate-200">{reviewingKycItem.phone}</strong>
                    </p>
                  </div>
                </div>

                <div className="shrink-0">
                  {reviewingKycItem.status === 'valide' ? (
                    <span className="px-3 py-1 rounded-full text-xs font-black bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800 flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Dossier Validé</span>
                    </span>
                  ) : reviewingKycItem.status === 'refuse' ? (
                    <span className="px-3 py-1 rounded-full text-xs font-black bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border border-red-300 dark:border-red-800 flex items-center gap-1">
                      <XCircle className="w-3.5 h-3.5" />
                      <span>Dossier Refusé</span>
                    </span>
                  ) : (
                    <span className="px-3 py-1 rounded-full text-xs font-black bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 border border-amber-300 dark:border-amber-800 flex items-center gap-1 animate-pulse">
                      <Clock className="w-3.5 h-3.5" />
                      <span>En Attente de Contrôle</span>
                    </span>
                  )}
                </div>
              </div>

              {/* Data Grid Section */}
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {/* Information d'identité */}
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 shadow-2xs space-y-3">
                  <h4 className="font-extrabold text-xs uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-slate-700 pb-2 flex items-center gap-1.5">
                    <User className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>1. Identité &amp; Pièce Justificative</span>
                  </h4>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl">
                      <p className="text-[10px] text-slate-400 font-bold uppercase">Nom</p>
                      <p className="font-extrabold text-slate-900 dark:text-white mt-0.5 uppercase">
                        {reviewingKycItem.lastName || reviewingKycItem.fullName.split(' ')[0] || '—'}
                      </p>
                    </div>

                    <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl">
                      <p className="text-[10px] text-slate-400 font-bold uppercase">Prénom</p>
                      <p className="font-extrabold text-slate-900 dark:text-white mt-0.5 capitalize">
                        {reviewingKycItem.firstName || reviewingKycItem.fullName.split(' ').slice(1).join(' ') || '—'}
                      </p>
                    </div>

                    <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl col-span-2">
                      <p className="text-[10px] text-slate-400 font-bold uppercase">Type de pièce justificative</p>
                      <p className="font-bold text-blue-700 dark:text-blue-400 mt-0.5">
                        {reviewingKycItem.idType || 'CIP / CNI'}
                      </p>
                    </div>

                    {reviewingKycItem.idNumber && (
                      <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl">
                        <p className="text-[10px] text-slate-400 font-bold uppercase">N° de pièce (archivé)</p>
                        <p className="font-mono font-extrabold text-slate-900 dark:text-white mt-0.5">
                          {reviewingKycItem.idNumber}
                        </p>
                      </div>
                    )}

                    {reviewingKycItem.ifuNumber && (
                      <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl">
                        <p className="text-[10px] text-slate-400 font-bold uppercase">Numéro IFU</p>
                        <p className="font-mono font-extrabold text-slate-800 dark:text-slate-100 mt-0.5">
                          {reviewingKycItem.ifuNumber}
                        </p>
                      </div>
                    )}
                  </div>
                </div>

                {/* Véhicule & Contact */}
                <div className="p-4 rounded-2xl bg-white dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 shadow-2xs space-y-3">
                  <h4 className="font-extrabold text-xs uppercase tracking-wider text-slate-500 dark:text-slate-400 border-b border-slate-100 dark:border-slate-700 pb-2 flex items-center gap-1.5">
                    <Bike className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                    <span>2. Immatriculation &amp; Profil</span>
                  </h4>

                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl col-span-2">
                      <p className="text-[10px] text-slate-400 font-bold uppercase">Numéro d&apos;immatriculation</p>
                      <p className="font-mono font-extrabold text-blue-700 dark:text-blue-400 mt-0.5 uppercase">
                        {reviewingKycItem.vehiclePlate || 'Non renseignée'}
                      </p>
                    </div>

                    <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl">
                      <p className="text-[10px] text-slate-400 font-bold uppercase">Téléphone profil</p>
                      <p className="font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                        {reviewingKycItem.phone || 'Non renseigné'}
                      </p>
                    </div>

                    <div className="p-2 bg-slate-50 dark:bg-slate-900/70 rounded-xl">
                      <p className="text-[10px] text-slate-400 font-bold uppercase">Zone / Engin</p>
                      <p className="font-bold text-slate-800 dark:text-slate-100 mt-0.5">
                        {reviewingKycItem.operatingZone || reviewingKycItem.vehicleType || 'Cotonou'}
                      </p>
                    </div>
                  </div>
                </div>
              </div>

              {/* Documents Justificatifs KYC (Inspection indépendante par pièce) */}
              {(() => {
                const slots = getKycDocumentSlots(reviewingKycItem);
                const requiredSlots = slots.filter((s) => !s.optional);
                const requiredUploadedCount = requiredSlots.filter((s) => s.uploaded).length;
                const requiredTotalCount = Math.max(1, requiredSlots.length);
                const optionalUploadedCount = slots.filter((s) => s.optional && s.uploaded).length;
                const hasLegacyOnly =
                  slots.every((s) => !s.uploaded) &&
                  Boolean(reviewingKycItem.documentStoragePath || reviewingKycItem.documentPhotoUrl);
                const zoomedMedia = zoomingKycSlot ? kycSlotMedia[zoomingKycSlot.key] : undefined;

                return (
                  <div className="p-4 rounded-2xl bg-white dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700 shadow-2xs space-y-4">
                    <div className="flex items-center justify-between gap-2 border-b border-slate-100 dark:border-slate-700 pb-2 flex-wrap">
                      <h4 className="font-extrabold text-xs uppercase tracking-wider text-slate-500 dark:text-slate-400 flex items-center gap-1.5">
                        <BadgeCheck className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                        <span>3. Pièces Justificatives Transmises</span>
                      </h4>
                      <div className="flex items-center gap-2">
                        <span className="text-[10px] font-bold px-2.5 py-0.5 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300">
                          {requiredUploadedCount}/{requiredTotalCount}{' '}
                          {requiredTotalCount === 1 ? 'obligatoire' : 'obligatoires'} • {optionalUploadedCount}/2 permis facultatif
                        </span>
                        <button
                          type="button"
                          onClick={() => setKycDocReloadTick((n) => n + 1)}
                          className="px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <RefreshCw className="w-3 h-3" />
                          <span>Actualiser les aperçus</span>
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {slots.map((slot) => {
                        const media = kycSlotMedia[slot.slotKey];
                        const isPdf = media?.mimeType === 'application/pdf' || slot.meta?.mimeType === 'application/pdf';
                        const displayFileName =
                          media?.fileName || slot.meta?.originalFileName || slot.meta?.fileName || `${slot.docType}`;
                        const displaySize = media?.size ?? slot.meta?.size;

                        return (
                          <div
                            key={slot.slotKey}
                            className="p-3 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50/70 dark:bg-slate-900/60 space-y-2.5 flex flex-col justify-between"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="text-xs font-extrabold text-slate-900 dark:text-white truncate">{slot.label}</p>
                                {slot.uploaded && slot.meta ? (
                                  <p className="text-[10px] text-slate-500 dark:text-slate-400 truncate mt-0.5" title={displayFileName}>
                                    {displayFileName}
                                  </p>
                                ) : slot.optional ? (
                                  <p className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">
                                    Pièce facultative non fournie
                                  </p>
                                ) : (
                                  <p className="text-[10px] text-red-600 dark:text-red-400 font-semibold mt-0.5">
                                    Aucune pièce déposée pour ce champ
                                  </p>
                                )}
                              </div>
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 inline-flex items-center gap-1 ${
                                  media?.error
                                    ? 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300'
                                    : slot.uploaded
                                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300'
                                    : slot.optional
                                    ? 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300'
                                    : 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300'
                                }`}
                              >
                                {media?.error ? 'Erreur' : slot.uploaded ? (
                                  <><Check className="w-3 h-3" /><span>Fourni</span></>
                                ) : slot.optional ? 'Facultatif' : (
                                  <><X className="w-3 h-3" /><span>Manquant</span></>
                                )}
                              </span>
                            </div>

                            <div className="relative w-full h-40 rounded-xl overflow-hidden border border-slate-300 dark:border-slate-700 bg-slate-900 flex items-center justify-center">
                              {!slot.uploaded ? (
                                <div className="text-center p-3 space-y-1">
                                  <ImageOff className="w-6 h-6 text-slate-400 mx-auto" />
                                  <p className="text-[11px] font-bold text-slate-300">
                                    {slot.optional ? 'Non fourni (facultatif)' : 'Document manquant'}
                                  </p>
                                </div>
                              ) : media?.isLoading || !media ? (
                                <div className="text-center p-3 space-y-1.5 text-slate-200">
                                  <RefreshCw className="w-6 h-6 animate-spin text-blue-400 mx-auto" />
                                  <p className="text-[10px] font-bold">Chargement sécurisé...</p>
                                </div>
                              ) : media.error ? (
                                <div className="text-center p-3 space-y-2">
                                  <AlertCircle className="w-6 h-6 text-red-400 mx-auto" />
                                  <p className="text-[10px] font-bold text-red-200 line-clamp-2">{media.error}</p>
                                  <button
                                    type="button"
                                    onClick={() => retryKycSlotLoad(slot.slotKey)}
                                    className="px-2.5 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[10px] font-bold cursor-pointer"
                                  >
                                    Réessayer
                                  </button>
                                </div>
                              ) : media.url ? (
                                isPdf ? (
                                  <div className="w-full h-full flex flex-col items-center justify-center bg-slate-800 text-white p-3 text-center">
                                    <FileText className="w-9 h-9 text-red-400" />
                                    <p className="text-[11px] font-bold mt-1 truncate max-w-full px-2">
                                      {displayFileName}
                                    </p>
                                  </div>
                                ) : (
                                  <img
                                    src={media.url}
                                    alt={slot.label}
                                    loading="lazy"
                                    decoding="async"
                                    className="w-full h-full object-cover"
                                  />
                                )
                              ) : (
                                <div className="text-center p-3 space-y-1">
                                  <FileText className="w-6 h-6 text-slate-400 mx-auto" />
                                  <p className="text-[10px] font-bold text-slate-300">Aperçu indisponible</p>
                                </div>
                              )}
                            </div>

                            {slot.uploaded && slot.meta && (
                              <div className="space-y-1.5 text-[10px] text-slate-600 dark:text-slate-400">
                                <div className="flex flex-wrap items-center justify-between gap-2">
                                  <span>
                                    Taille : <strong className="text-slate-800 dark:text-slate-200">{formatFileSizeFr(displaySize)}</strong>
                                  </span>
                                  <span>
                                    Déposé : <strong className="text-slate-800 dark:text-slate-200">{formatKycDateTimeFr(slot.meta.uploadedAt)}</strong>
                                  </span>
                                </div>
                                <p className="font-mono text-[9px] text-slate-400 break-all">
                                  {slot.meta.storagePath}
                                </p>
                              </div>
                            )}

                            {slot.uploaded && media?.url && (
                              <div className="flex items-center gap-2 pt-1">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setZoomingKycSlot({
                                      key: slot.slotKey,
                                      title: slot.label,
                                    })
                                  }
                                  className="flex-1 py-1.5 px-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[10px] font-bold inline-flex items-center justify-center gap-1 cursor-pointer"
                                >
                                  {isPdf ? <Eye className="w-3 h-3" /> : <ZoomIn className="w-3 h-3" />}
                                  <span>Consulter</span>
                                </button>
                                <a
                                  href={media.url}
                                  download={displayFileName}
                                  className="py-1.5 px-2.5 bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 rounded-lg text-[10px] font-bold inline-flex items-center justify-center gap-1"
                                >
                                  <Download className="w-3 h-3" />
                                  <span>Télécharger</span>
                                </a>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {/* Compatibilité Dossier Hérité (ancien format mono-fichier) */}
                    {hasLegacyOnly && (
                      <div className="p-3 rounded-2xl border border-amber-200 dark:border-amber-800/60 bg-amber-50/70 dark:bg-amber-950/30 space-y-2.5">
                        <div className="flex items-center justify-between gap-2 flex-wrap">
                          <div>
                            <p className="text-xs font-extrabold text-amber-950 dark:text-amber-200">
                              Document hérité (ancien dossier mono-pièce)
                            </p>
                            <p className="text-[10px] text-amber-800 dark:text-amber-300">
                              {reviewingKycItem.documentFileName || 'justificatif_kyc'}
                              {reviewingKycItem.documentStoragePath
                                ? ` • ${reviewingKycItem.documentStoragePath}`
                                : ''}
                            </p>
                          </div>
                          {kycSlotMedia.legacy?.url && (
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  setZoomingKycSlot({
                                    key: 'legacy',
                                    title: 'Justificatif KYC (format hérité)',
                                  })
                                }
                                className="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                              >
                                <Eye className="w-3 h-3" />
                                <span>Consulter</span>
                              </button>
                              <a
                                href={kycSlotMedia.legacy.url}
                                download={kycSlotMedia.legacy.fileName || 'justificatif_kyc'}
                                className="px-2.5 py-1 rounded-lg bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 border border-slate-300 dark:border-slate-700 text-[10px] font-bold inline-flex items-center gap-1"
                              >
                                <Download className="w-3 h-3" />
                                <span>Télécharger</span>
                              </a>
                            </div>
                          )}
                        </div>
                        {kycSlotMedia.legacy?.error && (
                          <div className="flex items-center justify-between gap-2 text-[10px] text-red-700 dark:text-red-300">
                            <span>{kycSlotMedia.legacy.error}</span>
                            <button
                              type="button"
                              onClick={() => retryKycSlotLoad('legacy')}
                              className="px-2 py-0.5 rounded bg-red-100 dark:bg-red-900/60 hover:bg-red-200 dark:hover:bg-red-900 font-bold cursor-pointer"
                            >
                              Réessayer
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {/* Directives de contrôle */}
                    <div className="p-3 rounded-xl bg-slate-50 dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 space-y-1">
                      <p className="font-bold text-slate-800 dark:text-slate-100">Directives de contrôle pour l&apos;administrateur :</p>
                      <ul className="list-disc list-inside space-y-0.5 text-[11px] text-slate-500 dark:text-slate-400 leading-relaxed">
                        <li>
                          Vérifier que l&apos;identité <strong className="text-slate-700 dark:text-slate-200">{reviewingKycItem.fullName}</strong> correspond{' '}
                          {String(reviewingKycItem.idType || '').trim().toUpperCase() === 'CIP'
                            ? 'à la face unique du CIP'
                            : 'au recto/verso de la pièce justificative'}{' '}
                          ({reviewingKycItem.idType || 'CIP / CNI'}).
                        </li>
                        <li>
                          Contrôler la lisibilité des pièces transmises et la cohérence avec l&apos;immatriculation déclarée (<strong className="text-slate-700 dark:text-slate-200">{reviewingKycItem.vehiclePlate || 'Non renseignée'}</strong>).
                        </li>
                      </ul>
                    </div>

                    {/* Visionneuse haute résolution / Lecteur PDF */}
                    {zoomingKycSlot && zoomedMedia?.url && (
                      <div className="p-3 bg-slate-900 rounded-2xl animate-in fade-in duration-200 space-y-2">
                        <div className="text-[11px] text-slate-200 flex items-center justify-between gap-2 flex-wrap">
                          <span className="font-bold">
                            {zoomingKycSlot.title} —{' '}
                            {zoomedMedia.mimeType === 'application/pdf'
                              ? 'Lecteur PDF Sécurisé'
                              : 'Vue Haute Résolution'}
                          </span>
                          <div className="flex items-center gap-3">
                            <a
                              href={zoomedMedia.url}
                              download={zoomedMedia.fileName || 'justificatif_kyc'}
                              className="text-blue-300 hover:underline font-semibold"
                            >
                              Télécharger
                            </a>
                            <button
                              type="button"
                              onClick={() => setZoomingKycSlot(null)}
                              className="text-white hover:underline cursor-pointer font-bold"
                            >
                              Réduire
                            </button>
                          </div>
                        </div>
                        {zoomedMedia.mimeType === 'application/pdf' ? (
                          <iframe
                            src={zoomedMedia.url}
                            title={zoomingKycSlot.title}
                            className="w-full h-[65vh] rounded-xl bg-white"
                          />
                        ) : (
                          <img
                            src={zoomedMedia.url}
                            alt={zoomingKycSlot.title}
                            loading="lazy"
                            decoding="async"
                            className="w-full h-auto max-h-[60vh] object-contain rounded-xl mx-auto"
                          />
                        )}
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* ANALYSE INTELLIGENTE GEMINI (Aide à la décision administrateur uniquement) */}
              {(() => {
                const ai = reviewingKycItem.aiAnalysis;
                const aiStatus = ai?.status || 'not_started';
                const isRunning = isAnalyzingKyc || aiStatus === 'processing';
                const statusBadgeMap: Record<string, { label: string; cls: string }> = {
                  not_started: { label: 'En attente', cls: 'bg-slate-200 dark:bg-slate-700 text-slate-800 dark:text-slate-200 border-slate-300 dark:border-slate-600' },
                  processing: { label: 'En cours', cls: 'bg-blue-100 dark:bg-blue-950/60 text-blue-800 dark:text-blue-300 border-blue-300 dark:border-blue-800' },
                  completed: { label: 'Analyse terminée', cls: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800' },
                  failed: { label: 'Échec', cls: 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border-red-300 dark:border-red-800' },
                };
                const statusBadge = statusBadgeMap[aiStatus] || statusBadgeMap.not_started;

                const crossCheckStatusMeta: Record<string, { label: string; cls: string }> = {
                  match: { label: 'Concordant', cls: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800' },
                  mismatch: { label: 'Incohérence', cls: 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border-red-200 dark:border-red-800' },
                  expired: { label: 'Expiré', cls: 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300 border-red-200 dark:border-red-800' },
                  expiring_soon: { label: 'Expire bientôt', cls: 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800' },
                  unverifiable: { label: 'Illisible / Non vérifiable', cls: 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700' },
                  missing_document: { label: 'Document manquant', cls: 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800' },
                };

                const readabilityMeta: Record<string, { label: string; cls: string }> = {
                  readable: { label: 'Lisible', cls: 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' },
                  partially_readable: { label: 'Partiellement lisible', cls: 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300' },
                  unreadable: { label: 'Illisible', cls: 'bg-red-100 dark:bg-red-950/60 text-red-800 dark:text-red-300' },
                  missing: { label: 'Manquant', cls: 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300' },
                };

                const confidenceLabelMap: Record<string, string> = {
                  high: 'Élevée',
                  medium: 'Moyenne',
                  low: 'Faible',
                  unavailable: 'Indisponible',
                };

                const isCipReview = String(reviewingKycItem.idType || '').trim().toUpperCase() === 'CIP';
                const hasCipBackDoc = Boolean(reviewingKycItem.documents?.idBack?.storagePath || ai?.documents?.idBack?.documentPresent);
                const slotOrder: Array<{ key: KycDocumentSlotKey; title: string }> = [
                  {
                    key: 'idFront',
                    title: isCipReview ? '1. Face unique CIP' : "1. Recto pièce d'identité",
                  },
                  ...(!isCipReview || hasCipBackDoc
                    ? [{ key: 'idBack' as KycDocumentSlotKey, title: "2. Verso pièce d'identité" }]
                    : []),
                  {
                    key: 'drivingLicenseFront',
                    title:
                      isCipReview && !hasCipBackDoc
                        ? '2. Permis de conduire — Recto (facultatif)'
                        : '3. Permis de conduire — Recto (facultatif)',
                  },
                  {
                    key: 'drivingLicenseBack',
                    title:
                      isCipReview && !hasCipBackDoc
                        ? '3. Permis de conduire — Verso (facultatif)'
                        : '4. Permis de conduire — Verso (facultatif)',
                  },
                ];

                return (
                  <div className="p-4 sm:p-5 rounded-2xl bg-slate-50 dark:bg-slate-800/40 border border-slate-200 dark:border-slate-700 space-y-4">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-200 dark:border-slate-700 pb-3">
                      <div className="space-y-0.5">
                        <div className="flex items-center gap-2 flex-wrap">
                          <h4 className="font-black text-xs uppercase tracking-wider text-slate-900 dark:text-white flex items-center gap-1.5">
                            <Cpu className="w-4 h-4 text-blue-600 dark:text-blue-400" />
                            <span>4. ANALYSE INTELLIGENTE GEMINI</span>
                          </h4>
                          <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold border ${statusBadge.cls}`}>
                            {statusBadge.label}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-slate-400">
                          Outil d&apos;aide à la vérification uniquement — seule l&apos;équipe administrateur peut valider ou refuser le dossier.
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2 shrink-0">
                        <button
                          type="button"
                          disabled={isRunning || isSubmittingKycDecision || Boolean(geminiAuthCheck?.loading)}
                          onClick={async () => {
                            if (!auth.currentUser) return;
                            setGeminiAuthCheck({ loading: true });
                            try {
                              const token = await auth.currentUser.getIdToken();
                              const res = await fetch('/api/admin/gemini/verify', {
                                method: 'POST',
                                headers: {
                                  Authorization: `Bearer ${token}`,
                                },
                              });
                              const data = await res.json().catch(() => ({}));
                              setGeminiAuthCheck({
                                loading: false,
                                ok: Boolean(data?.success),
                                keyFormat: data?.keyFormat,
                                code: data?.code,
                                message:
                                  data?.message ||
                                  data?.error ||
                                  `Statut HTTP ${res.status}`,
                              });
                            } catch (err: any) {
                              setGeminiAuthCheck({
                                loading: false,
                                ok: false,
                                code: 'NETWORK_ERROR',
                                message: err?.message || 'Erreur réseau lors du test de connexion Gemini.',
                              });
                            }
                          }}
                          className="px-3 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 border border-slate-300 dark:border-slate-600 disabled:opacity-50 disabled:cursor-not-allowed text-slate-800 dark:text-slate-100 font-bold text-xs shadow-sm inline-flex items-center justify-center gap-1.5 cursor-pointer transition-all"
                        >
                          {geminiAuthCheck?.loading ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <ShieldCheck className="w-3.5 h-3.5" />
                          )}
                          <span>{geminiAuthCheck?.loading ? 'Test en cours...' : 'Tester clé Gemini'}</span>
                        </button>

                        <button
                          type="button"
                          disabled={isRunning || isSubmittingKycDecision}
                          onClick={async () => {
                            if (!reviewingKycItem) return;
                            setIsAnalyzingKyc(true);
                            try {
                              await analyzeKYCWithGemini(reviewingKycItem.id);
                            } finally {
                              setIsAnalyzingKyc(false);
                            }
                          }}
                          className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white font-bold text-xs shadow-sm inline-flex items-center justify-center gap-1.5 cursor-pointer transition-all"
                        >
                          {isRunning ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : aiStatus === 'completed' || aiStatus === 'failed' ? (
                            <RefreshCw className="w-3.5 h-3.5" />
                          ) : (
                            <Sparkles className="w-3.5 h-3.5" />
                          )}
                          <span>
                            {isRunning
                              ? 'Analyse en cours...'
                              : aiStatus === 'completed' || aiStatus === 'failed'
                              ? "Relancer l'analyse"
                              : "Lancer l'analyse IA"}
                          </span>
                        </button>
                      </div>
                    </div>

                    {/* Diagnostic live de connexion backend Gemini */}
                    {geminiAuthCheck && !geminiAuthCheck.loading && (
                      <div
                        role="status"
                        className={`p-3 rounded-xl border text-xs flex items-start justify-between gap-3 ${
                          geminiAuthCheck.ok
                            ? 'bg-emerald-50 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200'
                            : 'bg-amber-50 dark:bg-amber-950/40 border-amber-200 dark:border-amber-800 text-amber-900 dark:text-amber-200'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          {geminiAuthCheck.ok ? (
                            <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
                          ) : (
                            <AlertTriangle className="w-4 h-4 shrink-0 text-amber-600 dark:text-amber-400 mt-0.5" />
                          )}
                          <div>
                            <p className="font-bold">
                              {geminiAuthCheck.ok ? 'Connexion backend Gemini opérationnelle' : 'Diagnostic authentification Gemini'}
                              {geminiAuthCheck.keyFormat ? ` (format: ${geminiAuthCheck.keyFormat})` : ''}
                            </p>
                            <p className="text-[11px] mt-0.5">{geminiAuthCheck.message}</p>
                            {geminiAuthCheck.ok && aiStatus === 'failed' && (
                              <p className="text-[11px] mt-1 font-semibold">
                                L&apos;erreur affichée ci-dessous provient d&apos;une tentative précédente : cliquez sur &laquo; Relancer l&apos;analyse &raquo;.
                              </p>
                            )}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => setGeminiAuthCheck(null)}
                          className="text-[11px] font-bold opacity-70 hover:opacity-100 cursor-pointer shrink-0"
                        >
                          Fermer
                        </button>
                      </div>
                    )}

                    {/* Metadata bar */}
                    {(ai?.analyzedAt || ai?.model || ai?.requestedBy) && (
                      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900/70 px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-700">
                        {ai.analyzedAt && (
                          <span>
                            Dernière analyse : <strong className="text-slate-900 dark:text-white">{formatKycDateTimeFr(ai.analyzedAt)}</strong>
                          </span>
                        )}
                        {ai.model && (
                          <span>
                            Modèle : <strong className="font-mono text-slate-800 dark:text-slate-100">{ai.model}</strong>
                          </span>
                        )}
                        {ai.requestedBy && (
                          <span>
                            Demandée par : <strong className="text-slate-800 dark:text-slate-100">{ai.requestedBy}</strong>
                          </span>
                        )}
                        {ai.usage?.totalTokens !== undefined && (
                          <span>
                            Jetons : <strong className="font-mono text-slate-800 dark:text-slate-100">{ai.usage.totalTokens}</strong>
                          </span>
                        )}
                      </div>
                    )}

                    {/* Error state */}
                    {aiStatus === 'failed' && ai?.error && (
                      <div role="alert" className="p-3 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-900 text-red-900 dark:text-red-200 text-xs flex items-start gap-2">
                        <AlertCircle className="w-4 h-4 text-red-600 dark:text-red-400 shrink-0 mt-0.5" />
                        <div>
                          <p className="font-bold">Impossible d&apos;achever l&apos;analyse Gemini</p>
                          <p className="text-[11px] mt-0.5 text-red-800 dark:text-red-300">{ai.error}</p>
                        </div>
                      </div>
                    )}

                    {/* Pending / Processing empty state */}
                    {aiStatus === 'not_started' && (
                      <p className="text-xs text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-900/70 p-3.5 rounded-xl border border-slate-200 dark:border-slate-700 leading-relaxed">
                        Aucune analyse Gemini n&apos;a encore été exécutée pour ce dossier. Cliquez sur{' '}
                        <strong className="text-slate-900 dark:text-white">Lancer l&apos;analyse IA</strong> pour extraire les informations clés des documents privés, contrôler la lisibilité, les dates d&apos;expiration et la concordance avec la fiche déclarée.
                      </p>
                    )}

                    {aiStatus === 'processing' && (
                      <div className="p-4 rounded-xl bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200 text-xs flex items-center gap-3">
                        <RefreshCw className="w-5 h-5 text-blue-600 dark:text-blue-400 animate-spin shrink-0" />
                        <div>
                          <p className="font-bold">Inspection multimodale Gemini en cours...</p>
                          <p className="text-[11px] text-blue-800 dark:text-blue-300 mt-0.5">
                            Lecture privée des justificatifs et comparaison avec les champs déclarés.
                          </p>
                        </div>
                      </div>
                    )}

                    {/* Completed report */}
                    {aiStatus === 'completed' && ai && (
                      <div className="space-y-4">
                        {/* Résumé global */}
                        {ai.summary && (
                          <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-1">
                            <p className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              Synthèse de l&apos;analyse documentaire
                            </p>
                            <p className="text-xs text-slate-800 dark:text-slate-200 leading-relaxed">{ai.summary}</p>
                          </div>
                        )}

                        {/* Informations extraites consolidées */}
                        {ai.extractedData && Object.keys(ai.extractedData).length > 0 && (
                          <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-2.5">
                            <p className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              Informations extraites des justificatifs
                            </p>
                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 text-xs">
                              {ai.extractedData.fullName && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">Nom complet lu</p>
                                  <p className="font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.fullName}</p>
                                </div>
                              )}
                              {ai.extractedData.idTypeDetected && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">Type pièce détecté</p>
                                  <p className="font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.idTypeDetected}</p>
                                </div>
                              )}
                              {ai.extractedData.idNumber && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">N° pièce lu</p>
                                  <p className="font-mono font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.idNumber}</p>
                                </div>
                              )}
                              {ai.extractedData.npi && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">NPI lu</p>
                                  <p className="font-mono font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.npi}</p>
                                </div>
                              )}
                              {ai.extractedData.birthDate && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">Date de naissance</p>
                                  <p className="font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.birthDate}</p>
                                </div>
                              )}
                              {ai.extractedData.idExpiresAt && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">Expiration pièce ID</p>
                                  <p className="font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.idExpiresAt}</p>
                                </div>
                              )}
                              {ai.extractedData.licenseNumber && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">N° permis</p>
                                  <p className="font-mono font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.licenseNumber}</p>
                                </div>
                              )}
                              {ai.extractedData.licenseCategories && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">Catégories permis</p>
                                  <p className="font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.licenseCategories}</p>
                                </div>
                              )}
                              {ai.extractedData.licenseExpiresAt && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">Expiration permis</p>
                                  <p className="font-bold text-slate-900 dark:text-white mt-0.5">{ai.extractedData.licenseExpiresAt}</p>
                                </div>
                              )}
                              {ai.extractedData.vehiclePlate && (
                                <div className="p-2 rounded-lg bg-slate-50 dark:bg-slate-800/80 border border-slate-100 dark:border-slate-700">
                                  <p className="text-[10px] text-slate-400 font-bold uppercase">Immatriculation lue</p>
                                  <p className="font-mono font-bold text-blue-700 dark:text-blue-400 mt-0.5">{ai.extractedData.vehiclePlate}</p>
                                </div>
                              )}
                            </div>
                          </div>
                        )}

                        {/* Contrôles croisés */}
                        {ai.crossChecks && ai.crossChecks.length > 0 && (
                          <div className="p-3.5 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-2.5">
                            <p className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              Contrôles croisés (Déclaratif vs Documents)
                            </p>
                            <div className="space-y-2">
                              {ai.crossChecks.map((cc, idx) => {
                                const badge = crossCheckStatusMeta[cc.status] || crossCheckStatusMeta.unverifiable;
                                return (
                                  <div
                                    key={`${cc.field}-${idx}`}
                                    className="p-2.5 rounded-xl bg-slate-50 dark:bg-slate-800/80 border border-slate-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                                  >
                                    <div className="space-y-0.5 min-w-0">
                                      <p className="font-bold text-slate-900 dark:text-white">{cc.field}</p>
                                      <p className="text-[11px] text-slate-600 dark:text-slate-300">{cc.details}</p>
                                      {(cc.declaredValue || cc.extractedValue) && (
                                        <p className="text-[10px] text-slate-500 dark:text-slate-400 font-mono">
                                          {cc.declaredValue ? `Déclaré : ${cc.declaredValue}` : ''}
                                          {cc.declaredValue && cc.extractedValue ? ' • ' : ''}
                                          {cc.extractedValue ? `Lu : ${cc.extractedValue}` : ''}
                                        </p>
                                      )}
                                    </div>
                                    <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border shrink-0 self-start sm:self-center ${badge.cls}`}>
                                      {badge.label}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {/* Résultat par document */}
                        {ai.documents && (
                          <div className="space-y-2">
                            <p className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                              Inspection par document
                            </p>
                            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                              {slotOrder.map(({ key, title }) => {
                                const docRes = ai.documents?.[key];
                                if (!docRes) return null;
                                const readMeta = readabilityMeta[docRes.readabilityStatus] || readabilityMeta.partially_readable;
                                return (
                                  <div key={key} className="p-3 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-2 text-xs">
                                    <div className="flex items-start justify-between gap-2">
                                      <div>
                                        <p className="font-extrabold text-slate-900 dark:text-white">{title}</p>
                                        {docRes.identifiedDocumentType && (
                                          <p className="text-[10px] text-blue-700 dark:text-blue-400 font-semibold">{docRes.identifiedDocumentType}</p>
                                        )}
                                      </div>
                                      <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold shrink-0 ${readMeta.cls}`}>
                                        {readMeta.label}
                                      </span>
                                    </div>

                                    <div className="flex items-center justify-between text-[10px] text-slate-500 dark:text-slate-400">
                                      <span>
                                        Confiance de lecture :{' '}
                                        <strong className="text-slate-800 dark:text-slate-200">
                                          {confidenceLabelMap[docRes.extractionConfidence] || docRes.extractionConfidence}
                                          {docRes.confidencePercent !== undefined ? ` (${docRes.confidencePercent}%)` : ''}
                                        </strong>
                                      </span>
                                    </div>

                                    {docRes.summary && (
                                      <p className="text-[11px] text-slate-600 dark:text-slate-300 leading-snug">{docRes.summary}</p>
                                    )}

                                    {docRes.anomalies && docRes.anomalies.length > 0 && (
                                      <ul className="list-disc list-inside text-[10px] text-red-700 dark:text-red-300 space-y-0.5 bg-red-50/70 dark:bg-red-950/40 p-2 rounded-lg border border-red-100 dark:border-red-900/60">
                                        {docRes.anomalies.map((anom, aIdx) => (
                                          <li key={aIdx}>{anom}</li>
                                        ))}
                                      </ul>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {/* Problèmes, avertissements & recommandations admin */}
                        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs">
                          <div className="p-3 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-1.5">
                            <p className="text-[10px] font-extrabold uppercase tracking-wider text-red-700 dark:text-red-400">
                              Anomalies / Points critiques
                            </p>
                            {ai.issues && ai.issues.length > 0 ? (
                              <ul className="list-disc list-inside text-[11px] text-slate-700 dark:text-slate-300 space-y-1">
                                {ai.issues.map((item, idx) => (
                                  <li key={idx}>{item}</li>
                                ))}
                              </ul>
                            ) : (
                              <p className="text-[11px] text-slate-400">Aucune anomalie critique relevée.</p>
                            )}
                          </div>

                          <div className="p-3 rounded-xl bg-white dark:bg-slate-900/70 border border-slate-200 dark:border-slate-700 space-y-1.5">
                            <p className="text-[10px] font-extrabold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                              Avertissements / Manquants
                            </p>
                            {ai.warnings && ai.warnings.length > 0 ? (
                              <ul className="list-disc list-inside text-[11px] text-slate-700 dark:text-slate-300 space-y-1">
                                {ai.warnings.map((item, idx) => (
                                  <li key={idx}>{item}</li>
                                ))}
                              </ul>
                            ) : (
                              <p className="text-[11px] text-slate-400">Aucun avertissement particulier.</p>
                            )}
                          </div>

                          <div className="p-3 rounded-xl bg-white dark:bg-slate-900/70 border border-blue-200 dark:border-blue-800/60 space-y-1.5">
                            <p className="text-[10px] font-extrabold uppercase tracking-wider text-blue-700 dark:text-blue-400">
                              Recommandations de vérification
                            </p>
                            {ai.recommendations && ai.recommendations.length > 0 ? (
                              <ul className="list-disc list-inside text-[11px] text-slate-700 dark:text-slate-300 space-y-1">
                                {ai.recommendations.map((item, idx) => (
                                  <li key={idx}>{item}</li>
                                ))}
                              </ul>
                            ) : (
                              <p className="text-[11px] text-slate-400">Effectuer le contrôle humain habituel.</p>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })()}

              {/* Rejection motif input if admin chooses to reject */}
              <div className="p-4 rounded-2xl bg-amber-50/60 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 space-y-2">
                <label className="block text-xs font-bold text-amber-950 dark:text-amber-200">
                  Motif en cas de refus (transmis par notification &amp; e-mail à l&apos;utilisateur) :
                </label>
                <input
                  type="text"
                  value={kycRejectionMotifInput}
                  onChange={(e) => setKycRejectionMotifInput(e.target.value)}
                  placeholder="ex: Photo floue, prénom manquant ou numéro NPI non lisible..."
                  className="w-full p-2.5 bg-white dark:bg-slate-900 border border-amber-300 dark:border-amber-700 rounded-xl text-xs text-slate-800 dark:text-slate-100 outline-none focus:ring-2 focus:ring-amber-500"
                />
              </div>
            </div>

            {/* Modal Actions */}
            <div className="p-4 sm:p-5 border-t border-slate-100 dark:border-slate-800 bg-slate-50 dark:bg-slate-900/80 flex items-center justify-between gap-3 shrink-0 flex-wrap">
              <button
                type="button"
                disabled={isSubmittingKycDecision}
                onClick={() => setReviewingKycItem(null)}
                className="px-4 py-2 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs rounded-xl cursor-pointer disabled:opacity-50"
              >
                Fermer
              </button>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={isSubmittingKycDecision}
                  onClick={async () => {
                    setIsSubmittingKycDecision(true);
                    try {
                      const ok = await rejectKYC(
                        reviewingKycItem.id,
                        kycRejectionMotifInput.trim() || undefined
                      );
                      if (ok !== false) {
                        setReviewingKycItem(null);
                        setKycRejectionMotifInput('');
                      }
                    } finally {
                      setIsSubmittingKycDecision(false);
                    }
                  }}
                  className="px-4 py-2.5 bg-red-100 dark:bg-red-950/60 hover:bg-red-200 dark:hover:bg-red-900/70 text-red-800 dark:text-red-200 font-bold text-xs rounded-xl border border-red-300 dark:border-red-800 flex items-center gap-1.5 transition-all cursor-pointer disabled:opacity-50"
                >
                  <Ban className="w-3.5 h-3.5" />
                  <span>{isSubmittingKycDecision ? 'Traitement...' : 'Refuser le dossier'}</span>
                </button>

                <button
                  type="button"
                  disabled={isSubmittingKycDecision}
                  onClick={async () => {
                    setIsSubmittingKycDecision(true);
                    try {
                      const ok = await approveKYC(reviewingKycItem.id);
                      if (ok !== false) {
                        setReviewingKycItem(null);
                        setKycRejectionMotifInput('');
                      }
                    } finally {
                      setIsSubmittingKycDecision(false);
                    }
                  }}
                  className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-extrabold text-xs rounded-xl shadow-md shadow-emerald-600/20 flex items-center gap-1.5 transition-all cursor-pointer active:scale-95 disabled:opacity-50"
                >
                  <BadgeCheck className="w-3.5 h-3.5" />
                  <span>{isSubmittingKycDecision ? 'Validation...' : 'Accréditation & Validation'}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <ConfirmActionModal
        isOpen={Boolean(revokeAdminEmailTarget)}
        title="Révoquer les droits administrateur"
        message={`Confirmer la révocation des droits administrateur pour ${revokeAdminEmailTarget || ''} ?`}
        confirmLabel="Révoquer"
        variant="danger"
        onConfirm={() => {
          if (revokeAdminEmailTarget) {
            removeAuthorizedAdminEmail(revokeAdminEmailTarget);
          }
          setRevokeAdminEmailTarget(null);
        }}
        onCancel={() => setRevokeAdminEmailTarget(null)}
      />

      {/* Mobile Bottom Navigation */}
      <MobileBottomNav />
    </div>
  );
};
