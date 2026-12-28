import React, { createContext, useContext, useState, useEffect } from 'react';
import { User as FirebaseUser, onAuthStateChanged } from 'firebase/auth';
import { auth, db } from '../firebase/config';
import { UserProfile, getUserProfile, logoutUser, detectAndSaveUserLocation, reloadAndCheckEmailVerified, resendUserEmailVerification, verifyEmailWithActionCode } from '../firebase/authService';
import { parseEmailVerificationParams, stripEmailActionParamsFromUrl } from '../utils/emailVerification';
import { handleFirestoreError, OperationType } from '../firebase/firestoreService';
import {
  UserRole,
  DeliveryOrder,
  Courier,
  Merchant,
  KYCUserRequest,
  MerchantSettings,
  CourierSettings,
  SystemAuditLog,
  DeliveryStatus,
  PricingRule,
  PlatformFeatureFlags,
  DEFAULT_PLATFORM_FEATURE_FLAGS,
  AppNotification,
  ChatMessage,
  KycDocumentSlotKey,
  KycStorageDocType,
  KycUploadedDocumentMeta,
  KycAiAnalysisData,
  PlatformConfigBundle,
  ExtendedPricingConfig,
  CourierRemunerationGeneralConfig,
  CommissionsConfig,
  PlatformGeneralConfig,
  PlatformContactsConfig,
  PlatformEmailsConfig,
  AdminRoleId,
  AdminPermission,
  CourierIndividualRemunerationConfig,
  VendorCommercialConfig,
  CompatibleParcelCandidate,
  TourStop,
  AccountLifecycleStatus,
  DeliveryPricingSnapshot,
} from '../types';
import {
  DEFAULT_PLATFORM_CONFIG_BUNDLE,
  normalizePricingConfig,
  calculateDynamicDeliveryQuote,
} from '../utils/pricingCalculator';
import {
  type ThemeMode,
  type ResolvedTheme,
  THEME_STORAGE_KEY,
  LEGACY_DARK_STORAGE_KEY,
  getSystemThemePreference,
  readSavedThemeMode,
  resolveTheme,
  subscribeToSystemThemeChange,
  applyThemeToDocument,
} from '../utils/themeUtils';
import { sendPlatformNotification, sendKycSubmissionEmail, notifyClientDeliveryOtp } from '../services/emailService';
import { isSingleSidedIdType } from '../utils/kycSlots';
import {
  applyStatusPatchToOrder,
  executeDeliveryStatusSync,
  mergeDeliveryRecords,
  parseOrderTimeMs,
  syncSelectedDeliveryWithList,
} from '../utils/deliveryStatusSync';
import { executeAdminDirectoryMutation } from '../utils/adminDirectorySync';

const secureRandomInt = (min: number, maxExclusive: number): number => {
  const span = Math.max(1, maxExclusive - min);
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const maxUint32 = 0xffffffff;
    const limit = maxUint32 - (maxUint32 % span);
    const buf = new Uint32Array(1);
    while (true) {
      window.crypto.getRandomValues(buf);
      if (buf[0] < limit) {
        return min + (buf[0] % span);
      }
    }
  }
  return min;
};

const secureRandomHex = (bytesLength = 4): string => {
  if (typeof window !== 'undefined' && window.crypto?.getRandomValues) {
    const bytes = new Uint8Array(bytesLength);
    window.crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  return Date.now().toString(16).slice(-bytesLength * 2);
};
import {
  INITIAL_DELIVERIES,
  INITIAL_COURIERS,
  INITIAL_MERCHANTS,
  INITIAL_KYC_REQUESTS,
  INITIAL_MERCHANT_SETTINGS,
  INITIAL_COURIER_SETTINGS,
  INITIAL_AUDIT_LOGS,
  PRICING_RULES,
  INITIAL_NOTIFICATIONS
} from '../data/mockData';
import { calculateDeliveryPrice, calculateDistanceKm, DetectedUserLocation } from '../config/maps';
import { collection, doc, getDoc, getDocs, onSnapshot, setDoc, updateDoc, deleteDoc, query, where, orderBy, limit, runTransaction, writeBatch } from 'firebase/firestore';
import {
  mergeRemoteUsersIntoAdminLists,
  enrichMerchantsWithDeliveries,
  mapFirestoreDeliveryToOrder,
  mapFirestoreKycToRequest,
  FirestoreUserRecord,
} from '../utils/adminReconciliation';
import {
  uploadPODSignature,
  uploadKYCDocument,
  cleanupOrphanKYCDocument,
  UploadedKYCDocumentResult,
  createKYCStepError,
} from '../firebase/storageService';
import { playPriorityMissionChime } from '../utils/audioChime';
import { 
  triggerRealDeviceAlert, 
  requestNotificationPermission, 
  getNotificationPermissionStatus, 
  NotificationPermissionStatus 
} from '../utils/deviceNotification';
import { PriorityMissionAlert } from '../components/common/PriorityMissionNotificationBanner';
import { 
  createFreshMerchantSettings, 
  createFreshCourierSettings, 
  createFreshCourierEntity 
} from '../utils/userIsolation';
import {
  DeliveryDraftData,
  isOrderOwnedByVendor,
  isVerifiedMasterAdminEmail,
  requiresEmailVerificationGate,
  sanitizeDuplicateOrderDraft,
} from '../utils/deliveryIsolation';
import { executeIsolatedAdminValidationSuite } from '../utils/deliveryValidationTests';
import {
  normalizePathname,
  resolveAppViewFromPathname,
  VIEW_TO_PATH,
} from '../config/seo';
import {
  DEFAULT_GPS_MAX_AGE_MS,
  DEFAULT_OFFER_TIMEOUT_SECONDS,
  clampOfferTimeoutSeconds,
  computeHaversineDistanceKm,
  courierRecordToDispatchInput,
  isNonTerminalOrderStatus,
  rankDispatchCandidates,
  resolveOrderPickupCoords,
} from '../utils/dispatchEngine';

export type AppView =
  | 'landing'
  | 'login_vendeur'
  | 'login_livreur'
  | 'register'
  | 'verify_email'
  | 'vendeur_dashboard'
  | 'vendeur_new_delivery'
  | 'vendeur_tracking'
  | 'vendeur_reports'
  | 'vendeur_settings'
  | 'vendeur_chat'
  | 'livreur_dashboard'
  | 'livreur_missions'
  | 'livreur_wallet'
  | 'livreur_settings'
  | 'livreur_chat'
  | 'admin_console'
  | 'not_found';

export type AdminTab =
  | 'overview'
  | 'users'
  | 'kyc'
  | 'communications'
  | 'couriers'
  | 'merchants'
  | 'clients'
  | 'deliveries'
  | 'disputes'
  | 'pricing'
  | 'finance'
  | 'saspay'
  | 'features'
  | 'email_settings'
  | 'email_templates'
  | 'contacts'
  | 'general_settings'
  | 'rbac_admins'
  | 'tests'
  | 'audit'
  | 'security';

export type { ThemeMode, ResolvedTheme };

export interface AdminTestResultItem {
  id: string;
  name: string;
  category: 'auth' | 'dispatch' | 'dispute' | 'pricing' | 'suspension';
  status: 'SUCCESS' | 'FAILED';
  durationMs: number;
  message: string;
}

interface AppContextType {
  currentView: AppView;
  setCurrentView: (view: AppView) => void;
  viewHistory: AppView[];
  navigateBack: () => void;
  canGoBack: boolean;
  currentRole: UserRole;
  setCurrentRole: (role: UserRole) => void;
  // Firebase Auth State
  firebaseUser: FirebaseUser | null;
  userProfile: UserProfile | null;
  setUserProfile: React.Dispatch<React.SetStateAction<UserProfile | null>>;
  isAuthLoading: boolean;
  isEmailVerified: boolean;
  emailVerificationActionState: {
    status: 'idle' | 'verifying' | 'success' | 'error';
    message: string;
    code?: string;
    signedIn?: boolean;
  };
  clearEmailVerificationActionState: () => void;
  refreshEmailVerification: () => Promise<boolean>;
  resendVerificationEmail: () => Promise<{ ok: boolean; message: string }>;
  logout: () => Promise<void>;
  
  deliveries: DeliveryOrder[];
  setDeliveries: React.Dispatch<React.SetStateAction<DeliveryOrder[]>>;
  couriers: Courier[];
  setCouriers: React.Dispatch<React.SetStateAction<Courier[]>>;
  merchants: Merchant[];
  setMerchants: React.Dispatch<React.SetStateAction<Merchant[]>>;
  selectedCourier: Courier;
  setSelectedCourier: (courier: Courier) => void;
  selectedDelivery: DeliveryOrder | null;
  setSelectedDelivery: (order: DeliveryOrder | null) => void;
  merchantSettings: MerchantSettings;
  setMerchantSettings: React.Dispatch<React.SetStateAction<MerchantSettings>>;
  courierSettings: CourierSettings;
  setCourierSettings: React.Dispatch<React.SetStateAction<CourierSettings>>;
  kycRequests: KYCUserRequest[];
  auditLogs: SystemAuditLog[];
  searchQuery: string;
  setSearchQuery: (query: string) => void;
  pricingRules: PricingRule;
  setPricingRules: React.Dispatch<React.SetStateAction<PricingRule>>;
  
  // Interactive Actions
  fetchDeliveries: (vendorUidOverride?: string) => Promise<DeliveryOrder[]>;
  createDelivery: (
    newOrder: Partial<DeliveryOrder>,
    options?: {
      clientEmail?: string;
      dispatchMode?: 'open' | 'auto' | 'direct';
      preferredCourierId?: string | null;
      offerTimeoutSeconds?: number;
      manualDeliveryFeeOverride?: number;
    }
  ) => Promise<DeliveryOrder | null>;
  relaunchDeliveryDispatch: (
    orderId: string,
    options?: { dispatchMode?: 'open' | 'auto'; preferredCourierId?: string | null; offerTimeoutSeconds?: number }
  ) => Promise<void>;
  advanceExpiredOffer: (orderId: string) => Promise<void>;
  loadEligibleCouriers: () => Promise<Courier[]>;
  syncCourierGpsPosition: (coords?: {
    lat: number;
    lng: number;
    accuracyMeters?: number;
    source?: 'browser_gps' | 'live_watch';
  }) => Promise<boolean>;
  gpsTrackingStatus: 'active' | 'denied' | 'unavailable' | 'idle';
  acceptDelivery: (orderId: string, customCourier?: Courier) => void | Promise<void>;
  refuseDelivery: (orderId: string, reason?: string) => void | Promise<void>;
  compatibleParcels: CompatibleParcelCandidate[];
  activeTourMeta: {
    tourId: string | null;
    activeParcelCount: number;
    maxActiveParcels: number;
    remainingCapacity: number;
    activeWeightKg: number;
    maxWeightKg: number;
    acceptsBatchTours: boolean;
    vendorCount: number;
    stopSequence: TourStop[];
    totalEstimatedDistanceKm: number;
  } | null;
  fetchCompatibleParcels: () => Promise<CompatibleParcelCandidate[]>;
  acceptBatchTour: (orderDocIds: string[]) => Promise<{ success: boolean; code?: string; error?: string; tourId?: string | null; offendingOrderDocIds?: string[] }>;
  updateDeliveryStatus: (
    orderId: string,
    newStatus: DeliveryStatus,
    note?: string,
    callerRoleOverride?: UserRole,
    returnProofInput?: { receivedByName?: string; returnReason?: string; note?: string }
  ) => { success: boolean; reason?: string };
  assignCourierToDelivery: (orderId: string, courierId: string) => Promise<boolean>;
  validatePOD: (
    orderId: string,
    methodOrData: 'otp' | 'photo' | 'signature' | 'complete_tri_factor' | {
      otpCode: string;
      podOtpToken?: string;
      photoUrl?: string;
      signatureDataUrl: string;
      signedByName: string;
    },
    code?: string,
    callerRoleOverride?: UserRole
  ) => Promise<{ success: boolean; reason?: string }>;
  generateNewOTP: (orderId: string) => Promise<string>;
  privateOtps: Record<string, string>;
  fetchOrderPrivateOtp: (orderId: string) => Promise<string | null>;
  toggleCourierAvailability: () => void | Promise<void>;
  selectActiveCourier: (courierOrId: Courier | string) => void;
  approveKYC: (requestId: string) => Promise<boolean> | void;
  rejectKYC: (requestId: string, reason?: string) => Promise<boolean> | void;
  analyzeKYCWithGemini: (
    requestId: string,
    options?: { force?: boolean }
  ) => Promise<{ success: boolean; aiAnalysis?: KycAiAnalysisData; error?: string; code?: string }>;
  resolveDispute: (orderId: string, resolutionNote: string) => void;
  
  // Admin Entity Management & Full Control
  deleteDelivery: (orderId: string) => void;
  updateDeliveryDetails: (orderId: string, updates: Partial<DeliveryOrder>) => Promise<boolean>;
  deliveryDraft: DeliveryDraftData | null;
  setDeliveryDraft: React.Dispatch<React.SetStateAction<DeliveryDraftData | null>>;
  duplicateDeliveryOrder: (orderId: string) => boolean;
  addCourier: (newCourier: Partial<Courier>) => void;
  updateCourier: (id: string, updates: Partial<Courier>) => void;
  deleteCourier: (id: string) => void;
  toggleCourierStatus: (id: string) => void;
  creditCourierWallet: (id: string, amount: number, note?: string) => void;
  adjustCourierWallet: (
    id: string,
    amount: number,
    type: 'credit' | 'debit',
    note?: string,
    idempotencyKey?: string
  ) => Promise<{
    ok: boolean;
    balanceAfter?: number;
    duplicate?: boolean;
    txId?: string;
    walletType?: 'courier';
    error?: string;
  }>;
  
  addMerchant: (newMerchant: Partial<Merchant>) => void;
  updateMerchant: (id: string, updates: Partial<Merchant>) => void;
  deleteMerchant: (id: string) => void;
  toggleMerchantStatus: (id: string) => void;
  toggleMerchantVerification: (id: string) => void;

  deleteUser: (id: string, role: 'livreur' | 'vendeur' | 'admin') => void;
  updateUser: (id: string, role: 'livreur' | 'vendeur' | 'admin', updates: any) => void;

  addAuditLog: (type: SystemAuditLog['type'], title: string, details: string) => void;
  runAdminValidationSuite: () => Promise<AdminTestResultItem[]>;
  
  // Toast notifications
  toastMessage: { text: string; type: 'success' | 'info' | 'error' } | null;
  showToast: (text: string, type?: 'success' | 'info' | 'error') => void;
  
  // Modals state
  isPODModalOpen: boolean;
  setIsPODModalOpen: (open: boolean) => void;
  isWhatsAppModalOpen: boolean;
  setIsWhatsAppModalOpen: (open: boolean) => void;
  whatsAppData: { phone: string; name: string; message: string } | null;
  openWhatsAppModal: (phone: string, name: string, message: string) => void;
  isUrgentOfferOpen: boolean;
  setIsUrgentOfferOpen: (open: boolean) => void;
  urgentOfferTimer: number;
  acceptUrgentOffer: () => void;
  dismissUrgentOffer: () => void;
  // Google Auth Modal
  isGoogleModalOpen: boolean;
  googleModalRole: 'vendeur' | 'livreur' | 'admin';
  openGoogleModal: (role: 'vendeur' | 'livreur' | 'admin') => void;
  closeGoogleModal: () => void;
  // Firebase 5 Tests Modal
  isTestModalOpen: boolean;
  setIsTestModalOpen: (open: boolean) => void;
  openTestModal: () => void;
  closeTestModal: () => void;
  
  // Admin Tabs State
  adminActiveTab: AdminTab;
  setAdminActiveTab: (tab: AdminTab) => void;
  courierMissionsFilter: 'all' | 'en_attente' | 'en_cours' | 'livree';
  setCourierMissionsFilter: (filter: 'all' | 'en_attente' | 'en_cours' | 'livree') => void;
  adminSyncWarnings: string[];
  sendAdminBroadcast: (params: {
    targetCategory?: 'all' | 'vendeurs' | 'livreurs' | 'individual' | 'tous' | 'admins' | 'individuel';
    targetUserEmail?: string;
    title: string;
    message: string;
    audience?: 'tous' | 'vendeurs' | 'livreurs' | 'admins' | 'individuel' | 'all' | 'individual';
    channel?: 'notification' | 'email' | 'both' | 'in_app';
    targetUid?: string;
    targetEmail?: string;
    sendEmailCopy?: boolean;
  }) => Promise<{ success: boolean; recipientCount?: number; message?: string }>;
  
  // Admin Google Security & Whitelist
  authorizedAdminEmails: string[];
  isEmailAuthorizedAdmin: (email: string) => boolean;
  addAuthorizedAdminEmail: (email: string) => { success: boolean; message: string };
  removeAuthorizedAdminEmail: (email: string) => { success: boolean; message: string };
  isUserMasterAdmin: boolean;
  isAdminAuthenticated: boolean;
  adminLoginWithGoogle: (email: string, name?: string) => { success: boolean; message?: string; error?: string };
  adminLogout: () => Promise<void> | void;
  verifyAdminPassword: (password: string) => boolean;
  changeAdminPassword: (oldPassword: string, newPassword: string) => { success: boolean; message: string };
  isSyncingAdminData: boolean;
  lastAdminSyncAt: string | null;
  refreshAdminData: (silent?: boolean) => Promise<void>;
  // Dark Mode & Theme Selector
  themeMode: ThemeMode;
  systemTheme: ResolvedTheme;
  resolvedTheme: ResolvedTheme;
  setThemeMode: (mode: ThemeMode) => void;
  isDarkMode: boolean;
  toggleDarkMode: () => void;
  setIsDarkMode: (dark: boolean) => void;
  // Geolocation Detection & Recording
  detectedLocation: DetectedUserLocation | null;
  detectAndSaveLocation: (userId?: string, customProfile?: UserProfile | null) => Promise<DetectedUserLocation>;

  // Feature Flags Master Controller ("Directeur des Fonctionnalités")
  featureFlags: PlatformFeatureFlags;
  setFeatureFlags: React.Dispatch<React.SetStateAction<PlatformFeatureFlags>>;
  updateFeatureFlag: <K extends keyof PlatformFeatureFlags>(key: K, value: PlatformFeatureFlags[K]) => void;
  resetFeatureFlagsToDefault: () => void;

  // Center Control Platform Config & RBAC
  platformConfig: PlatformConfigBundle;
  setPlatformConfig: React.Dispatch<React.SetStateAction<PlatformConfigBundle>>;
  savePlatformConfigSection: (
    patch: Partial<{
      general: Partial<PlatformGeneralConfig>;
      contacts: Partial<PlatformContactsConfig>;
      emails: Partial<PlatformEmailsConfig>;
      pricing: Partial<ExtendedPricingConfig>;
      pricingRules: Partial<PricingRule>;
      courierRemuneration: Partial<CourierRemunerationGeneralConfig>;
      commissions: Partial<CommissionsConfig>;
      featureFlags: Partial<PlatformFeatureFlags>;
    }>,
    reason?: string
  ) => Promise<{ success: boolean; error?: string }>;
  computeQuotePreview: (input: {
    distanceKm: number;
    isFragile?: boolean;
    itemWeightKg?: number;
    deliveryType?: 'standard' | 'express' | 'urgent';
    vehicleCategory?: 'moto' | 'tricycle' | 'voiture' | 'camionnette';
    promoCode?: string;
    isPeakPeriod?: boolean;
  }) => DeliveryPricingSnapshot;
  adminRoleId: AdminRoleId | null;
  adminPermissions: AdminPermission[];
  isSuperAdminMaster: boolean;
  hasAdminPermission: (perm: AdminPermission) => boolean;
  authorizedGetIdToken: () => Promise<string | null>;

  // Director Mode (Prise de Contrôle Absolue des Pages Vendeurs et Livreurs)
  isDirectorModeActive: boolean;
  directorTargetId: string | null;
  directorTargetName: string | null;
  impersonateMerchant: (merchantId: string) => void;
  impersonateCourier: (courierId: string) => void;
  exitDirectorMode: () => void;

  // Real-Time Priority Missions Alerts (Firestore listeners)
  priorityMissionAlert: PriorityMissionAlert | null;
  dismissPriorityMissionAlert: () => void;
  simulateNewPriorityMission: () => Promise<void>;

  // Email Notification Center
  isEmailCenterOpen: boolean;
  setIsEmailCenterOpen: (open: boolean) => void;
  openEmailCenter: () => void;
  closeEmailCenter: () => void;

  // Real-Time Notifications Center
  notifications: AppNotification[];
  addNotification: (notif: Omit<AppNotification, 'id' | 'timestamp' | 'isRead'>) => void;
  markNotificationAsRead: (id: string) => void;
  markAllNotificationsAsRead: () => void;
  deleteNotification: (id: string) => void;
  clearAllNotifications: () => void;
  isNotificationCenterOpen: boolean;
  setIsNotificationCenterOpen: (open: boolean) => void;
  openNotificationCenter: () => void;
  closeNotificationCenter: () => void;
  sendTestNotification: (title?: string, message?: string) => void;
  notificationPermission: NotificationPermissionStatus;
  requestBrowserNotificationPermission: () => Promise<NotificationPermissionStatus>;

  // Livreur Search Modal (Vendeurs)
  isLivreurSearchModalOpen: boolean;
  openLivreurSearchModal: (targetOrderId?: string) => void;
  closeLivreurSearchModal: () => void;
  livreurSearchTargetOrderId?: string;

  // KYC Verification Modal & Action (Livreurs)
  isKYCModalOpen: boolean;
  openKYCModal: () => void;
  closeKYCModal: () => void;
  submitKYCRequest: (
    data: Partial<KYCUserRequest>,
    options?: {
      onProgress?: (percent: number) => void;
      onSlotProgress?: (slot: KycDocumentSlotKey, percent: number) => void;
      onSlotUploaded?: (slot: KycDocumentSlotKey, asset: UploadedKYCDocumentResult) => void;
      reuseUploadedAsset?: UploadedKYCDocumentResult | null;
      reuseUploadedAssetsBySlot?: Partial<Record<KycDocumentSlotKey, UploadedKYCDocumentResult>>;
      replacedStoragePaths?: string[];
      signal?: AbortSignal;
    }
  ) => Promise<KYCUserRequest>;

  // Courier Rating Modal & Action (Vendeurs)
  isRateLivreurModalOpen: boolean;
  rateLivreurTargetOrder: DeliveryOrder | null;
  openRateLivreurModal: (order: DeliveryOrder) => void;
  closeRateLivreurModal: () => void;
  rateCourier: (orderId: string, courierId: string, rating: number, comment?: string, tags?: string[], ratedBy?: string) => void;

  // Messagerie Directe / Chat Vendeur <-> Livreur
  chatMessages: ChatMessage[];
  sendChatMessage: (params: { orderId?: string; recipientId: string; recipientName: string; recipientRole: UserRole; text: string; quickTag?: ChatMessage['quickTag'] }) => Promise<void>;
  retryChatMessage: (messageId: string) => Promise<void>;
  markChatAsRead: (conversationKey: string) => void;
  isChatModalOpen: boolean;
  chatModalOrder: DeliveryOrder | null;
  openChatModal: (order?: DeliveryOrder | null) => void;
  closeChatModal: () => void;
  chatActiveTarget: { orderId?: string; contactId?: string; contactName?: string; contactRole?: UserRole } | null;
  setChatActiveTarget: (target: { orderId?: string; contactId?: string; contactName?: string; contactRole?: UserRole } | null) => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);

const SESSION_VIEW_KEY = 'livralink_session_view';

const LEGACY_LOCAL_CACHE_KEYS = [
  'livralink_deliveries',
  'livralink_couriers',
  'livralink_merchants',
  'livralink_chat_messages',
  'livralink_notifications',
  'livralink_director_active',
  'livralink_director_target',
  'livralink_user_detected_location',
  'livralink_registered_users_v2',
  'livralink_admin_password',
];

const clearAllSessionCaches = () => {
  try {
    sessionStorage.removeItem(SESSION_VIEW_KEY);
  } catch {}
  try {
    LEGACY_LOCAL_CACHE_KEYS.forEach((k) => localStorage.removeItem(k));
  } catch {}
};

const isAuthenticatedAppView = (view: AppView): boolean =>
  view.startsWith('vendeur_') || view.startsWith('livreur_') || view === 'admin_console';

const syncBrowserUrlForView = (view: AppView, replace = false) => {
  if (typeof window === 'undefined') return;
  const targetPath = VIEW_TO_PATH[view];
  if (!targetPath || view === 'not_found') return;
  const currentPath = normalizePathname(window.location.pathname);
  if (currentPath !== targetPath) {
    try {
      if (replace) {
        window.history.replaceState({ view }, '', targetPath);
      } else {
        window.history.pushState({ view }, '', targetPath);
      }
    } catch {}
  }
};

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const initialEmailActionRef = React.useRef(
    typeof window !== 'undefined' ? parseEmailVerificationParams(window.location.search) : null
  );
  const emailActionProcessedRef = React.useRef(false);

  const [currentView, setCurrentViewState] = useState<AppView>(() => {
    if (typeof window === 'undefined') return 'landing';
    if (initialEmailActionRef.current?.isVerifyEmailAction || initialEmailActionRef.current?.isReturnFromHostedHandler) {
      return 'verify_email';
    }
    return resolveAppViewFromPathname(window.location.pathname);
  });
  const [viewHistory, setViewHistory] = useState<AppView[]>([]);
  const [currentRole, setCurrentRole] = useState<UserRole>('vendeur');
  const [courierMissionsFilter, setCourierMissionsFilter] = useState<'all' | 'en_attente' | 'en_cours' | 'livree'>('all');

  // Real Firebase Auth state
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [userProfile, setUserProfile] = useState<UserProfile | null>(null);
  const [isAuthLoading, setIsAuthLoading] = useState<boolean>(true);
  const [isEmailVerified, setIsEmailVerified] = useState<boolean>(false);
  const [emailVerificationActionState, setEmailVerificationActionState] = useState<{
    status: 'idle' | 'verifying' | 'success' | 'error';
    message: string;
    code?: string;
    signedIn?: boolean;
  }>(() =>
    initialEmailActionRef.current?.isVerifyEmailAction
      ? {
          status: 'verifying',
          message: 'Validation de votre adresse e-mail en cours...',
        }
      : { status: 'idle', message: '' }
  );

  const clearEmailVerificationActionState = React.useCallback(() => {
    setEmailVerificationActionState({ status: 'idle', message: '' });
  }, []);

  const refreshEmailVerification = React.useCallback(async (): Promise<boolean> => {
    try {
      const verified = await reloadAndCheckEmailVerified();
      setIsEmailVerified(verified);
      if (verified && auth.currentUser) {
        setFirebaseUser(auth.currentUser);
      }
      return verified;
    } catch {
      return false;
    }
  }, []);

  const resendVerificationEmail = React.useCallback(async (): Promise<{ ok: boolean; message: string }> => {
    const result = await resendUserEmailVerification();
    if (auth.currentUser?.emailVerified) {
      setIsEmailVerified(true);
    }
    return result;
  }, []);

  const setCurrentView = (nextView: AppView) => {
    const activeUser = auth.currentUser || firebaseUser;
    const verifiedNow = Boolean(activeUser?.emailVerified || isEmailVerified);
    let targetView: AppView = nextView;

    if (
      activeUser &&
      requiresEmailVerificationGate({ isAuthenticated: true, emailVerified: verifiedNow }) &&
      isAuthenticatedAppView(nextView)
    ) {
      targetView = 'verify_email';
    }

    if (targetView.startsWith('vendeur_')) {
      setCurrentRole('vendeur');
    } else if (targetView.startsWith('livreur_')) {
      setCurrentRole('livreur');
    } else if (targetView === 'admin_console') {
      setCurrentRole('admin');
    }
    if (targetView !== currentView) {
      React.startTransition(() => {
        setViewHistory((prev) => [...prev.slice(-30), currentView]);
        setCurrentViewState(targetView);
      });
    }
    syncBrowserUrlForView(targetView, false);
    try {
      const uid = activeUser?.uid;
      if (uid && verifiedNow && isAuthenticatedAppView(targetView)) {
        sessionStorage.setItem(SESSION_VIEW_KEY, JSON.stringify({ uid, view: targetView }));
      } else if (targetView === 'landing' || targetView === 'login_vendeur' || targetView === 'login_livreur' || targetView === 'register' || targetView === 'verify_email') {
        sessionStorage.removeItem(SESSION_VIEW_KEY);
      }
    } catch {}
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const handlePopState = () => {
      const targetView = resolveAppViewFromPathname(window.location.pathname);
      if (targetView.startsWith('vendeur_')) {
        setCurrentRole('vendeur');
      } else if (targetView.startsWith('livreur_')) {
        setCurrentRole('livreur');
      } else if (targetView === 'admin_console') {
        setCurrentRole('admin');
      }
      React.startTransition(() => {
        setCurrentViewState(targetView);
      });
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const navigateBack = () => {
    // Defense: If user is authenticated, ignore unauthenticated entry screens in back stack
    let historyStack = [...viewHistory];
    if (userProfile || firebaseUser) {
      historyStack = historyStack.filter(
        (v) => v !== 'login_vendeur' && v !== 'login_livreur' && v !== 'landing' && v !== 'register'
      );
    }

    if (historyStack.length > 0) {
      const prevView = historyStack[historyStack.length - 1];
      setViewHistory(historyStack.slice(0, -1));

      if (prevView.startsWith('vendeur_') && currentRole !== 'vendeur') {
        setCurrentRole('vendeur');
      } else if (prevView.startsWith('livreur_') && currentRole !== 'livreur') {
        setCurrentRole('livreur');
      } else if (prevView === 'admin_console' && currentRole !== 'admin') {
        setCurrentRole('admin');
      }

      React.startTransition(() => {
        setCurrentViewState(prevView);
      });
      syncBrowserUrlForView(prevView, true);
    } else {
      if (currentRole === 'vendeur' && currentView !== 'vendeur_dashboard') {
        React.startTransition(() => {
          setCurrentViewState('vendeur_dashboard');
        });
        syncBrowserUrlForView('vendeur_dashboard', true);
      } else if (currentRole === 'livreur' && currentView !== 'livreur_dashboard') {
        React.startTransition(() => {
          setCurrentViewState('livreur_dashboard');
        });
        syncBrowserUrlForView('livreur_dashboard', true);
      } else if (currentRole === 'admin' && currentView !== 'admin_console') {
        React.startTransition(() => {
          setCurrentViewState('admin_console');
        });
        syncBrowserUrlForView('admin_console', true);
      } else if (!userProfile && !firebaseUser) {
        React.startTransition(() => {
          setCurrentViewState('landing');
        });
        syncBrowserUrlForView('landing', true);
      }
    }
  };

  const canGoBack = (userProfile || firebaseUser)
    ? (currentView !== 'vendeur_dashboard' && currentView !== 'livreur_dashboard' && currentView !== 'admin_console')
    : (viewHistory.length > 0 || currentView !== 'landing');

  const [deliveries, setDeliveries] = useState<DeliveryOrder[]>(() => INITIAL_DELIVERIES);
  const [couriers, setCouriers] = useState<Courier[]>(() => INITIAL_COURIERS);
  const [merchants, setMerchants] = useState<Merchant[]>(() => INITIAL_MERCHANTS);

  const [selectedCourier, setSelectedCourier] = useState<Courier>(couriers[0] || {
    id: 'c-default',
    name: 'Coursier LivraLink',
    phone: '',
    rating: 5.0,
    totalDeliveries: 0,
    vehicle: 'Moto',
    vehiclePlate: '',
    zone: 'Cotonou',
    distanceKm: 1.0,
    etaMinutes: 10,
    status: 'hors_ligne',
    courierWalletBalanceFCFA: 0,
    priceFCFA: 100,
    commissionFCFA: 0,
    netEarningFCFA: 100,
    isKycVerified: false,
  });

  const [selectedDelivery, setSelectedDelivery] = useState<DeliveryOrder | null>(deliveries[0] || null);
  const [deliveryDraft, setDeliveryDraft] = useState<DeliveryDraftData | null>(null);
  const lastAuthUidRef = React.useRef<string | null>(null);
  const [merchantSettings, setMerchantSettings] = useState<MerchantSettings>(INITIAL_MERCHANT_SETTINGS);
  const [courierSettings, setCourierSettings] = useState<CourierSettings>(INITIAL_COURIER_SETTINGS);
  const [compatibleParcels, setCompatibleParcels] = useState<CompatibleParcelCandidate[]>([]);
  const [activeTourMeta, setActiveTourMeta] = useState<{
    tourId: string | null;
    activeParcelCount: number;
    maxActiveParcels: number;
    remainingCapacity: number;
    activeWeightKg: number;
    maxWeightKg: number;
    acceptsBatchTours: boolean;
    vendorCount: number;
    stopSequence: TourStop[];
    totalEstimatedDistanceKm: number;
  } | null>(null);
  const [kycRequests, setKycRequests] = useState<KYCUserRequest[]>(INITIAL_KYC_REQUESTS);
  const [auditLogs, setAuditLogs] = useState<SystemAuditLog[]>(INITIAL_AUDIT_LOGS);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [pricingRules, setPricingRulesState] = useState<PricingRule>(() => {
    try {
      const saved = localStorage.getItem('livralink_pricing_rules');
      if (saved) return { ...PRICING_RULES, ...JSON.parse(saved) };
    } catch {}
    return PRICING_RULES;
  });

  const [platformConfig, setPlatformConfig] = useState<PlatformConfigBundle>(DEFAULT_PLATFORM_CONFIG_BUNDLE);
  const [adminRoleId, setAdminRoleId] = useState<AdminRoleId | null>(null);
  const [adminPermissions, setAdminPermissions] = useState<AdminPermission[]>([]);
  const [isSuperAdminMaster, setIsSuperAdminMaster] = useState<boolean>(false);

  const authorizedGetIdToken = React.useCallback(async (): Promise<string | null> => {
    const activeUser = auth.currentUser;
    if (!activeUser) return null;
    try {
      return await activeUser.getIdToken();
    } catch {
      return null;
    }
  }, []);

  const hasAdminPermission = React.useCallback(
    (perm: AdminPermission): boolean => {
      if (isSuperAdminMaster) return true;
      if (isVerifiedMasterAdminEmail(firebaseUser?.email || userProfile?.email)) return true;
      if (adminPermissions.includes(perm)) return true;
      return false;
    },
    [isSuperAdminMaster, firebaseUser?.email, userProfile?.email, adminPermissions]
  );

  const persistPlatformConfigToServer = React.useCallback(
    async (
      patch: {
        general?: Partial<PlatformGeneralConfig>;
        contacts?: Partial<PlatformContactsConfig>;
        emails?: Partial<PlatformEmailsConfig>;
        pricing?: Partial<ExtendedPricingConfig>;
        pricingRules?: Partial<PricingRule>;
        courierRemuneration?: Partial<CourierRemunerationGeneralConfig>;
        commissions?: Partial<CommissionsConfig>;
        featureFlags?: Partial<PlatformFeatureFlags>;
      },
      reason?: string
    ): Promise<{ success: boolean; error?: string }> => {
      const activeUser = auth.currentUser;
      if (!activeUser || !activeUser.emailVerified) {
        return { success: false, error: 'Session vérifiée requise.' };
      }
      try {
        const token = await activeUser.getIdToken();
        const res = await fetch('/api/platform/config', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ ...patch, ...(reason ? { reason } : {}) }),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) {
          return { success: false, error: data?.error || `Erreur HTTP ${res.status}` };
        }
        if (data.bundle) {
          setPlatformConfig((prev) => ({ ...prev, ...data.bundle }));
        }
        if (data.pricingRules) {
          setPricingRulesState((prev) => ({ ...prev, ...data.pricingRules }));
        }
        if (data.featureFlags) {
          setFeatureFlags((prev) => ({ ...prev, ...data.featureFlags }));
        }
        return { success: true };
      } catch (err: any) {
        console.warn('Notice persistance config plateforme:', err);
        return { success: false, error: err?.message || 'Erreur réseau' };
      }
    },
    []
  );

  const setPricingRules: React.Dispatch<React.SetStateAction<PricingRule>> = React.useCallback(
    (updater) => {
      setPricingRulesState((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        try {
          localStorage.setItem('livralink_pricing_rules', JSON.stringify(next));
        } catch {}
        if (auth.currentUser?.emailVerified) {
          void persistPlatformConfigToServer({ pricingRules: next });
        }
        return next;
      });
    },
    [persistPlatformConfigToServer]
  );
  
  const [toastMessage, setToastMessage] = useState<{ text: string; type: 'success' | 'info' | 'error' } | null>(null);

  // Real-time notifications state (Réinitialisé à zéro pour vendeurs, livreurs et admins)
  const [notifications, setNotifications] = useState<AppNotification[]>(() => {
    try {
      localStorage.removeItem('livralink_notifications');
    } catch {}
    return [];
  });

  const [isNotificationCenterOpen, setIsNotificationCenterOpen] = useState(false);

  useEffect(() => {
    try {
      if (notifications.length === 0) {
        localStorage.removeItem('livralink_notifications');
      } else {
        localStorage.setItem('livralink_notifications', JSON.stringify(notifications));
      }
    } catch (err) {
      console.warn('Erreur sauvegarde notifications:', err);
    }
  }, [notifications]);

  const [notificationPermission, setNotificationPermission] = useState<NotificationPermissionStatus>(() => getNotificationPermissionStatus());

  const requestBrowserNotificationPermission = async () => {
    const status = await requestNotificationPermission();
    setNotificationPermission(status);
    if (status === 'granted') {
      showToast('Notifications système activées ! Sons & Vibreur opérationnels.', 'success');
    } else if (status === 'denied') {
      showToast('Notifications bloquées par le navigateur.', 'error');
    }
    return status;
  };

  const [privateOtps, setPrivateOtps] = useState<Record<string, string>>({});

  const fetchOrderPrivateOtp = React.useCallback(async (orderId: string): Promise<string | null> => {
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.emailVerified) return null;
    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) return null;
    try {
      const otpSnap = await getDoc(doc(db, 'deliveries', cleanDocId, 'private', 'otp'));
      if (otpSnap.exists()) {
        const code = otpSnap.data()?.otpCode;
        if (typeof code === 'string' && /^\d{4}$/.test(code)) {
          setPrivateOtps((prev) => ({ ...prev, [orderId]: code }));
          return code;
        }
      }
    } catch (err) {
      console.warn('Notice lecture OTP privé:', err);
    }
    return null;
  }, []);

  const dispatchTrustedNotification = React.useCallback(async (params: {
    type: AppNotification['type'];
    recipientId?: string;
    title: string;
    message: string;
    orderId?: string;
    actionView?: string;
    dedupKey?: string;
  }) => {
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.emailVerified) return;
    try {
      const token = await activeUser.getIdToken();
      await fetch('/api/notifications/dispatch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(params),
      });
    } catch (err) {
      console.warn('Notice dispatch notification serveur:', err);
    }
  }, []);

  const addNotification = (notif: Omit<AppNotification, 'id' | 'timestamp' | 'isRead'>) => {
    const newNotif: AppNotification = {
      ...notif,
      id: `notif_${Date.now()}_${secureRandomHex(3)}`,
      timestamp: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      isRead: false,
    };
    setNotifications((prev) => [newNotif, ...prev].slice(0, 50));

    // Trigger audio chime, vibration haptic & real OS/browser notification
    triggerRealDeviceAlert(notif.title, notif.message, notif.type, notif.orderId);
  };

  const markNotificationAsRead = (id: string) => {
    let previousNotifications: AppNotification[] = [];
    setNotifications((prev) => {
      previousNotifications = prev;
      return prev.map((n) => (n.id === id ? { ...n, isRead: true } : n));
    });
    if (auth.currentUser && auth.currentUser.emailVerified) {
      const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '');
      if (cleanId) {
        updateDoc(doc(db, 'notifications', cleanId), {
          isRead: true,
          read: true,
          readAt: Date.now(),
          updatedAt: Date.now(),
        }).catch(() => {
          // Rollback optimistic state if remote persistence failed
          setNotifications(previousNotifications);
        });
      }
    }
  };

  const markAllNotificationsAsRead = () => {
    const unreadIds = notifications.filter((n) => !n.isRead).map((n) => n.id);
    setNotifications((prev) => prev.map((n) => ({ ...n, isRead: true })));
    if (auth.currentUser && auth.currentUser.emailVerified) {
      const nowEpoch = Date.now();
      unreadIds.forEach((rawId) => {
        const cleanId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
        if (cleanId) {
          updateDoc(doc(db, 'notifications', cleanId), {
            isRead: true,
            read: true,
            readAt: nowEpoch,
            updatedAt: nowEpoch,
          }).catch(() => {});
        }
      });
    }
    showToast('Toutes les notifications ont été marquées comme lues.', 'info');
  };

  const deleteNotification = (id: string) => {
    let previousNotifications: AppNotification[] = [];
    setNotifications((prev) => {
      previousNotifications = prev;
      return prev.filter((n) => n.id !== id);
    });
    if (auth.currentUser && auth.currentUser.emailVerified) {
      const cleanId = id.replace(/[^a-zA-Z0-9_-]/g, '');
      if (cleanId) {
        deleteDoc(doc(db, 'notifications', cleanId)).catch(() => {
          setNotifications(previousNotifications);
          showToast('Impossible de supprimer la notification pour le moment.', 'error');
        });
      }
    }
  };

  const clearAllNotifications = () => {
    const ids = notifications.map((n) => n.id);
    setNotifications([]);
    if (auth.currentUser && auth.currentUser.emailVerified) {
      ids.forEach((rawId) => {
        const cleanId = rawId.replace(/[^a-zA-Z0-9_-]/g, '');
        if (cleanId) {
          deleteDoc(doc(db, 'notifications', cleanId)).catch(() => {});
        }
      });
    }
    showToast('Toutes les notifications ont été effacées.', 'info');
  };

  const openNotificationCenter = () => {
    setIsNotificationCenterOpen(true);
  };

  const closeNotificationCenter = () => {
    setIsNotificationCenterOpen(false);
  };

  const sendTestNotification = (title?: string, message?: string) => {
    const testTitle = title || 'Nouvelle notification de test LivraLink';
    const testMsg = message || `Alerte reçue à ${new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}. Le centre de notification est 100% opérationnel !`;
    addNotification({
      type: 'order_status',
      title: testTitle,
      message: testMsg,
      actionView: currentRole === 'vendeur' ? 'vendeur_tracking' : 'livreur_missions',
    });
    showToast('Notification de test générée ! Cliquez sur la cloche pour la consulter.', 'success');
  };
  const [isPODModalOpen, setIsPODModalOpen] = useState(false);
  const [isWhatsAppModalOpen, setIsWhatsAppModalOpen] = useState(false);
  const [whatsAppData, setWhatsAppData] = useState<{ phone: string; name: string; message: string } | null>(null);
  
  const [isUrgentOfferOpen, setIsUrgentOfferOpen] = useState(false);
  const [urgentOfferTimer, setUrgentOfferTimer] = useState(28);

  const [isGoogleModalOpen, setIsGoogleModalOpen] = useState(false);
  const [googleModalRole, setGoogleModalRole] = useState<'vendeur' | 'livreur' | 'admin'>('vendeur');

  // Contextual Priority Missions Alert (Firestore real-time listener)
  const [priorityMissionAlert, setPriorityMissionAlert] = useState<PriorityMissionAlert | null>(null);
  const notifiedMissionsRef = React.useRef<Set<string>>(new Set());
  const dismissPriorityMissionAlert = React.useCallback(() => setPriorityMissionAlert(null), []);
  const [gpsTrackingStatus, setGpsTrackingStatus] = useState<'active' | 'denied' | 'unavailable' | 'idle'>('idle');
  const advancingOffersRef = React.useRef<Set<string>>(new Set());
  const lastGpsWatchSyncRef = React.useRef<{ at: number; lat: number; lng: number } | null>(null);

  // Email Notification Center Modal state
  const [isEmailCenterOpen, setIsEmailCenterOpen] = useState(false);
  const openEmailCenter = () => setIsEmailCenterOpen(true);
  const closeEmailCenter = () => setIsEmailCenterOpen(false);

  // Livreur Search Modal state (for Vendeurs)
  const [isLivreurSearchModalOpen, setIsLivreurSearchModalOpen] = useState(false);
  const [livreurSearchTargetOrderId, setLivreurSearchTargetOrderId] = useState<string | undefined>(undefined);
  const openLivreurSearchModal = (targetOrderId?: string) => {
    setLivreurSearchTargetOrderId(targetOrderId);
    setIsLivreurSearchModalOpen(true);
  };
  const closeLivreurSearchModal = () => {
    setIsLivreurSearchModalOpen(false);
    setLivreurSearchTargetOrderId(undefined);
  };

  // KYC Verification Modal state (for Livreurs)
  const [isKYCModalOpen, setIsKYCModalOpen] = useState(false);
  const openKYCModal = () => setIsKYCModalOpen(true);
  const closeKYCModal = () => setIsKYCModalOpen(false);

  // Rate Livreur Modal state (for Vendeurs)
  const [isRateLivreurModalOpen, setIsRateLivreurModalOpen] = useState(false);
  const [rateLivreurTargetOrder, setRateLivreurTargetOrder] = useState<DeliveryOrder | null>(null);
  const openRateLivreurModal = (order: DeliveryOrder) => {
    setRateLivreurTargetOrder(order);
    setIsRateLivreurModalOpen(true);
  };
  const closeRateLivreurModal = () => {
    setIsRateLivreurModalOpen(false);
    setRateLivreurTargetOrder(null);
  };

  // Direct Messagerie / Chat Vendeur <-> Livreur state
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const chatMessagesRef = React.useRef<ChatMessage[]>(chatMessages);
  chatMessagesRef.current = chatMessages;
  const lastReadSyncedRef = React.useRef<Record<string, number>>({});

  const showToastRef = React.useRef<(text: string, type?: 'success' | 'info' | 'error') => void>(() => {});

  const normalizeChatOrderId = React.useCallback((id?: string): string | undefined => {
    const raw = (id || '').trim().replace(/^#/, '');
    return raw ? `#${raw}` : undefined;
  }, []);

  const persistChatMessage = React.useCallback(async (msg: ChatMessage) => {
    const cleanOrderId = normalizeChatOrderId(msg.orderId);
    const cleanRecipient = (msg.recipientId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');

    if (!cleanOrderId && !cleanRecipient) {
      setChatMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, deliveryState: 'failed' } : m))
      );
      showToastRef.current('Destinataire introuvable pour cette conversation.', 'error');
      return;
    }

    const updateMessageState = (patch: Partial<ChatMessage>) => {
      setChatMessages((prev) =>
        prev.map((m) => (m.id === msg.id ? { ...m, ...patch } : m))
      );
    };

    try {
      if (auth.currentUser) {
        const idToken = await authorizedGetIdToken();
        if (idToken) {
          const response = await fetch('/api/conversations/messages', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${idToken}`,
            },
            body: JSON.stringify({
              orderId: cleanOrderId,
              recipientId: cleanRecipient,
              text: msg.text,
              quickTag: msg.quickTag,
              clientMessageId: msg.id,
            }),
          });

          const data = await response.json().catch(() => null);
          if (response.ok && data?.success) {
            updateMessageState({
              deliveryState: 'sent',
              recipientId: data.recipientId || msg.recipientId,
              timestamp: data.message?.timestamp || msg.timestamp,
              createdAtMs: data.message?.createdAt || msg.createdAtMs,
            });
            return;
          }

          // Authoritative validation/permission rejection: do not bypass via Firestore fallback
          if (
            response.status === 400 ||
            response.status === 403 ||
            response.status === 404 ||
            response.status === 409
          ) {
            updateMessageState({ deliveryState: 'failed' });
            showToastRef.current(data?.error || 'Impossible d’envoyer ce message.', 'error');
            return;
          }
        }
      }

      // Direct Firestore fallback if server route is temporarily unavailable (503/network)
      if (!auth.currentUser) {
        updateMessageState({ deliveryState: 'failed' });
        showToastRef.current('Connexion Firebase requise pour envoyer le message.', 'error');
        return;
      }

      const cleanSender = auth.currentUser.uid;
      const participants = Array.from(new Set([cleanSender, cleanRecipient])).filter(Boolean).sort();
      if (participants.length < 2) {
        updateMessageState({ deliveryState: 'failed' });
        showToastRef.current('Aucun destinataire assigné à cette course.', 'error');
        return;
      }

      const convId = cleanOrderId
        ? `order_${cleanOrderId.replace(/[^a-zA-Z0-9_-]/g, '')}`
        : `direct_${participants.join('_')}`;
      const msgCleanId = msg.id.replace(/[^a-zA-Z0-9_-]/g, '');
      const nowMs = Date.now();
      const convRef = doc(db, 'conversations', convId);

      const convSnap = await getDoc(convRef);
      if (!convSnap.exists()) {
        const convPayload: Record<string, any> = {
          id: convId,
          participantIds: participants,
          lastMessage: msg.text.slice(0, 200),
          lastMessageAt: msg.timestamp,
          lastSenderId: cleanSender,
          unreadBy: {
            [cleanSender]: false,
            ...(cleanRecipient ? { [cleanRecipient]: true } : {}),
          },
          updatedAt: nowMs,
        };
        if (cleanOrderId) convPayload.orderId = cleanOrderId;
        await setDoc(convRef, convPayload);
      } else {
        const existingUnread =
          typeof convSnap.data()?.unreadBy === 'object' && convSnap.data()?.unreadBy
            ? { ...convSnap.data()?.unreadBy }
            : {};
        existingUnread[cleanSender] = false;
        if (cleanRecipient) existingUnread[cleanRecipient] = true;

        const convPatch: Record<string, any> = {
          lastMessage: msg.text.slice(0, 200),
          lastMessageAt: msg.timestamp,
          lastSenderId: cleanSender,
          unreadBy: existingUnread,
          updatedAt: nowMs,
        };
        if (cleanOrderId && !convSnap.data()?.orderId) {
          convPatch.orderId = cleanOrderId;
        }
        await setDoc(convRef, convPatch, { merge: true });
      }

      const msgPayload: Record<string, any> = {
        id: msgCleanId,
        senderId: cleanSender,
        senderName: msg.senderName,
        senderRole: msg.senderRole,
        text: msg.text.slice(0, 4000),
        createdAt: nowMs,
        timestamp: msg.timestamp,
        isRead: false,
        read: false,
      };

      await setDoc(doc(db, 'conversations', convId, 'messages', msgCleanId), msgPayload);
      updateMessageState({ deliveryState: 'sent', createdAtMs: nowMs });
    } catch (err: any) {
      console.warn('Erreur envoi message:', err);
      updateMessageState({ deliveryState: 'failed' });
      showToastRef.current('Échec d’envoi du message. Appuyez sur Réessayer.', 'error');
    }
  }, [authorizedGetIdToken, normalizeChatOrderId]);

  const sendChatMessage = React.useCallback(async (params: {
    orderId?: string;
    recipientId: string;
    recipientName: string;
    recipientRole: UserRole;
    text: string;
    quickTag?: ChatMessage['quickTag'];
  }) => {
    const cleanText = (params.text || '').trim();
    if (!cleanText) return;

    const senderId = auth.currentUser?.uid || userProfile?.uid;
    if (!senderId) {
      showToastRef.current('Authentification requise pour envoyer un message.', 'error');
      return;
    }

    const senderName = currentRole === 'vendeur'
      ? (merchantSettings.storeName || userProfile?.fullName || 'Vendeur LivraLink')
      : (courierSettings.fullName || userProfile?.fullName || 'Livreur Partenaire');

    const nowMs = Date.now();
    const cleanOrderId = normalizeChatOrderId(params.orderId);
    const newMsg: ChatMessage = {
      id: `chat_${nowMs}_${secureRandomHex(3)}`,
      orderId: cleanOrderId,
      senderId,
      senderName,
      senderRole: currentRole,
      recipientId: params.recipientId,
      recipientName: params.recipientName,
      recipientRole: params.recipientRole,
      text: cleanText,
      timestamp: new Date(nowMs).toISOString(),
      createdAtMs: nowMs,
      isRead: false,
      quickTag: params.quickTag,
      deliveryState: 'sending',
    };

    setChatMessages((prev) => [...prev, newMsg]);
    await persistChatMessage(newMsg);
  }, [
    userProfile?.uid,
    userProfile?.fullName,
    currentRole,
    merchantSettings.storeName,
    courierSettings.fullName,
    normalizeChatOrderId,
    persistChatMessage,
  ]);

  const retryChatMessage = React.useCallback(async (messageId: string) => {
    const target = chatMessagesRef.current.find((m) => m.id === messageId);
    if (!target) return;

    setChatMessages((prev) =>
      prev.map((m) => (m.id === messageId ? { ...m, deliveryState: 'sending' } : m))
    );
    await persistChatMessage({ ...target, deliveryState: 'sending' });
  }, [persistChatMessage]);

  // Real-time Firestore listener for verified user conversations & messages
  useEffect(() => {
    const currentUid = firebaseUser?.uid;
    if (!currentUid || !firebaseUser?.emailVerified) {
      return;
    }

    let isDisposed = false;
    let activeConvUnsub: (() => void) | null = null;
    const msgUnsubs = new Map<string, () => void>();

    const cleanupMessageListeners = () => {
      for (const unsub of msgUnsubs.values()) {
        unsub();
      }
      msgUnsubs.clear();
    };

    const subscribeConversations = (withOrdering: boolean) => {
      if (activeConvUnsub) {
        activeConvUnsub();
        activeConvUnsub = null;
      }

      const convQuery = withOrdering
        ? query(
            collection(db, 'conversations'),
            where('participantIds', 'array-contains', currentUid),
            orderBy('updatedAt', 'desc'),
            limit(40)
          )
        : query(
            collection(db, 'conversations'),
            where('participantIds', 'array-contains', currentUid),
            limit(40)
          );

      activeConvUnsub = onSnapshot(
        convQuery,
        (convSnap) => {
          if (isDisposed) return;
          const activeConvIds = new Set<string>();
          convSnap.docs.forEach((convDoc) => {
            const convId = convDoc.id;
            const convData = convDoc.data() || {};
            activeConvIds.add(convId);

            if (!msgUnsubs.has(convId)) {
              const participants: string[] = Array.isArray(convData.participantIds) ? convData.participantIds : [];
              const rawOrderId =
                typeof convData.orderId === 'string' && convData.orderId.trim()
                  ? convData.orderId.trim()
                  : convId.startsWith('order_')
                  ? convId.slice('order_'.length)
                  : undefined;
              const orderIdStr = normalizeChatOrderId(rawOrderId);

              const msgsQuery = query(
                collection(db, 'conversations', convId, 'messages'),
                orderBy('createdAt', 'desc'),
                limit(100)
              );
              const unsubMsgs = onSnapshot(
                msgsQuery,
                (msgSnap) => {
                  const linkedOrder = orderIdStr
                    ? deliveriesRef.current.find(
                        (d) =>
                          d.id === orderIdStr ||
                          d.id.replace(/^#/, '') === orderIdStr.replace(/^#/, '')
                      )
                    : undefined;

                  const remoteMessages: ChatMessage[] = [...msgSnap.docs].reverse().map((mDoc) => {
                    const m = mDoc.data() || {};
                    const senderId = String(m.senderId || '');
                    const senderRole: UserRole =
                      m.senderRole === 'livreur' || m.senderRole === 'admin' || m.senderRole === 'client'
                        ? m.senderRole
                        : 'vendeur';
                    const otherUid =
                      participants.find((p) => p !== senderId) ||
                      (senderId !== currentUid ? currentUid : '');
                    const recipientRole: UserRole = senderRole === 'vendeur' ? 'livreur' : 'vendeur';
                    const recipientName =
                      senderRole === 'vendeur'
                        ? linkedOrder?.courier?.name || 'Livreur Partenaire'
                        : linkedOrder?.merchantStoreName || linkedOrder?.pickupLocation?.name || 'Boutique Vendeur';
                    const createdAtNum = typeof m.createdAt === 'number' ? m.createdAt : undefined;

                    return {
                      id: String(m.id || mDoc.id),
                      orderId: linkedOrder?.id || orderIdStr,
                      senderId,
                      senderName: String(m.senderName || 'Utilisateur LivraLink'),
                      senderRole,
                      recipientId: otherUid,
                      recipientName,
                      recipientRole,
                      text: String(m.text || ''),
                      createdAtMs: createdAtNum,
                      timestamp:
                        typeof m.timestamp === 'string' && m.timestamp
                          ? m.timestamp
                          : createdAtNum
                          ? new Date(createdAtNum).toISOString()
                          : new Date().toISOString(),
                      isRead: Boolean(m.isRead ?? m.read ?? false),
                      deliveryState: 'sent',
                    };
                  });

                  setChatMessages((prev) => {
                    const byId = new Map<string, ChatMessage>();
                    prev.forEach((existing) => byId.set(existing.id, existing));
                    remoteMessages.forEach((rm) => {
                      const existing = byId.get(rm.id);
                      byId.set(
                        rm.id,
                        existing
                          ? {
                              ...existing,
                              ...rm,
                              recipientName: existing.recipientName || rm.recipientName,
                              deliveryState: 'sent',
                            }
                          : rm
                      );
                    });
                    return Array.from(byId.values()).sort((a, b) => {
                      const ta = a.createdAtMs ?? new Date(a.timestamp).getTime();
                      const tb = b.createdAtMs ?? new Date(b.timestamp).getTime();
                      return ta - tb;
                    });
                  });
                },
                (err) => {
                  console.warn(`Notice écoute messages (${convId}):`, err?.message || err);
                }
              );
              msgUnsubs.set(convId, unsubMsgs);
            }
          });

          for (const [cid, unsub] of msgUnsubs.entries()) {
            if (!activeConvIds.has(cid)) {
              unsub();
              msgUnsubs.delete(cid);
            }
          }
        },
        (err) => {
          if (withOrdering && err?.code === 'failed-precondition') {
            console.warn('Index Firestore conversations en attente, bascule sur requête simple.');
            subscribeConversations(false);
            return;
          }
          console.warn('Notice écoute conversations Firestore:', err?.message || err);
        }
      );
    };

    subscribeConversations(true);

    return () => {
      isDisposed = true;
      if (activeConvUnsub) activeConvUnsub();
      cleanupMessageListeners();
    };
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, normalizeChatOrderId]);

  const markChatAsRead = React.useCallback((conversationKey: string) => {
    const currentUid = auth.currentUser?.uid || userProfile?.uid;
    const normKey = conversationKey.startsWith('order_')
      ? `order_${normalizeChatOrderId(conversationKey.slice('order_'.length)) || conversationKey.slice('order_'.length)}`
      : conversationKey;

    let hadUnreadIncoming = false;
    setChatMessages((prev) => {
      let changed = false;
      const updated = prev.map((msg) => {
        const msgKey = msg.orderId
          ? `order_${normalizeChatOrderId(msg.orderId) || msg.orderId}`
          : `direct_${msg.senderId}`;
        const isIncoming = !currentUid || msg.senderId !== currentUid;
        if (msgKey === normKey && isIncoming && !msg.isRead) {
          changed = true;
          hadUnreadIncoming = true;
          return { ...msg, isRead: true };
        }
        return msg;
      });
      return changed ? updated : prev;
    });

    if (hadUnreadIncoming && auth.currentUser) {
      let convId = '';
      if (normKey.startsWith('order_')) {
        const cleanOrder = normKey.slice('order_'.length).replace(/[^a-zA-Z0-9_-]/g, '');
        if (cleanOrder) convId = `order_${cleanOrder}`;
      } else if (normKey.startsWith('direct_') && currentUid) {
        const otherUid = normKey.slice('direct_'.length).replace(/[^a-zA-Z0-9_-]/g, '');
        if (otherUid) {
          convId = `direct_${[currentUid, otherUid].sort().join('_')}`;
        }
      }

      if (convId) {
        const now = Date.now();
        const lastSynced = lastReadSyncedRef.current[convId] || 0;
        if (now - lastSynced > 4000) {
          lastReadSyncedRef.current[convId] = now;
          void authorizedGetIdToken().then((idToken) => {
            if (!idToken) return;
            return fetch(`/api/conversations/${encodeURIComponent(convId)}/read`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${idToken}` },
            }).catch(() => {});
          });
        }
      }
    }
  }, [authorizedGetIdToken, normalizeChatOrderId, userProfile?.uid]);

  const [isChatModalOpen, setIsChatModalOpen] = useState(false);
  const [chatModalOrder, setChatModalOrder] = useState<DeliveryOrder | null>(null);
  const [chatActiveTarget, setChatActiveTarget] = useState<{
    orderId?: string;
    contactId?: string;
    contactName?: string;
    contactRole?: UserRole;
  } | null>(null);

  const openChatModal = (order?: DeliveryOrder | null) => {
    setChatModalOrder(order || null);
    setIsChatModalOpen(true);
  };
  const closeChatModal = () => {
    setIsChatModalOpen(false);
    setChatModalOrder(null);
  };

  // Theme Selector State (light | dark | system) + Automatic OS System Theme Detection
  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => readSavedThemeMode());
  const [systemTheme, setSystemTheme] = useState<ResolvedTheme>(() => getSystemThemePreference());

  const resolvedTheme: ResolvedTheme = resolveTheme(themeMode, systemTheme);
  const isDarkMode = resolvedTheme === 'dark';

  const themeModeRef = React.useRef<ThemeMode>(themeMode);
  themeModeRef.current = themeMode;

  // Listen to OS/browser prefers-color-scheme changes in real time & sync across tabs
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const currentSystemTheme = getSystemThemePreference();
    setSystemTheme(currentSystemTheme);

    const unsubscribeMedia = subscribeToSystemThemeChange((nextSystemTheme) => {
      setSystemTheme(nextSystemTheme);
      if (themeModeRef.current === 'system') {
        showToastRef.current(
          nextSystemTheme === 'dark'
            ? 'Thème système appliqué : Mode Sombre'
            : 'Thème système appliqué : Mode Clair',
          'info'
        );
      }
    });

    const handleStorageSync = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const nextMode = event.newValue;
      if (nextMode === 'light' || nextMode === 'dark' || nextMode === 'system') {
        setThemeModeState(nextMode);
      } else if (nextMode === null) {
        setThemeModeState('system');
      }
    };

    window.addEventListener('storage', handleStorageSync);
    return () => {
      unsubscribeMedia();
      window.removeEventListener('storage', handleStorageSync);
    };
  }, []);

  // Apply resolved theme ('dark' | 'light') to document, meta theme-color, and persist choice
  useEffect(() => {
    try {
      applyThemeToDocument(resolvedTheme);
      localStorage.setItem(LEGACY_DARK_STORAGE_KEY, String(isDarkMode));
      localStorage.setItem(THEME_STORAGE_KEY, themeMode);
    } catch (e) {
      console.warn('Erreur mise à jour mode sombre:', e);
    }
  }, [resolvedTheme, isDarkMode, themeMode]);

  const setThemeMode = (mode: ThemeMode) => {
    setThemeModeState(mode);
    const nextSystemTheme = getSystemThemePreference();
    setSystemTheme(nextSystemTheme);
    const nextResolved = resolveTheme(mode, nextSystemTheme);

    const labels: Record<ThemeMode, string> = {
      light: 'Mode Clair activé',
      dark: 'Mode Sombre activé',
      system:
        nextResolved === 'dark'
          ? 'Thème Système (Sombre) appliqué'
          : 'Thème Système (Clair) appliqué',
    };
    showToast(labels[mode], 'info');
  };

  const toggleDarkMode = () => {
    setThemeMode(isDarkMode ? 'light' : 'dark');
  };

  const setIsDarkMode = (dark: boolean) => {
    setThemeMode(dark ? 'dark' : 'light');
  };

  // Geolocation state (persistent in localStorage)
  const [detectedLocation, setDetectedLocation] = useState<DetectedUserLocation | null>(() => {
    try {
      const saved = localStorage.getItem('livralink_user_detected_location');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  const detectAndSaveLocation = async (
    userId?: string,
    customProfile?: UserProfile | null
  ): Promise<DetectedUserLocation> => {
    const targetUid = userId || userProfile?.uid || firebaseUser?.uid;
    const targetProfile = customProfile || userProfile;
    const detected = await detectAndSaveUserLocation(targetUid, targetProfile);
    setDetectedLocation(detected);

    if (targetProfile) {
      setUserProfile((prev) =>
        prev
          ? {
              ...prev,
              gpsCoordinates: detected.gpsCoordinates,
              locationCommune: detected.commune,
              locationAddress: detected.address,
              locationLat: detected.lat,
              locationLng: detected.lng,
              locationUpdatedAt: detected.detectedAt,
            }
          : null
      );
    }

    setMerchantSettings((prev) => ({
      ...prev,
      storeCommune: detected.commune || prev.storeCommune,
      defaultPickupAddress: detected.address || prev.defaultPickupAddress,
      storeCoordinates: [detected.lat, detected.lng],
    }));

    setCourierSettings((prev) => ({
      ...prev,
      parkingBaseAddress: detected.commune || prev.parkingBaseAddress,
      gpsCoordinates: detected.gpsCoordinates,
    }));

    showToast(`Position détectée et enregistrée : ${detected.commune} (${detected.gpsCoordinates})`, 'success');
    return detected;
  };

  // Admin Active Tab state
  const [adminActiveTab, setAdminActiveTab] = useState<AdminTab>('overview');

  // Platform Feature Flags (Directeur des Fonctionnalités)
  const [featureFlags, setFeatureFlags] = useState<PlatformFeatureFlags>(() => {
    try {
      const saved = localStorage.getItem('livralink_feature_flags');
      if (saved) {
        return { ...DEFAULT_PLATFORM_FEATURE_FLAGS, ...JSON.parse(saved) };
      }
    } catch {}
    return DEFAULT_PLATFORM_FEATURE_FLAGS;
  });

  useEffect(() => {
    try {
      localStorage.setItem('livralink_feature_flags', JSON.stringify(featureFlags));
    } catch {}
  }, [featureFlags]);

  // Public safe config on initial mount (contacts, general, featureFlags, pricing)
  useEffect(() => {
    let cancelled = false;
    fetch('/api/public/config')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.success || !data.config) return;
        const c = data.config;
        setPlatformConfig((prev) => ({
          ...prev,
          ...(typeof data.updatedAt === 'string' && data.updatedAt ? { updatedAt: data.updatedAt } : {}),
          general: { ...prev.general, ...(c.general || {}) },
          contacts: { ...prev.contacts, ...(c.contacts || {}) },
          emails: { ...prev.emails, ...(c.emails || {}) },
          pricing: normalizePricingConfig({ ...prev.pricing, ...(c.pricing || {}) }),
          commissions: { ...prev.commissions, ...(c.commissions || {}) },
          featureFlags: { ...prev.featureFlags, ...(c.featureFlags || {}) },
        }));
        if (c.pricing) {
          setPricingRulesState((prev) => ({
            ...prev,
            baseDistanceKm: c.pricing.baseDistanceKm ?? prev.baseDistanceKm,
            baseFeeFCFA: c.pricing.baseFeeFCFA ?? prev.baseFeeFCFA,
            extraPerKmFCFA: c.pricing.pricePerKmFCFA ?? c.pricing.extraPerKmFCFA ?? prev.extraPerKmFCFA,
            fragileSurchargeFCFA: c.pricing.fragileSurchargeFCFA ?? prev.fragileSurchargeFCFA,
            commissionRatePercent: c.pricing.commissionRatePercent ?? prev.commissionRatePercent,
          }));
        }
        if (c.featureFlags) {
          setFeatureFlags((prev) => ({ ...prev, ...c.featureFlags }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const activeUser = auth.currentUser;
    if (!activeUser) return;
    let cancelled = false;
    activeUser.getIdToken()
      .then((token) =>
        fetch('/api/platform/config', {
          headers: { Authorization: `Bearer ${token}` },
        })
      )
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.success) return;
        if (data.bundle) {
          setPlatformConfig((prev) => ({
            ...prev,
            ...data.bundle,
            pricing: normalizePricingConfig({ ...prev.pricing, ...(data.bundle.pricing || {}) }),
          }));
        }
        if (data.pricingRules) {
          setPricingRulesState((prev) => ({ ...prev, ...data.pricingRules }));
        }
        if (data.featureFlags) {
          setFeatureFlags((prev) => ({ ...prev, ...data.featureFlags }));
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [firebaseUser?.uid]);

  const computeQuotePreview = React.useCallback(
    (input: {
      distanceKm: number;
      isFragile?: boolean;
      itemWeightKg?: number;
      deliveryType?: 'standard' | 'express' | 'urgent';
      vehicleCategory?: 'moto' | 'tricycle' | 'voiture' | 'camionnette';
      promoCode?: string;
      isPeakPeriod?: boolean;
    }): DeliveryPricingSnapshot => {
      return calculateDynamicDeliveryQuote(
        {
          ...input,
          allowPromotions: featureFlags.allowPromotions !== false,
          source: 'client_preview',
          configVersionUpdatedAt: platformConfig.updatedAt,
        },
        platformConfig.pricing
      );
    },
    [platformConfig.pricing, platformConfig.updatedAt, featureFlags.allowPromotions]
  );

  const updateFeatureFlag = <K extends keyof PlatformFeatureFlags>(key: K, value: PlatformFeatureFlags[K]) => {
    setFeatureFlags((prev) => {
      const updated = { ...prev, [key]: value };
      if (isAdminAuthenticated) {
        void persistPlatformConfigToServer({ featureFlags: updated });
      }
      return updated;
    });
    addAuditLog('system', `Modification Fonctionnalité [${String(key)}]`, `Nouvelle valeur appliquée par le directeur admin : ${JSON.stringify(value)}`);
    showToast(`Fonctionnalité "${String(key)}" mise à jour.`, 'info');
  };

  const resetFeatureFlagsToDefault = () => {
    setFeatureFlags(DEFAULT_PLATFORM_FEATURE_FLAGS);
    if (isAdminAuthenticated) {
      void persistPlatformConfigToServer({ featureFlags: DEFAULT_PLATFORM_FEATURE_FLAGS });
    }
    addAuditLog('system', `Réinitialisation des Fonctionnalités`, `Toutes les options réinitialisées par le directeur admin`);
    showToast(`Fonctionnalités réinitialisées aux valeurs standard.`, 'success');
  };

  // Director Mode (Prise de Contrôle Absolue des Pages Vendeurs et Livreurs — exclusivement Super-Admin authentifié)
  const [isDirectorModeActive, setIsDirectorModeActive] = useState<boolean>(false);
  const [directorTargetId, setDirectorTargetId] = useState<string | null>(null);
  const [directorTargetName, setDirectorTargetName] = useState<string | null>(null);

  const impersonateMerchant = (merchantId: string) => {
    if (!isAdminAuthenticated) {
      showToast('Accès réservé exclusivement au Super-Admin authentifié.', 'error');
      return;
    }
    const merchant = merchants.find(m => m.id === merchantId) || merchants[0];
    if (!merchant) return;

    setMerchantSettings((prev) => ({
      ...prev,
      storeName: merchant.storeName,
      managerName: merchant.managerName,
      phone: merchant.phone,
      email: merchant.email,
      storeCommune: merchant.commune,
      defaultPickupAddress: merchant.address,
    }));

    setIsDirectorModeActive(true);
    setDirectorTargetId(merchant.id);
    setDirectorTargetName(merchant.storeName);
    setDeliveries((prev) => prev.filter((d) => isOrderOwnedByVendor(d, merchant.id)));
    setSelectedDelivery((prev) => (prev && isOrderOwnedByVendor(prev, merchant.id) ? prev : null));
    React.startTransition(() => {
      setCurrentRole('vendeur');
      setCurrentViewState('vendeur_dashboard');
    });
    syncBrowserUrlForView('vendeur_dashboard', false);
    void fetchDeliveries(merchant.id);
    addAuditLog('system', `Prise de contrôle Directeur : ${merchant.storeName}`, `L'administrateur supervise directement l'espace de la boutique ${merchant.storeName} (${merchant.id})`);
    showToast(`Mode Directeur Admin activé : Vous pilotez la boutique "${merchant.storeName}".`, 'success');
  };

  const impersonateCourier = (courierId: string) => {
    if (!isAdminAuthenticated) {
      showToast('Accès réservé exclusivement au Super-Admin authentifié.', 'error');
      return;
    }
    const courier = couriers.find(c => c.id === courierId) || couriers[0];
    if (!courier) return;

    setSelectedCourier(courier);
    setCourierSettings((prev) => ({
      ...prev,
      fullName: courier.name,
      phone: courier.phone,
      email: courier.email || prev.email,
      parkingBaseAddress: courier.zone,
      vehicleType: courier.vehicle,
      vehiclePlate: courier.vehiclePlate || prev.vehiclePlate || '',
    }));

    setIsDirectorModeActive(true);
    setDirectorTargetId(courier.id);
    setDirectorTargetName(courier.name);
    React.startTransition(() => {
      setCurrentRole('livreur');
      setCurrentViewState('livreur_dashboard');
    });
    syncBrowserUrlForView('livreur_dashboard', false);
    addAuditLog('system', `Prise de contrôle Directeur : ${courier.name}`, `L'administrateur supervise directement le compte du livreur ${courier.name} (${courier.id})`);
    showToast(`Mode Directeur Admin activé : Vous pilotez le livreur "${courier.name}".`, 'success');
  };

  const exitDirectorMode = () => {
    setIsDirectorModeActive(false);
    setDirectorTargetId(null);
    setDirectorTargetName(null);
    React.startTransition(() => {
      setCurrentRole('admin');
      setCurrentViewState('admin_console');
    });
    syncBrowserUrlForView('admin_console', false);
    void refreshAdminData(true);
    showToast(`Retour à la Console Administrateur.`, 'info');
  };

  // Authorized Admin Emails Whitelist (Primary: Pamphile.gbede@gmail.com)
  const [authorizedAdminEmails, setAuthorizedAdminEmails] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem('livralink_authorized_admin_emails');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed) && parsed.length > 0) {
          // Always ensure master email is included
          if (!parsed.map((e: string) => e.toLowerCase()).includes('pamphile.gbede@gmail.com')) {
            parsed.unshift('pamphile.gbede@gmail.com');
          }
          return parsed;
        }
      }
    } catch {}
    return ['pamphile.gbede@gmail.com'];
  });

  useEffect(() => {
    localStorage.setItem('livralink_authorized_admin_emails', JSON.stringify(authorizedAdminEmails));
  }, [authorizedAdminEmails]);

  // Admin Google Security Session State (Must authenticate via Google to unlock)
  const [isAdminSessionUnlocked, setIsAdminSessionUnlocked] = useState<boolean>(false);

  const isEmailAuthorizedAdmin = (email: string): boolean => {
    if (!email) return false;
    const clean = email.toLowerCase().trim();
    return authorizedAdminEmails.some((authMail) => authMail.toLowerCase().trim() === clean);
  };

  const isUserMasterAdmin = Boolean(
    firebaseUser &&
    isVerifiedMasterAdminEmail(firebaseUser.email || userProfile?.email, Boolean(firebaseUser.emailVerified || isEmailVerified))
  );

  const isAdminAuthenticated = Boolean(
    firebaseUser &&
    (firebaseUser.emailVerified || isEmailVerified) &&
    (isUserMasterAdmin || (isAdminSessionUnlocked && userProfile?.role === 'admin' && isEmailAuthorizedAdmin(firebaseUser.email || userProfile?.email || '')))
  );

  // Fetch RBAC role & permissions for authenticated admins
  useEffect(() => {
    const activeUser = auth.currentUser;
    if (!activeUser || !firebaseUser?.emailVerified) {
      setAdminRoleId(null);
      setAdminPermissions([]);
      setIsSuperAdminMaster(false);
      return;
    }
    let cancelled = false;
    activeUser.getIdToken()
      .then((token) =>
        fetch('/api/admin/rbac/me', {
          headers: { Authorization: `Bearer ${token}` },
        })
      )
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (cancelled || !data?.success) return;
        setAdminRoleId(data.roleId || null);
        setAdminPermissions(Array.isArray(data.permissions) ? data.permissions : []);
        setIsSuperAdminMaster(Boolean(data.isSuperAdmin));
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, isAdminAuthenticated]);

  const addAuthorizedAdminEmail = (newEmail: string): { success: boolean; message: string } => {
    if (!isAdminAuthenticated) {
      return { success: false, message: 'Action réservée au Super-Admin authentifié.' };
    }
    const clean = newEmail.toLowerCase().trim();
    if (!clean || !clean.includes('@')) {
      return { success: false, message: 'Adresse email invalide.' };
    }
    if (authorizedAdminEmails.some((e) => e.toLowerCase() === clean)) {
      return { success: false, message: 'Cette adresse est déjà présente dans la whitelist.' };
    }
    const updated = [...authorizedAdminEmails, clean];
    setAuthorizedAdminEmails(updated);
    addAuditLog('security', 'Ajout Whitelist Admin', `Ajout de l'adresse Google autorisée : ${clean}`);
    showToast(`Email ${clean} ajouté à la whitelist administrateur`, 'success');
    return { success: true, message: `Email ${clean} autorisé avec succès.` };
  };

  const removeAuthorizedAdminEmail = (emailToRemove: string): { success: boolean; message: string } => {
    if (!isAdminAuthenticated) {
      return { success: false, message: 'Action réservée au Super-Admin authentifié.' };
    }
    const clean = emailToRemove.toLowerCase().trim();
    if (clean === 'pamphile.gbede@gmail.com') {
      return { success: false, message: 'Impossible de supprimer le Super-Admin principal (Pamphile.gbede@gmail.com).' };
    }
    const updated = authorizedAdminEmails.filter((e) => e.toLowerCase() !== clean);
    setAuthorizedAdminEmails(updated);
    addAuditLog('security', 'Suppression Whitelist Admin', `Révocation de l'accès pour : ${clean}`);
    showToast(`Accès administrateur révoqué pour ${clean}`, 'info');
    return { success: true, message: `Accès révoqué pour ${clean}.` };
  };

  const adminLoginWithGoogle = (email: string, name?: string): { success: boolean; message?: string; error?: string } => {
    const currentAuthUser = auth.currentUser;
    const clean = (currentAuthUser?.email || email || '').toLowerCase().trim();
    if (!currentAuthUser || !currentAuthUser.emailVerified || !clean || !isEmailAuthorizedAdmin(clean)) {
      setIsAdminSessionUnlocked(false);
      addAuditLog('security', 'Accès Admin Refusé (403)', `Tentative d'accès non autorisée avec le compte Google : ${clean || 'inconnu'}`);
      return {
        success: false,
        error: `Accès refusé. Authentification Google Firebase vérifiée requise avec un compte Super-Admin whitelisté.`
      };
    }

    const adminName = name || currentAuthUser.displayName || clean.split('@')[0];
    const profile: UserProfile = {
      uid: currentAuthUser.uid,
      email: clean,
      fullName: adminName,
      phone: currentAuthUser.phoneNumber || '',
      role: 'admin',
      createdAt: new Date().toISOString()
    };

    setIsAdminSessionUnlocked(true);
    setUserProfile(profile);
    setCurrentRole('admin');
    setCurrentView('admin_console');
    addAuditLog('security', 'Connexion Admin Réussie', `Super-Admin authentifié avec Google : ${clean}`);
    showToast(`Bienvenue Super-Admin ${adminName} ! Accès autorisé.`, 'success');
    return { success: true, message: `Bienvenue ${adminName}` };
  };

  const adminLogout = async () => {
    clearAllSessionCaches();
    lastAuthUidRef.current = null;
    setIsAdminSessionUnlocked(false);
    setIsDirectorModeActive(false);
    setDirectorTargetId(null);
    setDirectorTargetName(null);
    setDeliveryDraft(null);
    setPriorityMissionAlert(null);
    setAdminSyncWarnings([]);
    setDeliveries([]);
    setCouriers([]);
    setMerchants([]);
    setKycRequests([]);
    setNotifications([]);
    setPrivateOtps({});
    setChatMessages([]);
    setSelectedDelivery(null);
    setViewHistory([]);
    React.startTransition(() => {
      setUserProfile(null);
      setFirebaseUser(null);
      setCurrentRole('vendeur');
      setCurrentViewState('landing');
    });
    syncBrowserUrlForView('landing', true);
    await logoutUser();
    addAuditLog('security', 'Déconnexion Admin', `Déconnexion de la session administrateur`);
    showToast('Session administrateur fermée en toute sécurité.', 'info');
  };

  const verifyAdminPassword = (_password: string): boolean => {
    return false;
  };

  const changeAdminPassword = (_oldPassword: string, _newPassword: string): { success: boolean; message: string } => {
    return {
      success: false,
      message: 'La console administrateur utilise exclusivement l\'authentification Google Firebase vérifiée.'
    };
  };

  const openGoogleModal = (_role?: 'vendeur' | 'livreur' | 'admin') => {
    setIsGoogleModalOpen(false);
  };

  const closeGoogleModal = () => {
    setIsGoogleModalOpen(false);
  };

  const [isTestModalOpen, setIsTestModalOpen] = useState(false);
  const openTestModal = () => setIsTestModalOpen(true);
  const closeTestModal = () => setIsTestModalOpen(false);

  // Listen to real Firebase Auth state changes
  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      const nextUid = user?.uid || null;
      if (lastAuthUidRef.current !== nextUid) {
        // Strict cross-account memory & cache purge on any account change
        lastAuthUidRef.current = nextUid;
        setDeliveries([]);
        setSelectedDelivery(null);
        setDeliveryDraft(null);
        setNotifications([]);
        setPrivateOtps({});
        setChatMessages([]);
        setPriorityMissionAlert(null);
        setIsDirectorModeActive(false);
        setDirectorTargetId(null);
        setDirectorTargetName(null);
        notifiedMissionsRef.current.clear();
        try {
          localStorage.removeItem('livralink_notifications');
        } catch {}
      }

      setFirebaseUser(user);
      setIsEmailVerified(Boolean(user?.emailVerified));
      if (user) {
        try {
          const profile = await getUserProfile(user.uid);
          const userEmail = (user.email || '').toLowerCase().trim();
          const isMaster = isVerifiedMasterAdminEmail(userEmail, user.emailVerified);
          let effectiveProfile: UserProfile;

          const resolveMasterActiveRole = (fallback?: UserRole): UserRole => {
            const activeViewNow = currentViewRef.current;
            if (activeViewNow === 'login_vendeur' || activeViewNow.startsWith('vendeur_')) {
              return 'vendeur';
            }
            if (activeViewNow === 'login_livreur' || activeViewNow.startsWith('livreur_')) {
              return 'livreur';
            }
            if (activeViewNow === 'admin_console') {
              return 'admin';
            }
            if (currentRoleRef.current === 'livreur' || fallback === 'livreur') {
              return 'livreur';
            }
            return 'vendeur';
          };

          const initMerchantSettingsForUser = (prof: UserProfile) => {
            let loadedMerchant: MerchantSettings | null = null;
            try {
              const saved = localStorage.getItem(`livralink_merchant_settings_${user.uid}`);
              if (saved) loadedMerchant = JSON.parse(saved);
            } catch {}
            if (!loadedMerchant) {
              loadedMerchant = createFreshMerchantSettings(prof);
            } else {
              loadedMerchant = {
                ...loadedMerchant,
                preferredCourierId: (prof as any).preferredCourierId ?? loadedMerchant.preferredCourierId,
                preferredCourierName: (prof as any).preferredCourierName ?? loadedMerchant.preferredCourierName,
                dispatchOfferTimeoutSeconds: typeof (prof as any).dispatchOfferTimeoutSeconds === 'number'
                  ? clampOfferTimeoutSeconds((prof as any).dispatchOfferTimeoutSeconds)
                  : clampOfferTimeoutSeconds(loadedMerchant.dispatchOfferTimeoutSeconds ?? DEFAULT_OFFER_TIMEOUT_SECONDS),
              };
            }
            try {
              localStorage.setItem(`livralink_merchant_settings_${user.uid}`, JSON.stringify(loadedMerchant));
            } catch {}
            setMerchantSettings(loadedMerchant);
          };

          const initCourierSettingsForUser = (prof: UserProfile) => {
            const isAccredited = Boolean(prof.isKycVerified || prof.kycStatus === 'valide' || isMaster);
            const authoritativeKycStatus: 'non_soumis' | 'en_attente' | 'valide' | 'refuse' = isAccredited
              ? 'valide'
              : prof.kycStatus || 'non_soumis';
            const serverAvailable = (prof as any).isAvailable !== false && (prof as any).status !== 'hors_ligne';
            let loadedCourier: CourierSettings | null = null;
            try {
              const saved = localStorage.getItem(`livralink_courier_settings_${user.uid}`);
              if (saved) loadedCourier = JSON.parse(saved);
            } catch {}
            if (!loadedCourier) {
              loadedCourier = createFreshCourierSettings({
                ...prof,
                isKycVerified: isAccredited,
              });
            }
            loadedCourier = {
              ...loadedCourier,
              isKycVerified: isAccredited,
              kycStatus: authoritativeKycStatus,
              kycRejectionReason: prof.kycRejectionReason || loadedCourier.kycRejectionReason,
              isAvailable: isAccredited ? (typeof (prof as any).isAvailable === 'boolean' || (prof as any).status ? serverAvailable : loadedCourier.isAvailable) : false,
              acceptsBatchTours: typeof prof.acceptsBatchTours === 'boolean' ? prof.acceptsBatchTours : loadedCourier.acceptsBatchTours,
              maxActiveParcels: typeof prof.maxActiveParcels === 'number' ? prof.maxActiveParcels : loadedCourier.maxActiveParcels,
            };
            try {
              localStorage.setItem(`livralink_courier_settings_${user.uid}`, JSON.stringify(loadedCourier));
            } catch {}
            setCourierSettings(loadedCourier);

            setCouriers((prev) => {
              const matched = prev.find(
                (c) => c.id === user.uid || (c.email && c.email.toLowerCase() === (prof.email || '').toLowerCase())
              );
              if (matched) {
                const updatedMatched: Courier = {
                  ...matched,
                  isKycVerified: isAccredited,
                  status: isAccredited ? (loadedCourier!.isAvailable ? 'en_ligne' : 'hors_ligne') : ('hors_ligne' as const),
                  isAvailable: isAccredited ? loadedCourier!.isAvailable : false,
                  locationLat: typeof prof.locationLat === 'number' ? prof.locationLat : matched.locationLat,
                  locationLng: typeof prof.locationLng === 'number' ? prof.locationLng : matched.locationLng,
                  locationUpdatedAt: prof.locationUpdatedAt || matched.locationUpdatedAt,
                  locationSource: prof.locationSource || matched.locationSource,
                  locationAccuracyMeters: prof.locationAccuracyMeters ?? matched.locationAccuracyMeters,
                };
                setSelectedCourier(updatedMatched);
                return prev.map((c) => (c.id === updatedMatched.id ? updatedMatched : c));
              }
              const freshEntity = createFreshCourierEntity({
                ...prof,
                isKycVerified: isAccredited,
              });
              setSelectedCourier(freshEntity);
              return [freshEntity, ...prev];
            });
          };

          if (profile) {
            effectiveProfile = profile;
            setUserProfile(profile);
            setCurrentRole(isMaster ? resolveMasterActiveRole(profile.role) : profile.role);
            if (profile.role === 'vendeur' || isMaster) {
              initMerchantSettingsForUser(profile);
            }
            if (profile.role === 'livreur' || isMaster) {
              initCourierSettingsForUser(profile);
            }
            if ((profile.role === 'admin' && user.emailVerified) || isMaster) {
              setIsAdminSessionUnlocked(true);
            }
          } else {
            const fallbackRole: UserRole = isMaster
              ? 'admin'
              : (currentRoleRef.current === 'livreur' ? 'livreur' : 'vendeur');
            effectiveProfile = {
              uid: user.uid,
              email: userEmail,
              fullName: user.displayName || userEmail.split('@')[0] || 'Utilisateur',
              phone: user.phoneNumber || '',
              role: fallbackRole,
              storeName: (fallbackRole === 'vendeur' || isMaster) ? (user.displayName || 'Ma Boutique') : undefined,
              vehicleType: (fallbackRole === 'livreur' || isMaster) ? 'Moto 125cc' : undefined,
              createdAt: new Date().toISOString()
            };
            setUserProfile(effectiveProfile);
            setCurrentRole(isMaster ? resolveMasterActiveRole(fallbackRole) : fallbackRole);
            if (fallbackRole === 'vendeur' || isMaster) {
              initMerchantSettingsForUser(effectiveProfile);
            }
            if (fallbackRole === 'livreur' || isMaster) {
              initCourierSettingsForUser(effectiveProfile);
            }
            if (isMaster) {
              setIsAdminSessionUnlocked(true);
            }
          }

          if (isMaster) {
            setIsAdminSessionUnlocked(true);
          }

          if (!user.emailVerified && (isAuthenticatedAppView(currentViewRef.current) || currentViewRef.current === 'verify_email')) {
            React.startTransition(() => {
              setCurrentViewState('verify_email');
            });
            syncBrowserUrlForView('verify_email', true);
          } else if (currentViewRef.current === 'landing') {
            try {
              const rawSaved = sessionStorage.getItem(SESSION_VIEW_KEY);
              if (rawSaved) {
                const parsed = JSON.parse(rawSaved);
                const savedView = parsed?.view as AppView | undefined;
                if (parsed?.uid === user.uid && savedView && isAuthenticatedAppView(savedView)) {
                  if (!user.emailVerified) {
                    React.startTransition(() => {
                      setCurrentViewState('verify_email');
                    });
                    syncBrowserUrlForView('verify_email', true);
                  } else {
                    const canRestoreAdmin = savedView === 'admin_console' && (isMaster || (effectiveProfile.role === 'admin' && user.emailVerified));
                    const canRestoreVendor = savedView.startsWith('vendeur_') && user.emailVerified === true && (effectiveProfile.role === 'vendeur' || isMaster);
                    const canRestoreCourier = savedView.startsWith('livreur_') && user.emailVerified === true && (effectiveProfile.role === 'livreur' || isMaster);
                    if (canRestoreAdmin) {
                      setCurrentRole('admin');
                      React.startTransition(() => {
                        setCurrentViewState('admin_console');
                      });
                      syncBrowserUrlForView('admin_console', true);
                    } else if (canRestoreVendor) {
                      setCurrentRole('vendeur');
                      React.startTransition(() => {
                        setCurrentViewState(savedView);
                      });
                      syncBrowserUrlForView(savedView, true);
                    } else if (canRestoreCourier) {
                      setCurrentRole('livreur');
                      React.startTransition(() => {
                        setCurrentViewState(savedView);
                      });
                      syncBrowserUrlForView(savedView, true);
                    }
                  }
                }
              }
            } catch {}
          }

          detectAndSaveUserLocation(user.uid, profile || effectiveProfile).then((loc) => {
            setDetectedLocation(loc);
          }).catch((locErr) => {
            console.warn('Notice détection position connexion:', locErr);
          });
        } catch (err) {
          console.warn('Erreur chargement profil Firestore:', err);
        }
      } else {
        setIsEmailVerified(false);
        setUserProfile(null);
        setIsAdminSessionUnlocked(false);
        setIsDirectorModeActive(false);
        setDirectorTargetName(null);
        setPriorityMissionAlert(null);
        setAdminSyncWarnings([]);
        setDeliveries([]);
        setCouriers([]);
        setMerchants([]);
        setKycRequests([]);
        setNotifications([]);
        setPrivateOtps({});
        setChatMessages([]);
        setSelectedDelivery(null);
        if (
          (isAuthenticatedAppView(currentViewRef.current) || currentViewRef.current === 'verify_email') &&
          !initialEmailActionRef.current?.isVerifyEmailAction &&
          !initialEmailActionRef.current?.isReturnFromHostedHandler
        ) {
          React.startTransition(() => {
            setCurrentViewState('landing');
          });
          syncBrowserUrlForView('landing', true);
        }
      }
      setIsAuthLoading(false);
    });

    return () => unsubscribe();
  }, []);

  // Process Firebase Auth email verification link (?mode=verifyEmail&oobCode=...) once on mount — works signed in OR signed out
  useEffect(() => {
    if (typeof window === 'undefined' || emailActionProcessedRef.current) return;
    const action = initialEmailActionRef.current;
    if (!action || (!action.isVerifyEmailAction && !action.isReturnFromHostedHandler)) return;
    emailActionProcessedRef.current = true;

    try {
      const cleanUrl = stripEmailActionParamsFromUrl(window.location.href);
      window.history.replaceState({ view: 'verify_email' }, '', cleanUrl);
    } catch {}

    if (action.isVerifyEmailAction && action.oobCode) {
      setCurrentViewState('verify_email');
      setEmailVerificationActionState({
        status: 'verifying',
        message: 'Validation de votre adresse e-mail en cours...',
      });
      void verifyEmailWithActionCode(action.oobCode).then((result) => {
        if (result.ok) {
          if (auth.currentUser) {
            setIsEmailVerified(Boolean(auth.currentUser.emailVerified));
            setFirebaseUser(auth.currentUser);
          }
          setEmailVerificationActionState({
            status: 'success',
            message: result.message,
            signedIn: Boolean(auth.currentUser || result.signedIn),
          });
          showToastRef.current('Adresse e-mail confirmée avec succès.', 'success');
        } else {
          setEmailVerificationActionState({
            status: 'error',
            code: result.code,
            message: result.message,
            signedIn: Boolean(auth.currentUser || result.signedIn),
          });
          showToastRef.current(result.message, 'error');
        }
      });
    } else if (action.isReturnFromHostedHandler) {
      void refreshEmailVerification().then((verified) => {
        if (verified) {
          setEmailVerificationActionState({
            status: 'success',
            message: 'Votre adresse e-mail est confirmée avec succès.',
            signedIn: Boolean(auth.currentUser),
          });
          showToastRef.current('Adresse e-mail confirmée avec succès.', 'success');
        }
      });
    }
  }, [refreshEmailVerification]);

  // Auto-check email verification when user switches back to tab after clicking confirmation link
  useEffect(() => {
    if (typeof window === 'undefined' || !firebaseUser || isEmailVerified) return;
    let lastCheckedAt = 0;
    const checkOnReturn = () => {
      if (document.visibilityState === 'hidden') return;
      const now = Date.now();
      if (now - lastCheckedAt < 3000) return;
      lastCheckedAt = now;
      void refreshEmailVerification();
    };
    window.addEventListener('focus', checkOnReturn);
    document.addEventListener('visibilitychange', checkOnReturn);
    return () => {
      window.removeEventListener('focus', checkOnReturn);
      document.removeEventListener('visibilitychange', checkOnReturn);
    };
  }, [firebaseUser?.uid, isEmailVerified, refreshEmailVerification]);

  // Urgent timer decrement for courier simulation
  useEffect(() => {
    if (isUrgentOfferOpen && urgentOfferTimer > 0) {
      const timer = setInterval(() => {
        setUrgentOfferTimer((prev) => (prev > 1 ? prev - 1 : 0));
      }, 1000);
      return () => clearInterval(timer);
    }
  }, [isUrgentOfferOpen, urgentOfferTimer]);

  // Track current role, view, and user state with refs for real-time listeners
  const currentRoleRef = React.useRef(currentRole);
  const currentViewRef = React.useRef(currentView);
  const firebaseUserRef = React.useRef(firebaseUser);
  const userProfileRef = React.useRef(userProfile);

  useEffect(() => {
    currentRoleRef.current = currentRole;
    currentViewRef.current = currentView;
    firebaseUserRef.current = firebaseUser;
    userProfileRef.current = userProfile;
  }, [currentRole, currentView, firebaseUser, userProfile]);

  // Dismiss priority mission alert automatically if user is not logged in as courier or leaves courier space
  useEffect(() => {
    const isCourierActive =
      (currentRole === 'livreur' || userProfile?.role === 'livreur' || isUserMasterAdmin) &&
      currentView.startsWith('livreur_') &&
      firebaseUser != null &&
      userProfile != null;

    if (!isCourierActive) {
      setPriorityMissionAlert(null);
    }
  }, [currentRole, currentView, firebaseUser, userProfile, isUserMasterAdmin]);

  // Explicit Firestore delivery retrieval strictly scoped by where('merchantId', '==', vendorUid) for vendors
  const fetchDeliveries = React.useCallback(async (vendorUidOverride?: string): Promise<DeliveryOrder[]> => {
    const activeAuthUser = auth.currentUser || firebaseUserRef.current;
    const activeProfile = userProfileRef.current;
    if (!activeAuthUser) {
      setDeliveries([]);
      return [];
    }

    const isMasterAccount = isVerifiedMasterAdminEmail(
      activeAuthUser.email || activeProfile?.email,
      activeAuthUser.emailVerified
    );
    const isVendorDirectorScope = Boolean(
      isDirectorModeActive && isAdminAuthenticated && currentRoleRef.current === 'vendeur' && (vendorUidOverride || directorTargetId)
    );
    const resolvedVendorUid = vendorUidOverride
      || (isVendorDirectorScope ? directorTargetId : null)
      || (!isMasterAccount && activeProfile?.role === 'vendeur' ? (activeProfile.uid || activeAuthUser.uid) : null);

    if (resolvedVendorUid && ((!isMasterAccount && activeProfile?.role === 'vendeur') || isVendorDirectorScope || Boolean(vendorUidOverride))) {
      try {
        const deliveriesQuery = query(
          collection(db, 'deliveries'),
          where('merchantId', '==', resolvedVendorUid),
          limit(150)
        );
        const missionsQuery = query(
          collection(db, 'priority_missions'),
          where('merchantId', '==', resolvedVendorUid),
          limit(150)
        );

        const [deliveriesSnap, missionsSnap] = await Promise.all([
          getDocs(deliveriesQuery),
          getDocs(missionsQuery),
        ]);

        const byNormId = new Map<string, DeliveryOrder>();
        const nowMs = Date.now();
        deliveriesRef.current.forEach((d) => {
          if (isOrderOwnedByVendor(d, resolvedVendorUid)) {
            const createdMs = parseOrderTimeMs(d.createdAt);
            if (createdMs > 0 && nowMs - createdMs < 15000) {
              byNormId.set(d.id.replace(/^#/, ''), d);
            }
          }
        });

        missionsSnap.docs.forEach((docSnap) => {
          const mapped = mapPriorityMissionToOrder(docSnap.data(), docSnap.id);
          if (isOrderOwnedByVendor(mapped, resolvedVendorUid)) {
            const norm = mapped.id.replace(/^#/, '');
            if (norm) byNormId.set(norm, mergeDeliveryRecords(byNormId.get(norm), mapped));
          }
        });

        deliveriesSnap.docs.forEach((docSnap) => {
          const mapped = mapFirestoreDeliveryToOrder(docSnap.data(), docSnap.id);
          if (isOrderOwnedByVendor(mapped, resolvedVendorUid)) {
            const norm = mapped.id.replace(/^#/, '');
            byNormId.set(norm, mergeDeliveryRecords(byNormId.get(norm), mapped));
          }
        });

        const scopedList = Array.from(byNormId.values()).sort(
          (a, b) => parseOrderTimeMs(b.createdAt) - parseOrderTimeMs(a.createdAt)
        );
        setDeliveries(scopedList);
        return scopedList;
      } catch (err: any) {
        if (err?.code === 'permission-denied' && activeAuthUser.emailVerified) {
          handleFirestoreError(err, OperationType.LIST, 'deliveries');
        }
        console.warn('Erreur récupération livraisons vendeur:', err?.message || err);
        return [];
      }
    }

    if (!isMasterAccount && activeProfile?.role === 'livreur') {
      if (activeProfile.isKycVerified !== true && activeProfile.kycStatus !== 'valide') {
        setDeliveries([]);
        return [];
      }
      try {
        const qTargeted = query(collection(db, 'deliveries'), where('targetCourierId', '==', activeAuthUser.uid), limit(120));
        const qOpen = query(
          collection(db, 'deliveries'),
          where('status', '==', 'en_attente'),
          where('targetCourierId', '==', null),
          limit(120)
        );
        const qMine = query(collection(db, 'deliveries'), where('courierId', '==', activeAuthUser.uid), limit(120));
        const [targetedSnap, openSnap, mineSnap] = await Promise.all([
          getDocs(qTargeted),
          getDocs(qOpen).catch(() => ({ docs: [] as any[] })),
          getDocs(qMine),
        ]);
        const merged = new Map<string, DeliveryOrder>();
        const canAcceptOpenDoc = (mapped: DeliveryOrder) =>
          mapped.status === 'en_attente' &&
          !mapped.courierId &&
          !mapped.courier &&
          (!mapped.targetCourierId || mapped.targetCourierId === activeAuthUser.uid) &&
          !(Array.isArray(mapped.rejectedCourierIds) && mapped.rejectedCourierIds.includes(activeAuthUser.uid));

        targetedSnap.docs.forEach((d) => {
          const mapped = mapFirestoreDeliveryToOrder(d.data(), d.id);
          if (mapped.status === 'en_attente' && mapped.targetCourierId === activeAuthUser.uid) {
            merged.set(mapped.id.replace(/^#/, ''), mapped);
          }
        });
        openSnap.docs.forEach((d: any) => {
          const mapped = mapFirestoreDeliveryToOrder(d.data(), d.id);
          if (canAcceptOpenDoc(mapped)) {
            merged.set(mapped.id.replace(/^#/, ''), mapped);
          }
        });
        // Backend fallback to also include legacy pending deliveries missing targetCourierId field
        try {
          const token = await activeAuthUser.getIdToken();
          const openRes = await fetch('/api/deliveries/open', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (openRes.ok) {
            const openJson = await openRes.json().catch(() => ({}));
            if (Array.isArray(openJson?.deliveries)) {
              openJson.deliveries.forEach((raw: any) => {
                const mapped = mapFirestoreDeliveryToOrder(raw, String(raw._firestoreDocId || raw.id || ''));
                if (canAcceptOpenDoc(mapped)) {
                  merged.set(mapped.id.replace(/^#/, ''), mapped);
                }
              });
            }
          }
        } catch {}
        mineSnap.docs.forEach((d) => {
          const mapped = mapFirestoreDeliveryToOrder(d.data(), d.id);
          const norm = mapped.id.replace(/^#/, '');
          merged.set(norm, mergeDeliveryRecords(merged.get(norm), mapped));
        });
        const list = Array.from(merged.values()).sort(
          (a, b) => parseOrderTimeMs(b.createdAt) - parseOrderTimeMs(a.createdAt)
        );
        setDeliveries(list);
        return list;
      } catch (err: any) {
        if (err?.code === 'permission-denied' && activeAuthUser.emailVerified) {
          handleFirestoreError(err, OperationType.LIST, 'deliveries');
        }
        console.warn('Erreur récupération livraisons livreur:', err?.message || err);
        return [];
      }
    }

    if (isAdminAuthenticated) {
      try {
        const snap = await getDocs(query(collection(db, 'deliveries'), limit(200)));
        const list = snap.docs.map((d) => mapFirestoreDeliveryToOrder(d.data(), d.id));
        setDeliveries(list);
        return list;
      } catch (err: any) {
        if (err?.code === 'permission-denied') {
          handleFirestoreError(err, OperationType.LIST, 'deliveries');
        }
        console.warn('Erreur récupération livraisons admin:', err?.message || err);
        return [];
      }
    }

    return [];
  }, [isAdminAuthenticated, isDirectorModeActive, directorTargetId]);

  const fetchDeliveriesRef = React.useRef(fetchDeliveries);
  useEffect(() => {
    fetchDeliveriesRef.current = fetchDeliveries;
  }, [fetchDeliveries]);

  const attachOrderedSnapshotWithFallback = (
    primaryQuery: any,
    fallbackQuery: any,
    onSnap: (snap: any) => void,
    onErr: (err: any) => void,
    label: string
  ): (() => void) => {
    let disposed = false;
    let usingFallback = false;
    let activeUnsub: (() => void) | null = null;

    const subscribe = (targetQuery: any, isFallback: boolean) => {
      try {
        activeUnsub = onSnapshot(
          targetQuery,
          onSnap,
          (err: any) => {
            if (disposed) return;
            const code = String(err?.code || '');
            if (!isFallback && !usingFallback && code !== 'permission-denied') {
              usingFallback = true;
              console.warn(`${label}: bascule vers écouteur sans orderBy (${code || err?.message || err})`);
              try { activeUnsub?.(); } catch {}
              subscribe(fallbackQuery, true);
              return;
            }
            onErr(err);
          }
        );
      } catch (err: any) {
        if (!isFallback && !usingFallback && !disposed) {
          usingFallback = true;
          subscribe(fallbackQuery, true);
          return;
        }
        onErr(err);
      }
    };

    subscribe(primaryQuery, false);

    return () => {
      disposed = true;
      try { activeUnsub?.(); } catch {}
    };
  };

  // Real-time Firestore deliveries listener for authenticated Vendors & Couriers (and Vendor Director Mode)
  useEffect(() => {
    if (!firebaseUser || !(firebaseUser.emailVerified || isEmailVerified) || !userProfile) return;
    const isVendorDirectorMode = Boolean(
      isDirectorModeActive && isAdminAuthenticated && currentRole === 'vendeur' && directorTargetId
    );
    const isVendorUser = (!isUserMasterAdmin && userProfile.role === 'vendeur') || isVendorDirectorMode;
    const isCourierUser =
      !isVendorDirectorMode &&
      !isUserMasterAdmin &&
      userProfile.role === 'livreur' &&
      (userProfile.isKycVerified === true || userProfile.kycStatus === 'valide');
    if (!isVendorUser && !isCourierUser) return;

    const currentUid = firebaseUser.uid;
    const targetVendorUid = isVendorDirectorMode && directorTargetId ? directorTargetId : currentUid;
    const unsubs: Array<() => void> = [];

    // Debounced catch-up resync on tab focus, visibility return, or network recovery
    let lastResyncAt = 0;
    let resyncTimer: number | undefined;
    const scheduleCatchUpResync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const now = Date.now();
      const elapsed = now - lastResyncAt;
      if (elapsed >= 2000) {
        lastResyncAt = now;
        void fetchDeliveriesRef.current(isVendorDirectorMode ? targetVendorUid : undefined);
      } else if (!resyncTimer) {
        resyncTimer = window.setTimeout(() => {
          resyncTimer = undefined;
          lastResyncAt = Date.now();
          void fetchDeliveriesRef.current(isVendorDirectorMode ? targetVendorUid : undefined);
        }, 2000 - elapsed);
      }
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        scheduleCatchUpResync();
      }
    };
    window.addEventListener('focus', scheduleCatchUpResync);
    window.addEventListener('online', scheduleCatchUpResync);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    unsubs.push(() => {
      window.removeEventListener('focus', scheduleCatchUpResync);
      window.removeEventListener('online', scheduleCatchUpResync);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      if (resyncTimer) window.clearTimeout(resyncTimer);
    });

    if (isVendorUser) {
      const deliveriesMap = new Map<string, DeliveryOrder>();
      const missionsMap = new Map<string, DeliveryOrder>();

      const syncVendorDeliveries = () => {
        const merged = new Map<string, DeliveryOrder>();
        const nowMs = Date.now();
        deliveriesRef.current.forEach((d) => {
          if (isOrderOwnedByVendor(d, targetVendorUid)) {
            const createdMs = parseOrderTimeMs(d.createdAt);
            if (createdMs > 0 && nowMs - createdMs < 15000) {
              merged.set(d.id.replace(/^#/, ''), d);
            }
          }
        });
        missionsMap.forEach((ord, norm) => {
          if (isOrderOwnedByVendor(ord, targetVendorUid)) {
            merged.set(norm, mergeDeliveryRecords(merged.get(norm), ord));
          }
        });
        deliveriesMap.forEach((ord, norm) => {
          if (isOrderOwnedByVendor(ord, targetVendorUid)) {
            merged.set(norm, mergeDeliveryRecords(merged.get(norm), ord));
          }
        });
        const sorted = Array.from(merged.values()).sort(
          (a, b) => parseOrderTimeMs(b.createdAt) - parseOrderTimeMs(a.createdAt)
        );
        setDeliveries(sorted);
      };

      const qDeliveries = query(
        collection(db, 'deliveries'),
        where('merchantId', '==', targetVendorUid),
        orderBy('createdAt', 'desc'),
        limit(150)
      );
      const qDeliveriesFallback = query(
        collection(db, 'deliveries'),
        where('merchantId', '==', targetVendorUid),
        limit(150)
      );
      const qMissions = query(
        collection(db, 'priority_missions'),
        where('merchantId', '==', targetVendorUid),
        orderBy('createdAt', 'desc'),
        limit(150)
      );
      const qMissionsFallback = query(
        collection(db, 'priority_missions'),
        where('merchantId', '==', targetVendorUid),
        limit(150)
      );

      unsubs.push(
        attachOrderedSnapshotWithFallback(
          qDeliveries,
          qDeliveriesFallback,
          (snap) => {
            deliveriesMap.clear();
            snap.docs.forEach((d: any) => {
              const ord = mapFirestoreDeliveryToOrder(d.data(), d.id);
              if (isOrderOwnedByVendor(ord, targetVendorUid)) {
                deliveriesMap.set(ord.id.replace(/^#/, ''), ord);
              }
            });
            syncVendorDeliveries();
          },
          (err: any) => {
            if (err?.code === 'permission-denied') {
              handleFirestoreError(err, OperationType.LIST, 'deliveries');
            }
            console.warn('Écouteur vendeur deliveries:', err?.message || err);
          },
          'Écouteur vendeur deliveries'
        ),
        attachOrderedSnapshotWithFallback(
          qMissions,
          qMissionsFallback,
          (snap) => {
            missionsMap.clear();
            snap.docs.forEach((d: any) => {
              const ord = mapPriorityMissionToOrder(d.data(), d.id);
              if (isOrderOwnedByVendor(ord, targetVendorUid)) {
                missionsMap.set(ord.id.replace(/^#/, ''), ord);
              }
            });
            syncVendorDeliveries();
          },
          (err: any) => {
            if (err?.code === 'permission-denied') {
              handleFirestoreError(err, OperationType.LIST, 'priority_missions');
            }
            console.warn('Écouteur vendeur priority_missions:', err?.message || err);
          },
          'Écouteur vendeur priority_missions'
        )
      );
    } else if (isCourierUser) {
      const pendingMap = new Map<string, DeliveryOrder>();
      const openMap = new Map<string, DeliveryOrder>();
      const apiOpenMap = new Map<string, DeliveryOrder>();
      const mineMap = new Map<string, DeliveryOrder>();

      const isVisibleOpenOffer = (ord: DeliveryOrder) =>
        ord.status === 'en_attente' &&
        !ord.courierId &&
        !ord.courier &&
        (!ord.targetCourierId || ord.targetCourierId === currentUid) &&
        !(Array.isArray(ord.rejectedCourierIds) && ord.rejectedCourierIds.includes(currentUid));

      const syncCourierDeliveries = () => {
        const merged = new Map<string, DeliveryOrder>();
        apiOpenMap.forEach((ord, norm) => {
          if (isVisibleOpenOffer(ord)) {
            merged.set(norm, mergeDeliveryRecords(merged.get(norm), ord));
          }
        });
        openMap.forEach((ord, norm) => {
          if (isVisibleOpenOffer(ord)) {
            merged.set(norm, mergeDeliveryRecords(merged.get(norm), ord));
          }
        });
        pendingMap.forEach((ord, norm) => {
          if (ord.status === 'en_attente' && ord.targetCourierId === currentUid) {
            merged.set(norm, mergeDeliveryRecords(merged.get(norm), ord));
          }
        });
        mineMap.forEach((ord, norm) => {
          merged.set(norm, mergeDeliveryRecords(merged.get(norm), ord));
        });
        const sorted = Array.from(merged.values()).sort(
          (a, b) => parseOrderTimeMs(b.createdAt) - parseOrderTimeMs(a.createdAt)
        );
        setDeliveries(sorted);
      };

      let pollOpenInterval: number | undefined;
      const pollOpenDeliveriesFromApi = async () => {
        try {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          const token = await firebaseUser.getIdToken();
          const res = await fetch('/api/deliveries/open', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) return;
          const json = await res.json().catch(() => ({}));
          if (!Array.isArray(json?.deliveries)) return;
          apiOpenMap.clear();
          json.deliveries.forEach((raw: any) => {
            const mapped = mapFirestoreDeliveryToOrder(raw, String(raw._firestoreDocId || raw.id || ''));
            if (isVisibleOpenOffer(mapped)) {
              apiOpenMap.set(mapped.id.replace(/^#/, ''), mapped);
            }
          });
          syncCourierDeliveries();
        } catch {}
      };

      void pollOpenDeliveriesFromApi();
      pollOpenInterval = window.setInterval(() => {
        void pollOpenDeliveriesFromApi();
      }, 15000);
      unsubs.push(() => {
        if (pollOpenInterval) window.clearInterval(pollOpenInterval);
      });

      const qTargeted = query(
        collection(db, 'deliveries'),
        where('targetCourierId', '==', currentUid),
        orderBy('createdAt', 'desc'),
        limit(120)
      );
      const qTargetedFallback = query(
        collection(db, 'deliveries'),
        where('targetCourierId', '==', currentUid),
        limit(120)
      );
      const qOpen = query(
        collection(db, 'deliveries'),
        where('status', '==', 'en_attente'),
        where('targetCourierId', '==', null),
        orderBy('createdAt', 'desc'),
        limit(100)
      );
      const qOpenFallback = query(
        collection(db, 'deliveries'),
        where('status', '==', 'en_attente'),
        where('targetCourierId', '==', null),
        limit(100)
      );
      const qMine = query(
        collection(db, 'deliveries'),
        where('courierId', '==', currentUid),
        orderBy('createdAt', 'desc'),
        limit(120)
      );
      const qMineFallback = query(
        collection(db, 'deliveries'),
        where('courierId', '==', currentUid),
        limit(120)
      );
      unsubs.push(
        attachOrderedSnapshotWithFallback(
          qTargeted,
          qTargetedFallback,
          (snap) => {
            pendingMap.clear();
            snap.docs.forEach((d: any) => {
              const mapped = mapFirestoreDeliveryToOrder(d.data(), d.id);
              if (mapped.status === 'en_attente' && mapped.targetCourierId === currentUid) {
                pendingMap.set(mapped.id.replace(/^#/, ''), mapped);
              }
            });
            syncCourierDeliveries();
          },
          (err: any) => {
            if (err?.code === 'permission-denied') {
              handleFirestoreError(err, OperationType.LIST, 'deliveries');
            }
            console.warn('Écouteur livreur offres ciblées:', err?.message || err);
          },
          'Écouteur livreur offres ciblées'
        ),
        attachOrderedSnapshotWithFallback(
          qOpen,
          qOpenFallback,
          (snap) => {
            openMap.clear();
            snap.docs.forEach((d: any) => {
              const mapped = mapFirestoreDeliveryToOrder(d.data(), d.id);
              if (isVisibleOpenOffer(mapped)) {
                openMap.set(mapped.id.replace(/^#/, ''), mapped);
              }
            });
            syncCourierDeliveries();
          },
          (err: any) => {
            console.warn('Écouteur livreur offres ouvertes:', err?.message || err);
          },
          'Écouteur livreur offres ouvertes'
        ),
        attachOrderedSnapshotWithFallback(
          qMine,
          qMineFallback,
          (snap) => {
            mineMap.clear();
            snap.docs.forEach((d: any) => {
              const mapped = mapFirestoreDeliveryToOrder(d.data(), d.id);
              mineMap.set(mapped.id.replace(/^#/, ''), mapped);
            });
            syncCourierDeliveries();
          },
          (err: any) => {
            if (err?.code === 'permission-denied') {
              handleFirestoreError(err, OperationType.LIST, 'deliveries');
            }
            console.warn('Écouteur livreur my deliveries:', err?.message || err);
          },
          'Écouteur livreur my deliveries'
        )
      );
    }

    return () => {
      unsubs.forEach((u) => {
        try { u(); } catch {}
      });
    };
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, isEmailVerified, userProfile?.role, userProfile?.isKycVerified, userProfile?.kycStatus, isUserMasterAdmin, isDirectorModeActive, isAdminAuthenticated, currentRole, directorTargetId]);

  // Real-time Firestore listener for server-issued user notifications (/notifications)
  useEffect(() => {
    if (!firebaseUser || !(firebaseUser.emailVerified || isEmailVerified)) return;
    let isFirstSnapshot = true;
    let resyncTimer: number | undefined;
    const seenServerIds = new Set<string>();
    const qNotifs = query(
      collection(db, 'notifications'),
      where('recipientId', '==', firebaseUser.uid),
      orderBy('createdAt', 'desc'),
      limit(80)
    );
    const qNotifsFallback = query(
      collection(db, 'notifications'),
      where('recipientId', '==', firebaseUser.uid),
      limit(80)
    );
    const LIVE_DELIVERY_ALERT_TYPES = new Set([
      'order_status',
      'order_accepted',
      'order_assigned',
      'pod_validated',
      'priority_mission',
      'order_created',
    ]);
    const RESYNC_TRIGGER_TYPES = new Set([
      'order_status',
      'order_accepted',
      'order_assigned',
      'pod_validated',
      'order_created',
      'priority_mission',
    ]);

    const unsub = attachOrderedSnapshotWithFallback(
      qNotifs,
      qNotifsFallback,
      (snap) => {
        const remoteList: Array<AppNotification & { _createdAt: number }> = snap.docs.map((d: any) => {
          const data = d.data();
          const createdAtNum = parseOrderTimeMs(data.createdAt);
          return {
            id: data.id || d.id,
            type: (data.type || 'order_status') as AppNotification['type'],
            title: data.title || 'Notification LivraLink',
            message: data.message || '',
            timestamp: data.timestamp || (createdAtNum ? new Date(createdAtNum).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }) : ''),
            isRead: Boolean(data.isRead ?? data.read),
            orderId: data.orderId,
            orderDocId: data.orderDocId,
            senderId: data.senderId,
            recipientId: data.recipientId,
            actionView: data.actionView,
            _createdAt: createdAtNum,
          };
        });

        remoteList.sort((a, b) => b._createdAt - a._createdAt);

        let shouldCatchUpResync = false;
        if (!isFirstSnapshot) {
          remoteList.forEach((n) => {
            if (!seenServerIds.has(n.id) && !n.isRead && n.senderId !== firebaseUser.uid) {
              if (LIVE_DELIVERY_ALERT_TYPES.has(n.type)) {
                triggerRealDeviceAlert(n.title, n.message, n.type, n.orderId);
                if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
                  showToastRef.current(
                    `${n.title}${n.message ? ` — ${n.message}` : ''}`,
                    n.type === 'pod_validated' || n.type === 'order_accepted' ? 'success' : 'info'
                  );
                }
              }
              if (RESYNC_TRIGGER_TYPES.has(n.type)) {
                shouldCatchUpResync = true;
              }
            }
          });
        }
        remoteList.forEach((n) => seenServerIds.add(n.id));
        isFirstSnapshot = false;

        if (shouldCatchUpResync && !resyncTimer) {
          resyncTimer = window.setTimeout(() => {
            resyncTimer = undefined;
            void fetchDeliveriesRef.current();
          }, 400);
        }

        setNotifications((prev) => {
          const remoteIds = new Set(remoteList.map((r) => r.id));
          const mergedRemote: AppNotification[] = remoteList.map(({ _createdAt, ...clean }) => clean);
          const localOnly = prev.filter((p) => !remoteIds.has(p.id)).slice(0, 15);
          return [...mergedRemote, ...localOnly].slice(0, 50);
        });
      },
      (err) => {
        console.warn('Écouteur notifications Firestore:', err?.message || err);
      },
      'Écouteur notifications Firestore'
    );
    return () => {
      if (resyncTimer) window.clearTimeout(resyncTimer);
      unsub();
    };
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, isEmailVerified]);

  // Real-time Firestore listener for logged-in courier/user's own /kyc/{uid} and /users/{uid} (owner-scoped)
  useEffect(() => {
    if (!firebaseUser?.uid || isAdminAuthenticated) return;
    const uid = firebaseUser.uid;
    const ownKycRef = doc(db, 'kyc', uid);
    const ownUserRef = doc(db, 'users', uid);

    let lastClaimRefreshStatus: string | null = null;

    const applyOwnKycStatusSync = (
      nextKycStatus: 'non_soumis' | 'en_attente' | 'valide' | 'refuse',
      rejectionReason?: string
    ) => {
      const isApproved = nextKycStatus === 'valide';
      if (
        (nextKycStatus === 'valide' || nextKycStatus === 'refuse') &&
        lastClaimRefreshStatus !== nextKycStatus &&
        auth.currentUser?.uid === uid &&
        typeof auth.currentUser.getIdToken === 'function'
      ) {
        lastClaimRefreshStatus = nextKycStatus;
        void auth.currentUser.getIdToken(true).catch(() => {});
      } else if (nextKycStatus === 'en_attente') {
        lastClaimRefreshStatus = 'en_attente';
      }

      setUserProfile((prev) =>
        prev && prev.uid === uid
          ? {
              ...prev,
              isKycVerified: isApproved,
              kycStatus: nextKycStatus,
              kycRejectionReason: rejectionReason,
            }
          : prev
      );
      setCourierSettings((prev) => {
        const updated = {
          ...prev,
          isKycVerified: isApproved,
          kycStatus: nextKycStatus,
          kycRejectionReason: rejectionReason,
          isAvailable: isApproved ? prev.isAvailable : false,
        };
        try {
          localStorage.setItem(`livralink_courier_settings_${uid}`, JSON.stringify(updated));
        } catch {}
        return updated;
      });
      setCouriers((prev) =>
        prev.map((c) =>
          c.id === uid
            ? {
                ...c,
                isKycVerified: isApproved,
                kycStatus: nextKycStatus,
                kycRejectionReason: rejectionReason,
                badge: isApproved ? 'Livreur Vérifié KYC' : c.badge,
              }
            : c
        )
      );
      setSelectedCourier((prev) =>
        prev && prev.id === uid
          ? {
              ...prev,
              isKycVerified: isApproved,
              kycStatus: nextKycStatus,
              kycRejectionReason: rejectionReason,
              badge: isApproved ? 'Livreur Vérifié KYC' : prev.badge,
            }
          : prev
      );
    };

    let latestKycDocStatus: 'non_soumis' | 'en_attente' | 'valide' | 'refuse' | null = null;

    const syncOwnKycDoc = (docData: any | null) => {
      if (!docData) return;
      const mapped = mapFirestoreKycToRequest(docData, uid);
      latestKycDocStatus = mapped.status;
      setKycRequests((prev) => {
        const others = prev.filter((k) => k.id !== uid && k.courierId !== uid);
        return [mapped, ...others];
      });
      applyOwnKycStatusSync(mapped.status, mapped.rejectionReason);
    };

    const syncOwnUserDoc = (userData: any | null) => {
      if (!userData) return;
      if (userData.role === 'vendeur' || isUserMasterAdmin) {
        setMerchantSettings((prev) => ({
          ...prev,
          preferredCourierId: userData.preferredCourierId !== undefined ? (userData.preferredCourierId || undefined) : prev.preferredCourierId,
          preferredCourierName: userData.preferredCourierName !== undefined ? (userData.preferredCourierName || undefined) : prev.preferredCourierName,
          dispatchOfferTimeoutSeconds: typeof userData.dispatchOfferTimeoutSeconds === 'number'
            ? clampOfferTimeoutSeconds(userData.dispatchOfferTimeoutSeconds)
            : prev.dispatchOfferTimeoutSeconds,
        }));
      }

      const rawRoleNorm = String(userData.role || '').trim().toLowerCase();
      const isCourierUserDoc =
        rawRoleNorm === 'livreur' ||
        rawRoleNorm === 'coursier' ||
        rawRoleNorm === 'courier' ||
        rawRoleNorm === 'driver';
      const isKycApprovedNow =
        userData.isKycVerified === true ||
        userData.kycStatus === 'valide' ||
        latestKycDocStatus === 'valide';

      if (isCourierUserDoc) {
        const isServerAvail =
          userData.isAvailable !== false &&
          userData.status !== 'hors_ligne' &&
          userData.status !== 'suspendu' &&
          userData.accountStatus !== 'suspendu' &&
          userData.accountStatus !== 'bloque' &&
          userData.accountStatus !== 'inactif';
        setCourierSettings((prev) => {
          const next = {
            ...prev,
            isAvailable: isKycApprovedNow ? isServerAvail : false,
            ...(isKycApprovedNow ? { isKycVerified: true, kycStatus: 'valide' as const } : {}),
            acceptsBatchTours: typeof userData.acceptsBatchTours === 'boolean' ? userData.acceptsBatchTours : prev.acceptsBatchTours,
            maxActiveParcels: typeof userData.maxActiveParcels === 'number' ? userData.maxActiveParcels : prev.maxActiveParcels,
          };
          try {
            localStorage.setItem(`livralink_courier_settings_${uid}`, JSON.stringify(next));
          } catch {}
          return next;
        });
        setCouriers((prev) =>
          prev.map((c) =>
            c.id === uid
              ? {
                  ...c,
                  status: userData.status || c.status,
                  isAvailable: isServerAvail,
                  acceptsBatchTours: typeof userData.acceptsBatchTours === 'boolean' ? userData.acceptsBatchTours : c.acceptsBatchTours,
                  maxActiveParcels: typeof userData.maxActiveParcels === 'number' ? userData.maxActiveParcels : c.maxActiveParcels,
                  locationLat: typeof userData.locationLat === 'number' ? userData.locationLat : c.locationLat,
                  locationLng: typeof userData.locationLng === 'number' ? userData.locationLng : c.locationLng,
                  locationUpdatedAt: userData.locationUpdatedAt || c.locationUpdatedAt,
                  locationSource: userData.locationSource || c.locationSource,
                  locationAccuracyMeters: userData.locationAccuracyMeters ?? c.locationAccuracyMeters,
                }
              : c
          )
        );
      }

      const derivedStatus =
        userData.isKycVerified === true || userData.kycStatus === 'valide'
          ? 'valide'
          : userData.kycStatus === 'en_attente' || userData.kycStatus === 'refuse'
          ? userData.kycStatus
          : 'non_soumis';
      if (
        latestKycDocStatus &&
        latestKycDocStatus !== 'non_soumis' &&
        derivedStatus !== 'valide' &&
        derivedStatus !== latestKycDocStatus
      ) {
        return;
      }
      applyOwnKycStatusSync(derivedStatus, userData.kycRejectionReason || undefined);
    };

    getDoc(ownKycRef)
      .then((snap) => {
        if (snap.exists()) syncOwnKycDoc(snap.data());
      })
      .catch(() => {});

    const unsubKyc = onSnapshot(
      ownKycRef,
      (snap) => {
        if (snap.exists()) {
          syncOwnKycDoc(snap.data());
        }
      },
      (err) => {
        console.warn('Écouteur KYC personnel:', err?.message || err);
      }
    );

    const unsubUser = onSnapshot(
      ownUserRef,
      (snap) => {
        if (snap.exists()) {
          syncOwnUserDoc(snap.data());
        }
      },
      () => {}
    );

    return () => {
      unsubKyc();
      unsubUser();
    };
  }, [firebaseUser?.uid, isAdminAuthenticated]);

  // Contextual real-time Firestore listener for targeted priority missions (strictly gated on targeted KYC courier or admin)
  useEffect(() => {
    if (!firebaseUser || !(firebaseUser.emailVerified || isEmailVerified)) return;
    const isAllowed =
      isAdminAuthenticated ||
      (userProfile?.role === 'livreur' &&
        (userProfile?.isKycVerified === true || userProfile?.kycStatus === 'valide'));
    if (!isAllowed) return;

    try {
      const handleMissionSnapshot = (snapshot: any) => {
        snapshot.docChanges().forEach((change: any) => {
          const data = change.doc.data();
          const missionId = data.id || data.orderId || change.doc.id;
          const isTargetedForMe = data.targetCourierId === firebaseUser.uid;
          const isOpenMission = !data.targetCourierId && !data.courierId && data.status === 'en_attente';

          if (
            change.type === 'removed' ||
            data.status !== 'en_attente' ||
            (!isAdminAuthenticated && !isTargetedForMe && !isOpenMission)
          ) {
            setPriorityMissionAlert((prev) =>
              prev && (prev.id === missionId || prev.orderId === (data.orderId || missionId)) ? null : prev
            );
            return;
          }

          if (change.type === 'added' || change.type === 'modified') {
            const isMasterRef = isVerifiedMasterAdminEmail(
              firebaseUserRef.current?.email || userProfileRef.current?.email,
              firebaseUserRef.current?.emailVerified
            );
            const isCourierActive =
              (currentRoleRef.current === 'livreur' || userProfileRef.current?.role === 'livreur' || isMasterRef) &&
              currentViewRef.current.startsWith('livreur_') &&
              firebaseUserRef.current != null &&
              userProfileRef.current != null;

            const dedupKey = `${missionId}:${data.offerAttempt || 1}:${data.targetCourierId || 'open'}`;
            const isOfferStillValid =
              typeof data.offerExpiresAt !== 'number' || data.offerExpiresAt > Date.now();

            if (
              isCourierActive &&
              data.status === 'en_attente' &&
              (isTargetedForMe || isOpenMission || isMasterRef) &&
              isOfferStillValid &&
              !notifiedMissionsRef.current.has(dedupKey)
            ) {
              notifiedMissionsRef.current.add(dedupKey);

              setPriorityMissionAlert({
                id: missionId,
                orderId: data.orderId || missionId,
                pickupName: data.storeName || data.pickupName || 'Boutique Express Bénin',
                pickupCommune: data.pickupCommune || 'Haie Vive',
                dropoffCommune: data.dropoffCommune || 'Akpakpa',
                deliveryFee: typeof data.fee === 'number' ? data.fee : (typeof data.deliveryFee === 'number' ? data.deliveryFee : 2500),
                itemValueCOD: typeof data.cod === 'number' ? data.cod : (typeof data.itemValueCOD === 'number' ? data.itemValueCOD : 0),
                itemDescription: data.itemDescription || 'Colis Express Prioritaire',
                createdAt: typeof data.createdAt === 'string' ? data.createdAt : new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
                source: 'firestore',
                distanceKm: typeof data.targetCourierDistanceKm === 'number' ? data.targetCourierDistanceKm : null,
                isPreferred: Boolean(data.targetIsPreferred),
                offerExpiresAt: typeof data.offerExpiresAt === 'number' ? data.offerExpiresAt : null,
                offerTimeoutSeconds: typeof data.offerTimeoutSeconds === 'number' ? data.offerTimeoutSeconds : DEFAULT_OFFER_TIMEOUT_SECONDS,
                offerAttempt: typeof data.offerAttempt === 'number' ? data.offerAttempt : 1,
              });

              playPriorityMissionChime();

              addNotification({
                type: 'priority_mission',
                title: isOpenMission
                  ? 'Nouvelle course disponible'
                  : data.targetIsPreferred
                  ? 'Offre prioritaire (Livreur préféré)'
                  : 'Nouvelle offre de livraison GPS',
                message: `Course ${data.storeName || data.pickupName || 'Boutique'} -> ${data.dropoffCommune || 'Cotonou'} (${typeof data.fee === 'number' ? data.fee : 2500} FCFA net).`,
                orderId: missionId,
                actionView: 'livreur_missions',
                roleTarget: 'livreur'
              });
            }
          }
        });
      };

      const unsubMissions: Array<() => void> = [];
      if (isAdminAuthenticated) {
        const activeMissionsQuery = query(collection(db, 'priority_missions'), where('status', '==', 'en_attente'), limit(40));
        unsubMissions.push(
          onSnapshot(activeMissionsQuery, handleMissionSnapshot, (error) => {
            console.warn('Erreur écouteur Firestore priority_missions:', error?.message || error);
          })
        );
      } else {
        const qTargetedMissions = query(collection(db, 'priority_missions'), where('targetCourierId', '==', firebaseUser.uid), limit(40));
        const qOpenMissions = query(
          collection(db, 'priority_missions'),
          where('status', '==', 'en_attente'),
          where('targetCourierId', '==', null),
          limit(40)
        );
        unsubMissions.push(
          onSnapshot(qTargetedMissions, handleMissionSnapshot, (error) => {
            console.warn('Erreur écouteur Firestore priority_missions ciblées:', error?.message || error);
          }),
          onSnapshot(qOpenMissions, handleMissionSnapshot, (error) => {
            console.warn('Erreur écouteur Firestore priority_missions ouvertes:', error?.message || error);
          })
        );
      }

      return () => {
        unsubMissions.forEach((u) => {
          try { u(); } catch {}
        });
      };
    } catch (err) {
      console.warn('Impossible d\'initialiser l\'écouteur priority_missions:', err);
    }
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, isEmailVerified, userProfile?.role, userProfile?.isKycVerified, userProfile?.kycStatus, isAdminAuthenticated]);

  // =========================================================================
  // ADMIN REAL-TIME FIRESTORE + FIREBASE AUTH RECONCILIATION
  // =========================================================================
  const [isSyncingAdminData, setIsSyncingAdminData] = useState(false);
  const [lastAdminSyncAt, setLastAdminSyncAt] = useState<string | null>(null);
  const [adminSyncWarnings, setAdminSyncWarnings] = useState<string[]>([]);
  const deliveriesRef = React.useRef(deliveries);
  useEffect(() => {
    deliveriesRef.current = deliveries;
    setSelectedDelivery((prev) => syncSelectedDeliveryWithList(prev, deliveries));
  }, [deliveries]);

  const mapPriorityMissionToOrder = (data: any, docId: string): DeliveryOrder => {
    const id = data.orderId || data.id || (docId.startsWith('LL-') ? `#${docId}` : docId);
    return mapFirestoreDeliveryToOrder(
      {
        ...data,
        id,
        deliveryFee: typeof data.fee === 'number' ? data.fee : (data.deliveryFee ?? 0),
        itemValueCOD: typeof data.cod === 'number' ? data.cod : (data.itemValueCOD ?? 0),
        merchantStoreName: data.storeName || data.merchantStoreName,
        pickupLocation: data.pickupLocation || {
          name: data.storeName || 'Boutique Vendeur',
          address: `${data.pickupCommune || 'Cotonou'}, Bénin`,
          commune: data.pickupCommune || 'Cotonou',
        },
        dropoffLocation: data.dropoffLocation || {
          name: 'Client',
          address: `${data.dropoffCommune || 'Cotonou'}, Bénin`,
          commune: data.dropoffCommune || 'Cotonou',
        },
      },
      docId
    );
  };

  const applyRemoteAdminSnapshot = (
    remoteUsers: FirestoreUserRecord[],
    remoteDeliveries?: DeliveryOrder[],
    remoteKyc?: KYCUserRequest[]
  ) => {
    let activeDeliveries = deliveriesRef.current;
    const isVendorDirectorScoped = Boolean(isDirectorModeActive && currentRoleRef.current === 'vendeur');
    if (!isVendorDirectorScoped && Array.isArray(remoteDeliveries) && remoteDeliveries.length > 0) {
      setDeliveries((prev) => {
        const byNormId = new Map<string, DeliveryOrder>();
        prev.forEach((d) => byNormId.set(d.id.replace(/^#/, ''), d));
        remoteDeliveries.forEach((rd) => {
          const norm = rd.id.replace(/^#/, '');
          byNormId.set(norm, mergeDeliveryRecords(byNormId.get(norm), rd));
        });
        const nextList = Array.from(byNormId.values()).sort(
          (a, b) => parseOrderTimeMs(b.createdAt) - parseOrderTimeMs(a.createdAt)
        );
        activeDeliveries = nextList;
        return nextList;
      });
    }

    if (Array.isArray(remoteKyc)) {
      setKycRequests((prev) => {
        const byId = new Map<string, KYCUserRequest>();
        prev.forEach((k) => byId.set(k.id, k));
        remoteKyc.forEach((rk) => byId.set(rk.id, { ...(byId.get(rk.id) || {}), ...rk }));
        const statusOrder: Record<string, number> = { en_attente: 0, refuse: 1, valide: 2 };
        return Array.from(byId.values()).sort(
          (a, b) => (statusOrder[a.status] ?? 9) - (statusOrder[b.status] ?? 9)
        );
      });
    }

    if (Array.isArray(remoteUsers) && remoteUsers.length > 0) {
      setMerchants((prevMerchants) => {
        const { merchants: nextMerchants } = mergeRemoteUsersIntoAdminLists({
          remoteUsers,
          existingMerchants: prevMerchants,
          existingCouriers: [],
          deliveries: activeDeliveries,
        });
        return nextMerchants;
      });
      setCouriers((prevCouriers) => {
        const { couriers: nextCouriers } = mergeRemoteUsersIntoAdminLists({
          remoteUsers,
          existingMerchants: [],
          existingCouriers: prevCouriers,
          deliveries: activeDeliveries,
        });
        return nextCouriers;
      });
    } else {
      setMerchants((prev) => enrichMerchantsWithDeliveries(prev, activeDeliveries));
    }
  };

  const refreshAdminData = async (silent = false) => {
    if (!isAdminAuthenticated) return;
    setIsSyncingAdminData(true);
    const collectedWarnings: string[] = [];

    try {
      const mergedUsersById = new Map<string, FirestoreUserRecord>();
      const mergedDeliveriesByNormId = new Map<string, DeliveryOrder>();
      const mergedKycById = new Map<string, KYCUserRequest>();
      let hasAnyRemoteSource = false;

      // 1. Query backend Admin SDK endpoint
      const headers: Record<string, string> = {};
      if (auth.currentUser) {
        try {
          const token = await auth.currentUser.getIdToken();
          headers.Authorization = `Bearer ${token}`;
        } catch {}
      }
      try {
        const res = await fetch('/api/admin/sync-overview', { headers });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.success) {
          hasAnyRemoteSource = true;
          if (Array.isArray(data.users)) {
            for (const u of data.users) {
              const key = (u?.uid || u?.id || u?.email || '').toString();
              if (key) mergedUsersById.set(key, u);
            }
          }
          if (Array.isArray(data.deliveries)) {
            for (const d of data.deliveries) {
              const mapped = mapFirestoreDeliveryToOrder(d, d.id || '');
              if (mapped.id) mergedDeliveriesByNormId.set(mapped.id.replace(/^#/, ''), mapped);
            }
          }
          if (Array.isArray(data.priorityMissions)) {
            for (const pm of data.priorityMissions) {
              const mapped = mapPriorityMissionToOrder(pm, pm.id || '');
              const norm = mapped.id.replace(/^#/, '');
              if (norm && !mergedDeliveriesByNormId.has(norm)) {
                mergedDeliveriesByNormId.set(norm, mapped);
              }
            }
          }
          if (Array.isArray(data.kycRequests)) {
            for (const k of data.kycRequests) {
              const mapped = mapFirestoreKycToRequest(k, k.id || '');
              if (mapped.id) mergedKycById.set(mapped.id, mapped);
            }
          }
          if (Array.isArray(data.warnings) && data.warnings.length > 0) {
            collectedWarnings.push(...data.warnings);
          }
          if (data.iamDiagnostics?.hasPermissionError) {
            collectedWarnings.push(
              `IAM Backend (${data.iamDiagnostics.targetProjectId}/${data.iamDiagnostics.databaseId}): droits requis (${(data.iamDiagnostics.missingRoles || []).join(', ')}). Synchronisation directe via SDK Client active.`
            );
          }
        } else if (!res.ok) {
          collectedWarnings.push(`API Admin Sync HTTP ${res.status}: ${data?.error || 'Accès serveur indisponible'}`);
        }
      } catch (apiErr: any) {
        collectedWarnings.push(`API Admin Sync inaccessible: ${apiErr?.message || 'Erreur réseau'}`);
      }

      // 2. Query Firestore directly via authenticated Client SDK only if server sync failed or reported Firestore/IAM warnings
      const needsClientFallback =
        !hasAnyRemoteSource ||
        collectedWarnings.some((w) =>
          /users:|deliveries:|priority_missions:|kyc:|IAM Backend|Firestore Admin|API Admin Sync/i.test(w)
        );
      if (auth.currentUser && needsClientFallback) {
        try {
          const [usersRes, deliveriesRes, missionsRes, kycRes] = await Promise.allSettled([
            getDocs(query(collection(db, 'users'), limit(200))),
            getDocs(query(collection(db, 'deliveries'), limit(200))),
            getDocs(query(collection(db, 'priority_missions'), limit(200))),
            getDocs(query(collection(db, 'kyc'), limit(200))),
          ]);

          if (usersRes.status === 'fulfilled') {
            hasAnyRemoteSource = true;
            usersRes.value.docs.forEach((docSnap) => {
              const data = docSnap.data() as any;
              const rec: FirestoreUserRecord = { id: docSnap.id, uid: data.uid || docSnap.id, ...data };
              const key = rec.uid || rec.id || '';
              if (key) mergedUsersById.set(key, rec);
            });
          } else {
            collectedWarnings.push(`Firestore Client users: ${usersRes.reason?.message || 'Accès refusé'}`);
          }

          if (deliveriesRes.status === 'fulfilled') {
            hasAnyRemoteSource = true;
            deliveriesRes.value.docs.forEach((docSnap) => {
              const mapped = mapFirestoreDeliveryToOrder(docSnap.data(), docSnap.id);
              if (mapped.id) mergedDeliveriesByNormId.set(mapped.id.replace(/^#/, ''), mapped);
            });
          } else {
            collectedWarnings.push(`Firestore Client deliveries: ${deliveriesRes.reason?.message || 'Accès refusé'}`);
          }

          if (missionsRes.status === 'fulfilled') {
            hasAnyRemoteSource = true;
            missionsRes.value.docs.forEach((docSnap) => {
              const mapped = mapPriorityMissionToOrder(docSnap.data(), docSnap.id);
              const norm = mapped.id.replace(/^#/, '');
              if (norm && !mergedDeliveriesByNormId.has(norm)) {
                mergedDeliveriesByNormId.set(norm, mapped);
              }
            });
          } else {
            collectedWarnings.push(`Firestore Client priority_missions: ${missionsRes.reason?.message || 'Accès refusé'}`);
          }

          if (kycRes.status === 'fulfilled') {
            hasAnyRemoteSource = true;
            kycRes.value.docs.forEach((docSnap) => {
              const mapped = mapFirestoreKycToRequest(docSnap.data(), docSnap.id);
              if (mapped.id) mergedKycById.set(mapped.id, mapped);
            });
          } else {
            collectedWarnings.push(`Firestore Client kyc: ${kycRes.reason?.message || 'Accès refusé'}`);
          }
        } catch (fsErr: any) {
          collectedWarnings.push(`Erreur Client Firestore: ${fsErr?.message || fsErr}`);
        }
      }

      setAdminSyncWarnings(collectedWarnings);

      const finalUsers = Array.from(mergedUsersById.values());
      const finalDeliveries = Array.from(mergedDeliveriesByNormId.values());
      const finalKyc = Array.from(mergedKycById.values());

      if (hasAnyRemoteSource) {
        applyRemoteAdminSnapshot(
          finalUsers,
          finalDeliveries.length > 0 ? finalDeliveries : undefined,
          finalKyc
        );
        setLastAdminSyncAt(new Date().toISOString());
        if (!silent) {
          showToast(
            `Synchronisation terminée : ${finalUsers.length} compte(s) et ${finalDeliveries.length} course(s) chargés.`,
            'success'
          );
        }
      } else if (!silent) {
        showToast('Connectez-vous avec le compte Super-Admin vérifié pour synchroniser Firestore.', 'error');
      }
    } catch (err: any) {
      setAdminSyncWarnings([err?.message || 'Erreur inattendue de synchronisation']);
      if (!silent) {
        showToast('Synchronisation distante indisponible pour le moment.', 'error');
      }
    } finally {
      setIsSyncingAdminData(false);
    }
  };

  // Real-time Firestore subscriptions for Admin Console (users, deliveries, priority_missions, kyc)
  useEffect(() => {
    if (!isAdminAuthenticated || !firebaseUser) return;

    if (!isDirectorModeActive) {
      refreshAdminData(true);
    }

    const unsubscribers: Array<() => void> = [];
    const appendSyncWarning = (label: string, err: any) => {
      const msg = `${label}: ${err?.message || err}`;
      setAdminSyncWarnings((prev) => (prev.includes(msg) ? prev : [...prev, msg]));
    };

    try {
      const unsubUsers = onSnapshot(
        query(collection(db, 'users'), limit(200)),
        (snapshot) => {
          const remoteUsers: FirestoreUserRecord[] = snapshot.docs.map((d) => ({
            id: d.id,
            ...(d.data() as any),
          }));
          applyRemoteAdminSnapshot(remoteUsers);
          setLastAdminSyncAt(new Date().toISOString());
        },
        (err) => appendSyncWarning('Écouteur Admin users', err)
      );
      unsubscribers.push(unsubUsers);
    } catch {}

    if (!isDirectorModeActive) {
      unsubscribers.push(
        attachOrderedSnapshotWithFallback(
          query(collection(db, 'deliveries'), orderBy('createdAt', 'desc'), limit(200)),
          query(collection(db, 'deliveries'), limit(200)),
          (snapshot) => {
            if (isDirectorModeActive && currentRoleRef.current === 'vendeur') return;
            const remoteDeliveries = snapshot.docs.map((d: any) => mapFirestoreDeliveryToOrder(d.data(), d.id));
            applyRemoteAdminSnapshot([], remoteDeliveries);
          },
          (err) => appendSyncWarning('Écouteur Admin deliveries', err),
          'Écouteur Admin deliveries'
        ),
        attachOrderedSnapshotWithFallback(
          query(collection(db, 'priority_missions'), orderBy('createdAt', 'desc'), limit(200)),
          query(collection(db, 'priority_missions'), limit(200)),
          (snapshot) => {
            if (isDirectorModeActive && currentRoleRef.current === 'vendeur') return;
            const remoteMissions = snapshot.docs.map((d: any) => mapPriorityMissionToOrder(d.data(), d.id));
            setDeliveries((prev) => {
              const byNormId = new Map<string, DeliveryOrder>();
              prev.forEach((d) => byNormId.set(d.id.replace(/^#/, ''), d));
              remoteMissions.forEach((pm: DeliveryOrder) => {
                const norm = pm.id.replace(/^#/, '');
                byNormId.set(norm, mergeDeliveryRecords(byNormId.get(norm), pm));
              });
              return Array.from(byNormId.values()).sort(
                (a, b) => parseOrderTimeMs(b.createdAt) - parseOrderTimeMs(a.createdAt)
              );
            });
          },
          (err) => appendSyncWarning('Écouteur Admin priority_missions', err),
          'Écouteur Admin priority_missions'
        )
      );
    }

    try {
      const unsubKyc = onSnapshot(
        query(collection(db, 'kyc'), limit(200)),
        (snapshot) => {
          const remoteKyc = snapshot.docs.map((d) => mapFirestoreKycToRequest(d.data(), d.id));
          applyRemoteAdminSnapshot([], undefined, remoteKyc);
        },
        (err) => appendSyncWarning('Écouteur Admin kyc', err)
      );
      unsubscribers.push(unsubKyc);
    } catch {}

    return () => {
      unsubscribers.forEach((unsub) => {
        try {
          unsub();
        } catch {}
      });
    };
  }, [isAdminAuthenticated, firebaseUser?.uid, isDirectorModeActive]);

  // Keep per-merchant order count & COD volume dynamically accurate when deliveries update
  useEffect(() => {
    setMerchants((prev) => {
      const enriched = enrichMerchantsWithDeliveries(prev, deliveries);
      const changed = enriched.some(
        (m, idx) =>
          m.totalOrders !== prev[idx]?.totalOrders ||
          m.totalVolumeFCFA !== prev[idx]?.totalVolumeFCFA
      );
      return changed ? enriched : prev;
    });
  }, [deliveries]);

  const simulateNewPriorityMission = async () => {
    const simNum = secureRandomInt(1000, 10000);
    const communes = ['Haie Vive', 'Ganhi', 'Cadjehoun', 'Akpakpa', 'Fidjrossè', 'Godomey', 'Calavi'];
    const pickup = communes[secureRandomInt(0, 3)];
    const dropoff = communes[3 + secureRandomInt(0, 4)];
    const cod = secureRandomInt(0, 10) > 3 ? 12000 + secureRandomInt(0, 15) * 1000 : 0;
    const storeNames = ['Mode & Élégance Cotonou', 'TechZone Bénin', 'Parfumerie Divine', 'Pharmacie Haie Vive'];
    const store = storeNames[secureRandomInt(0, storeNames.length)];

    const created = await createDelivery({
      clientName: 'Client Express ' + simNum,
      clientPhone: '+229 97 ' + secureRandomInt(100000, 1000000),
      itemDescription: 'Commande Prioritaire VIP',
      itemValueCOD: cod,
      deliveryType: 'urgent',
      pickupLocation: {
        name: store,
        address: `${pickup}, Cotonou`,
        commune: pickup
      },
      dropoffLocation: {
        name: 'Client Express ' + simNum,
        address: `${dropoff}, Bénin`,
        commune: dropoff
      },
      status: 'en_attente'
    });

    if (created) {
      showToast(`Mission prioritaire ${created.id} publiée via le serveur (${created.deliveryFee.toLocaleString('fr-FR')} FCFA) !`, 'success');
    }
  };

  const showToast = (text: string, type: 'success' | 'info' | 'error' = 'success') => {
    setToastMessage({ text, type });
    setTimeout(() => setToastMessage(null), 3500);
  };
  showToastRef.current = showToast;

  const addAuditLog = (type: SystemAuditLog['type'], title: string, details: string) => {
    const newLog: SystemAuditLog = {
      id: 'log-' + Date.now(),
      timestamp: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      type,
      title,
      details
    };
    setAuditLogs(prev => [newLog, ...prev]);
  };

  const logout = async () => {
    const prevRole = currentRole;
    const targetView: AppView =
      prevRole === 'admin' ? 'landing' : prevRole === 'livreur' ? 'login_livreur' : 'login_vendeur';
    clearAllSessionCaches();
    lastAuthUidRef.current = null;
    setIsEmailVerified(false);
    setIsAdminSessionUnlocked(false);
    setIsDirectorModeActive(false);
    setDirectorTargetId(null);
    setDirectorTargetName(null);
    setDeliveryDraft(null);
    setPriorityMissionAlert(null);
    setAdminSyncWarnings([]);
    setDeliveries([]);
    setCouriers([]);
    setMerchants([]);
    setKycRequests([]);
    setNotifications([]);
    setChatMessages([]);
    setSelectedDelivery(null);
    setCompatibleParcels([]);
    setActiveTourMeta(null);
    setMerchantSettings(INITIAL_MERCHANT_SETTINGS);
    setCourierSettings(INITIAL_COURIER_SETTINGS);
    setViewHistory([]);
    React.startTransition(() => {
      setFirebaseUser(null);
      setUserProfile(null);
      setCurrentViewState(targetView);
    });
    syncBrowserUrlForView(targetView, true);
    try {
      await logoutUser();
    } catch (err) {
      console.error('Erreur déconnexion:', err);
    }
    showToast('Session déconnectée avec succès.', 'info');
  };

  const loadEligibleCouriers = React.useCallback(async (): Promise<Courier[]> => {
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.emailVerified) return couriers;
    try {
      const token = await activeUser.getIdToken();
      const res = await fetch('/api/couriers/eligible', {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && Array.isArray(data.couriers)) {
        const list: Courier[] = data.couriers;
        setCouriers(list);
        return list;
      }
    } catch (err) {
      console.warn('Notice chargement livreurs éligibles:', err);
    }
    return couriers;
  }, [couriers]);

  useEffect(() => {
    if (!firebaseUser?.emailVerified || !isEmailVerified || !userProfile) return;
    if (userProfile.role === 'vendeur' || isAdminAuthenticated) {
      void loadEligibleCouriers();
    }
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, isEmailVerified, userProfile?.role, isAdminAuthenticated]);

  useEffect(() => {
    if (!firebaseUser?.emailVerified || !isEmailVerified || !userProfile) return;
    const shouldPollCouriers =
      (userProfile.role === 'vendeur' &&
        (currentView === 'vendeur_new_delivery' ||
          currentView === 'vendeur_dashboard' ||
          currentView === 'vendeur_tracking')) ||
      (isAdminAuthenticated && currentView === 'admin_console');
    if (!shouldPollCouriers) return;
    const intervalId = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadEligibleCouriers();
    }, 60000);
    return () => window.clearInterval(intervalId);
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, isEmailVerified, userProfile?.role, isAdminAuthenticated, currentView, loadEligibleCouriers]);

  const applyServerDispatchPatchToOrder = React.useCallback((orderId: string, patch: any) => {
    const normTarget = orderId.replace(/^#/, '');
    setDeliveries((prev) =>
      prev.map((ord) => {
        if (ord.id === orderId || ord.id.replace(/^#/, '') === normTarget) {
          return {
            ...ord,
            ...(patch.status ? { status: patch.status } : {}),
            ...(patch.statusNote ? { statusNote: patch.statusNote } : {}),
            ...(patch.dispatchState !== undefined ? { dispatchState: patch.dispatchState } : {}),
            ...(patch.dispatchMode !== undefined ? { dispatchMode: patch.dispatchMode } : {}),
            ...(patch.preferredCourierId !== undefined ? { preferredCourierId: patch.preferredCourierId } : {}),
            ...(patch.preferredCourierName !== undefined ? { preferredCourierName: patch.preferredCourierName } : {}),
            ...(patch.targetCourierId !== undefined ? { targetCourierId: patch.targetCourierId } : {}),
            ...(patch.targetCourierName !== undefined ? { targetCourierName: patch.targetCourierName } : {}),
            ...(patch.targetCourierDistanceKm !== undefined ? { targetCourierDistanceKm: patch.targetCourierDistanceKm } : {}),
            ...(patch.targetIsPreferred !== undefined ? { targetIsPreferred: patch.targetIsPreferred } : {}),
            ...(Array.isArray(patch.candidateQueue) ? { candidateQueue: patch.candidateQueue } : {}),
            ...(Array.isArray(patch.rejectedCourierIds) ? { rejectedCourierIds: patch.rejectedCourierIds } : {}),
            ...(Array.isArray(patch.expiredCourierIds) ? { expiredCourierIds: patch.expiredCourierIds } : {}),
            ...(patch.offerAttempt !== undefined ? { offerAttempt: patch.offerAttempt } : {}),
            ...(patch.offerTimeoutSeconds !== undefined ? { offerTimeoutSeconds: patch.offerTimeoutSeconds } : {}),
            ...(patch.offerStartedAt !== undefined ? { offerStartedAt: patch.offerStartedAt } : {}),
            ...(patch.offerExpiresAt !== undefined ? { offerExpiresAt: patch.offerExpiresAt } : {}),
            ...(patch.dispatchFailureReason !== undefined ? { dispatchFailureReason: patch.dispatchFailureReason } : {}),
          };
        }
        return ord;
      })
    );
    setSelectedDelivery((prev) => {
      if (prev && (prev.id === orderId || prev.id.replace(/^#/, '') === normTarget)) {
        return {
          ...prev,
          ...(patch.status ? { status: patch.status } : {}),
          ...(patch.statusNote ? { statusNote: patch.statusNote } : {}),
          ...(patch.dispatchState !== undefined ? { dispatchState: patch.dispatchState } : {}),
          ...(patch.targetCourierId !== undefined ? { targetCourierId: patch.targetCourierId } : {}),
          ...(patch.targetCourierName !== undefined ? { targetCourierName: patch.targetCourierName } : {}),
          ...(patch.targetCourierDistanceKm !== undefined ? { targetCourierDistanceKm: patch.targetCourierDistanceKm } : {}),
          ...(patch.targetIsPreferred !== undefined ? { targetIsPreferred: patch.targetIsPreferred } : {}),
          ...(Array.isArray(patch.candidateQueue) ? { candidateQueue: patch.candidateQueue } : {}),
          ...(patch.offerAttempt !== undefined ? { offerAttempt: patch.offerAttempt } : {}),
          ...(patch.offerTimeoutSeconds !== undefined ? { offerTimeoutSeconds: patch.offerTimeoutSeconds } : {}),
          ...(patch.offerStartedAt !== undefined ? { offerStartedAt: patch.offerStartedAt } : {}),
          ...(patch.offerExpiresAt !== undefined ? { offerExpiresAt: patch.offerExpiresAt } : {}),
          ...(patch.dispatchFailureReason !== undefined ? { dispatchFailureReason: patch.dispatchFailureReason } : {}),
        };
      }
      return prev;
    });
  }, []);

  const runClientFallbackDispatch = async (
    _order: DeliveryOrder,
    _cleanDocId: string,
    _opts?: { preferredCourierId?: string | null; offerTimeoutSeconds?: number; rejectedCourierIds?: string[]; expiredCourierIds?: string[] }
  ): Promise<boolean> => {
    // P0-4: Dispatch queue and courier assignment writes are strictly server-only.
    // Never write dispatch state or targetCourierId directly from the client.
    showToast("Service d'attribution temporairement indisponible. Veuillez réessayer.", 'error');
    return false;
  };

  const triggerStartDispatch = async (
    order: DeliveryOrder,
    cleanDocId: string,
    opts?: { dispatchMode?: 'open' | 'auto'; relaunch?: boolean; preferredCourierId?: string | null; offerTimeoutSeconds?: number }
  ) => {
    const activeUser = auth.currentUser;
    if (!activeUser) return;
    try {
      const token = await activeUser.getIdToken();
      const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}/dispatch/start`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          dispatchMode: opts?.dispatchMode,
          relaunch: Boolean(opts?.relaunch),
          preferredCourierId: opts?.preferredCourierId,
          offerTimeoutSeconds: opts?.offerTimeoutSeconds,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        const patch = {
          dispatchMode: data.dispatchMode || opts?.dispatchMode || 'auto',
          dispatchState: data.dispatchState,
          targetCourierId: data.targetCourierId ?? null,
          targetCourierName: data.targetCourierName ?? null,
          targetCourierDistanceKm: data.targetCourierDistanceKm ?? null,
          targetIsPreferred: Boolean(data.targetIsPreferred),
          candidateQueue: data.candidateQueue || [],
          rejectedCourierIds: data.rejectedCourierIds || [],
          expiredCourierIds: data.expiredCourierIds || [],
          offerAttempt: data.offerAttempt || 0,
          offerTimeoutSeconds: data.offerTimeoutSeconds || DEFAULT_OFFER_TIMEOUT_SECONDS,
          offerStartedAt: data.offerStartedAt ?? null,
          offerExpiresAt: data.offerExpiresAt ?? null,
          dispatchFailureReason: data.dispatchFailureReason ?? null,
          statusNote: data.statusNote,
        };
        applyServerDispatchPatchToOrder(order.id, patch);
        if (data.dispatchState === 'open') {
          showToast(
            typeof data.notifiedCourierCount === 'number' && data.notifiedCourierCount > 0
              ? `Course diffusée à ${data.notifiedCourierCount} livreur(s) vérifié(s) en ligne — premier arrivé, premier servi.`
              : 'Course publiée et ouverte à tous les livreurs vérifiés dès leur mise en ligne.',
            'success'
          );
        } else if (data.dispatchState === 'offered' && data.targetCourierName) {
          showToast(
            data.targetIsPreferred
              ? `Offre envoyée en priorité à votre livreur préféré : ${data.targetCourierName}.`
              : `Livreur le plus proche contacté : ${data.targetCourierName}${typeof data.targetCourierDistanceKm === 'number' ? ` (${data.targetCourierDistanceKm.toFixed(1)} km)` : ''}.`,
            'success'
          );
        } else {
          showToast(
            data.message || 'Course sauvegardée en attente : aucun livreur actif avec GPS valide disponible pour l’instant. Cliquez sur « Relancer la recherche ».',
            'info'
          );
        }
        return;
      }
      if (res.status === 503 || data?.code === 'IAM_PERMISSION_DENIED') {
        await runClientFallbackDispatch(order, cleanDocId, opts);
        return;
      }
      if (!res.ok) {
        showToast(data?.error || 'Impossible de démarrer l’attribution.', 'error');
      }
    } catch {
      await runClientFallbackDispatch(order, cleanDocId, opts);
    }
  };

  const relaunchDeliveryDispatch = async (
    orderId: string,
    options?: { dispatchMode?: 'open' | 'auto'; preferredCourierId?: string | null; offerTimeoutSeconds?: number }
  ) => {
    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
    const order = deliveriesRef.current.find((d) => d.id === orderId || d.id.replace(/^#/, '') === cleanDocId);
    if (!order) return;
    const mode: 'open' | 'auto' =
      options?.dispatchMode || (order.dispatchMode === 'open' ? 'open' : 'open');
    await triggerStartDispatch(order, cleanDocId, {
      dispatchMode: mode,
      relaunch: true,
      preferredCourierId: options?.preferredCourierId !== undefined ? options.preferredCourierId : (order.preferredCourierId ?? merchantSettings.preferredCourierId ?? null),
      offerTimeoutSeconds: options?.offerTimeoutSeconds ?? order.offerTimeoutSeconds ?? merchantSettings.dispatchOfferTimeoutSeconds,
    });
  };

  const advanceExpiredOffer = React.useCallback(async (orderId: string) => {
    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId || advancingOffersRef.current.has(cleanDocId)) return;
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.emailVerified) return;
    advancingOffersRef.current.add(cleanDocId);
    try {
      const token = await activeUser.getIdToken();
      const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}/dispatch/advance`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({}),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success && !data.unchanged) {
        applyServerDispatchPatchToOrder(orderId, {
          dispatchState: data.dispatchState,
          targetCourierId: data.targetCourierId ?? null,
          targetCourierName: data.targetCourierName ?? null,
          targetCourierDistanceKm: data.targetCourierDistanceKm ?? null,
          targetIsPreferred: Boolean(data.targetIsPreferred),
          candidateQueue: data.candidateQueue || [],
          expiredCourierIds: data.expiredCourierIds || [],
          offerAttempt: data.offerAttempt || 0,
          offerTimeoutSeconds: data.offerTimeoutSeconds || DEFAULT_OFFER_TIMEOUT_SECONDS,
          offerStartedAt: data.offerStartedAt ?? null,
          offerExpiresAt: data.offerExpiresAt ?? null,
          dispatchFailureReason: data.dispatchFailureReason ?? null,
          statusNote: data.statusNote,
        });
      }
    } catch {
    } finally {
      advancingOffersRef.current.delete(cleanDocId);
    }
  }, [applyServerDispatchPatchToOrder]);

  // Automatic sequential queue advancement when active offer expires
  useEffect(() => {
    if (!firebaseUser || !firebaseUser.emailVerified) return;
    const interval = setInterval(() => {
      const now = Date.now();
      const activeUid = firebaseUser.uid;
      for (const ord of deliveriesRef.current) {
        if (
          ord.status === 'en_attente' &&
          ord.dispatchState === 'offered' &&
          typeof ord.offerExpiresAt === 'number' &&
          now >= ord.offerExpiresAt &&
          (ord.merchantId === activeUid || ord.targetCourierId === activeUid || isAdminAuthenticated)
        ) {
          void advanceExpiredOffer(ord.id);
        }
      }
    }, 3000);
    return () => clearInterval(interval);
  }, [firebaseUser?.uid, firebaseUser?.emailVerified, isAdminAuthenticated, advanceExpiredOffer]);

  const createDelivery = async (
    newOrderData: Partial<DeliveryOrder>,
    options?: {
      clientEmail?: string;
      dispatchMode?: 'open' | 'auto' | 'direct';
      preferredCourierId?: string | null;
      offerTimeoutSeconds?: number;
      manualDeliveryFeeOverride?: number;
    }
  ): Promise<DeliveryOrder | null> => {
    const authenticatedMerchantUid =
      (isDirectorModeActive && isAdminAuthenticated && directorTargetId)
        ? directorTargetId
        : (auth.currentUser?.uid || firebaseUser?.uid || userProfile?.uid);

    if (!auth.currentUser || !authenticatedMerchantUid) {
      showToast('Authentification vendeur requise pour créer une livraison.', 'error');
      return null;
    }
    if (!auth.currentUser.emailVerified) {
      showToast('Veuillez confirmer votre adresse e-mail avant de publier une livraison.', 'error');
      return null;
    }
    if (featureFlags.allowNewOrders === false && !isAdminAuthenticated) {
      showToast('La création de nouvelles livraisons est temporairement suspendue par l\'administration.', 'error');
      return null;
    }

    const requestedDeliveryType: 'standard' | 'express' | 'urgent' =
      featureFlags.allowPriorityDeliveries === false
        ? 'standard'
        : newOrderData.deliveryType || 'standard';
    const requestedVehicleCategory = newOrderData.vehicleCategory || 'moto';
    const courierObj = newOrderData.courier || undefined;
    const resolvedDispatchMode: 'open' | 'auto' | 'direct' =
      courierObj || options?.dispatchMode === 'direct'
        ? 'direct'
        : options?.dispatchMode === 'open'
        ? 'open'
        : 'auto';
    const resolvedPreferredCourierId =
      resolvedDispatchMode !== 'auto'
        ? null
        : options?.preferredCourierId !== undefined
        ? options.preferredCourierId
        : (merchantSettings.preferredCourierId || null);
    const preferredCourierEntity = resolvedPreferredCourierId
      ? couriers.find((c) => c.id === resolvedPreferredCourierId)
      : undefined;
    const resolvedPreferredCourierName = preferredCourierEntity?.name || merchantSettings.preferredCourierName || null;
    const resolvedTimeoutSec = clampOfferTimeoutSeconds(
      options?.offerTimeoutSeconds ?? merchantSettings.dispatchOfferTimeoutSeconds ?? DEFAULT_OFFER_TIMEOUT_SECONDS
    );
    const resolvedStoreName =
      merchantSettings.storeName?.trim() ||
      newOrderData.pickupLocation?.name?.trim() ||
      userProfile?.storeName?.trim() ||
      'Ma Boutique';

    const requestBody: Record<string, any> = {
      ...(isAdminAuthenticated && authenticatedMerchantUid !== auth.currentUser.uid
        ? { merchantId: authenticatedMerchantUid }
        : {}),
      clientName: newOrderData.clientName?.trim() || '',
      clientPhone: newOrderData.clientPhone?.trim() || '',
      clientNote: newOrderData.clientNote?.trim() || '',
      channel: newOrderData.channel || 'WhatsApp',
      pickupLocation: newOrderData.pickupLocation || {
        name: resolvedStoreName,
        address: merchantSettings.defaultPickupAddress || merchantSettings.storeCommune || 'Cotonou',
        commune: merchantSettings.storeCommune || 'Cotonou - Haie Vive',
      },
      dropoffLocation: newOrderData.dropoffLocation || {
        name: newOrderData.clientName?.trim() || 'Client',
        address: 'Cotonou, Bénin',
        commune: 'Cotonou - Haie Vive',
      },
      itemDescription: newOrderData.itemDescription?.trim() || 'Colis',
      itemWeightKg: typeof newOrderData.itemWeightKg === 'number' ? newOrderData.itemWeightKg : 1,
      itemFormat: newOrderData.itemFormat || 'M',
      isFragile: Boolean(newOrderData.isFragile),
      itemValueCOD: typeof newOrderData.itemValueCOD === 'number' ? Math.round(newOrderData.itemValueCOD) : 0,
      customerPaymentMode:
        newOrderData.customerPaymentMode === 'delivery_fee_online'
          ? 'delivery_fee_online'
          : newOrderData.customerPaymentMode === 'full_online' || newOrderData.customerPaymentMode === 'online'
            ? 'full_online'
            : 'cash_on_delivery',
      deliveryType: requestedDeliveryType,
      vehicleCategory: requestedVehicleCategory,
      ...(featureFlags.allowPromotions !== false && newOrderData.promoCode?.trim()
        ? { promoCode: newOrderData.promoCode.trim() }
        : {}),
      dispatchMode: resolvedDispatchMode,
      preferredCourierId: resolvedPreferredCourierId,
      preferredCourierName: resolvedPreferredCourierName,
      offerTimeoutSeconds: resolvedTimeoutSec,
      ...(courierObj?.id ? { courierId: courierObj.id } : {}),
      ...(isAdminAuthenticated && typeof options?.manualDeliveryFeeOverride === 'number'
        ? { manualDeliveryFeeOverride: options.manualDeliveryFeeOverride }
        : {}),
    };

    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/deliveries', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(requestBody),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.delivery) {
        showToast(data?.error || 'Impossible d\'enregistrer la livraison sur le serveur.', 'error');
        return null;
      }

      const rawDelivery = data.delivery;
      const serverDelivery: DeliveryOrder = {
        ...rawDelivery,
        createdAt:
          rawDelivery.createdAtIso ||
          (typeof rawDelivery.createdAt === 'number'
            ? new Date(rawDelivery.createdAt).toISOString()
            : String(rawDelivery.createdAt || new Date().toISOString())),
        ...(typeof data.otpCode === 'string' ? { otpCode: data.otpCode } : {}),
      };

      const newId = serverDelivery.id;
      const cleanDocId = newId.replace(/[^a-zA-Z0-9_-]/g, '');

      setDeliveries((prev) => {
        const scopedPrev =
          isAdminAuthenticated && !isDirectorModeActive
            ? prev
            : prev.filter((d) => isOrderOwnedByVendor(d, authenticatedMerchantUid));
        return [serverDelivery, ...scopedPrev.filter((d) => d.id !== newId)];
      });
      setSelectedDelivery(serverDelivery);
      setDeliveryDraft(null);

      if (typeof data.otpCode === 'string') {
        setPrivateOtps((prev) => ({ ...prev, [newId]: data.otpCode }));
      }

      addAuditLog(
        'system',
        'Nouvelle course créée',
        `Commande ${newId} certifiée serveur (${serverDelivery.deliveryFee.toLocaleString('fr-FR')} FCFA) pour ${serverDelivery.clientName}`
      );

      const cleanClientEmail = options?.clientEmail?.trim();
      if (cleanClientEmail && typeof data.otpCode === 'string') {
        const emailRes = await notifyClientDeliveryOtp({
          orderId: newId,
          clientEmail: cleanClientEmail,
          clientName: serverDelivery.clientName,
        });
        if (emailRes.success) {
          showToast(emailRes.message || `Code OTP transmis par e-mail à ${cleanClientEmail}.`, 'success');
        } else {
          showToast(emailRes.error || `Course créée, mais échec d'envoi de l'OTP à ${cleanClientEmail}.`, 'info');
        }
      }

      const shouldTriggerDispatch =
        !serverDelivery.courier &&
        serverDelivery.status === 'en_attente' &&
        (resolvedDispatchMode === 'open' || resolvedDispatchMode === 'auto');
      if (shouldTriggerDispatch) {
        await triggerStartDispatch(serverDelivery, cleanDocId, {
          dispatchMode: resolvedDispatchMode,
          preferredCourierId: resolvedPreferredCourierId,
          offerTimeoutSeconds: resolvedTimeoutSec,
        });
      }

      if (serverDelivery.merchantEmail || userProfile?.email) {
        void sendPlatformNotification({
          eventType: 'delivery_created',
          recipientEmail: serverDelivery.merchantEmail || userProfile?.email || '',
          recipientName: serverDelivery.merchantStoreName || userProfile?.fullName || 'Commerçant',
          details: {
            orderId: serverDelivery.id,
            pickupName: serverDelivery.pickupLocation.name,
            dropoffCommune: serverDelivery.dropoffLocation.commune,
            feeFCFA: serverDelivery.deliveryFee,
            codFCFA: serverDelivery.itemValueCOD,
          },
        });
      }

      if (serverDelivery.courier) {
        showToast(
          `Commande ${newId} créée (${serverDelivery.deliveryFee.toLocaleString('fr-FR')} FCFA) et assignée à ${serverDelivery.courier.name}.`,
          'success'
        );
      } else if (!shouldTriggerDispatch) {
        showToast(
          `Commande ${newId} enregistrée (${serverDelivery.deliveryFee.toLocaleString('fr-FR')} FCFA).`,
          'info'
        );
      }

      return serverDelivery;
    } catch (err: any) {
      console.error('Erreur création sécurisée livraison:', err?.message || err);
      showToast('Erreur réseau lors de l\'enregistrement sécurisé de la livraison.', 'error');
      return null;
    }
  };

  const selectActiveCourier = (courierOrId: Courier | string) => {
    const courierObj = typeof courierOrId === 'string'
      ? couriers.find(c => c.id === courierOrId || c.name.toLowerCase() === courierOrId.toLowerCase())
      : courierOrId;
    if (courierObj) {
      setSelectedCourier(courierObj);
      setCourierSettings(prev => ({
        ...prev,
        fullName: courierObj.name,
        phone: courierObj.phone,
        email: courierObj.email || prev.email,
        vehicleType: courierObj.vehicle || prev.vehicleType,
        vehiclePlate: courierObj.vehiclePlate || prev.vehiclePlate,
        parkingBaseAddress: courierObj.zone || prev.parkingBaseAddress,
      }));
      if (userProfile && userProfile.role === 'livreur') {
        setUserProfile(prev => prev ? ({ ...prev, fullName: courierObj.name, phone: courierObj.phone }) : null);
      }
      showToast(`Profil livreur actif : ${courierObj.name}`, 'info');
    }
  };

  const acceptDelivery = async (orderId: string, customCourier?: Courier) => {
    const isCourierLoggedIn =
      (currentRole === 'livreur' || userProfile?.role === 'livreur') &&
      firebaseUser != null &&
      userProfile != null;

    if (!isCourierLoggedIn && !isDirectorModeActive) {
      showToast("Accès refusé : Vous devez être connecté à un compte livreur actif pour accepter une commande.", "error");
      setCurrentView('login_livreur');
      return;
    }

    if (
      isUserMasterAdmin &&
      userProfile?.role !== 'livreur' &&
      !isDirectorModeActive
    ) {
      showToast(
        "Mode supervision administrateur : connectez-vous avec un compte livreur vérifié pour accepter cette course.",
        'info'
      );
      return;
    }

    const authenticatedCourierUid = auth.currentUser?.uid || firebaseUser?.uid;
    if (!authenticatedCourierUid) {
      showToast('Session Firebase Auth non valide. Veuillez vous connecter pour accepter cette course.', 'error');
      return;
    }

    const activeCourierUid = userProfile?.uid || authenticatedCourierUid;
    const isKycApproved =
      Boolean(customCourier?.isKycVerified && customCourier.id === activeCourierUid) ||
      Boolean(selectedCourier?.isKycVerified && selectedCourier.id === activeCourierUid) ||
      Boolean(userProfile?.isKycVerified || userProfile?.kycStatus === 'valide') ||
      Boolean(courierSettings.isKycVerified || courierSettings.kycStatus === 'valide') ||
      kycRequests.some(
        (k) => k.courierId === activeCourierUid && k.status === 'valide'
      );

    if (!isKycApproved) {
      showToast(
        "Contrôle KYC Obligatoire : Vous ne pouvez pas accepter de mission tant que votre dossier d'identité n'est pas accrédité par l'administration LivraLink.",
        'error'
      );
      setIsKYCModalOpen(true);
      return;
    }

    let courier: Courier;
    if (customCourier) {
      courier = { ...customCourier, id: authenticatedCourierUid, status: 'en_course' };
    } else {
      let activeName = 'Coursier LivraLink';
      let activePhone = courierSettings.phone || '';
      let activeEmail = courierSettings.email || '';
      let activeVehicle = courierSettings.vehicleType || 'Moto 125cc';
      let activePlate = courierSettings.vehiclePlate || '';

      if (userProfile && userProfile.role === 'livreur' && userProfile.fullName) {
        activeName = userProfile.fullName;
        activePhone = userProfile.phone || courierSettings.phone || '';
        activeEmail = userProfile.email || courierSettings.email || '';
        activeVehicle = userProfile.vehicleType || courierSettings.vehicleType || 'Moto 125cc';
      } else if (selectedCourier && selectedCourier.name) {
        activeName = selectedCourier.name;
        activePhone = selectedCourier.phone || courierSettings.phone || '';
        activeEmail = selectedCourier.email || courierSettings.email || '';
        activeVehicle = selectedCourier.vehicle || courierSettings.vehicleType || 'Moto 125cc';
        activePlate = selectedCourier.vehiclePlate || courierSettings.vehiclePlate || '';
      }

      const initials = activeName
        .split(' ')
        .map(n => n[0])
        .filter(Boolean)
        .join('')
        .toUpperCase()
        .substring(0, 2) || 'CR';

      const match = couriers.find(
        c =>
          c.id === authenticatedCourierUid ||
          c.name.trim().toLowerCase() === activeName.trim().toLowerCase() ||
          (c.email && activeEmail && c.email.toLowerCase() === activeEmail.toLowerCase())
      );

      if (match) {
        courier = {
          ...match,
          id: authenticatedCourierUid,
          name: activeName,
          phone: activePhone,
          email: activeEmail,
          avatarInitials: initials,
          vehicle: activeVehicle || match.vehicle,
          status: 'en_course',
        };
      } else {
        courier = {
          id: authenticatedCourierUid,
          name: activeName,
          phone: activePhone,
          email: activeEmail,
          avatarInitials: initials,
          rating: 5.0,
          totalDeliveries: 0,
          vehicle: activeVehicle,
          vehiclePlate: activePlate,
          zone: courierSettings.parkingBaseAddress || 'Cotonou',
          distanceKm: 0.9,
          etaMinutes: 5,
          status: 'en_course',
          courierWalletBalanceFCFA: 0,
          priceFCFA: 100,
          commissionFCFA: 0,
          netEarningFCFA: 100,
          badge: 'Livreur Vérifié',
          isKycVerified: true,
          createdAt: new Date().toISOString(),
        };
      }
    }

    const targetOrderForAccept =
      deliveriesRef.current.find((d) => d.id === orderId) ||
      deliveries.find((d) => d.id === orderId);
    const cleanDocId =
      targetOrderForAccept?.firestoreDocId || orderId.replace(/[^a-zA-Z0-9_-]/g, '');
    const missionDocRef = doc(db, 'priority_missions', cleanDocId);
    const deliveryDocRef = doc(db, 'deliveries', cleanDocId);
    const safeCourierName = (courier.name || userProfile?.fullName || 'Livreur Partenaire').slice(0, 128);
    const nowEpoch = Date.now();
    const nowIso = new Date().toISOString();

    let acceptedViaBackend = false;
    if (auth.currentUser && !isDirectorModeActive) {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}/dispatch/respond`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ action: 'accept' }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
          acceptedViaBackend = true;
        } else if (res.status !== 503 && data?.code !== 'IAM_PERMISSION_DENIED') {
          if (data?.code === 'ALREADY_ASSIGNED') {
            showToast("Cette mission vient d'être prise par un autre livreur.", 'error');
          } else if (data?.code === 'OFFER_EXPIRED') {
            showToast("Le délai de réponse pour cette proposition a expiré. Elle a été transférée au livreur suivant.", 'error');
            setDeliveries((prev) => prev.filter((d) => d.id !== orderId && d.id.replace(/^#/, '') !== cleanDocId));
          } else if (data?.code === 'NOT_TARGETED_COURIER') {
            showToast("Cette proposition est actuellement réservée à un autre livreur.", 'error');
            setDeliveries((prev) => prev.filter((d) => d.id !== orderId && d.id.replace(/^#/, '') !== cleanDocId));
          } else if (data?.code === 'COURIER_BUSY') {
            showToast(
              data?.error ||
                "Terminez votre course active ou activez l’option « Tournées multi-colis » dans vos paramètres.",
              'error'
            );
          } else if (data?.code === 'CAPACITY_EXCEEDED') {
            showToast(data?.error || "Capacité maximale de votre tournée atteinte.", 'error');
          } else {
            showToast(data?.error || "Impossible d'accepter cette proposition.", 'error');
          }
          if (priorityMissionAlert && (priorityMissionAlert.orderId === orderId || priorityMissionAlert.id === orderId)) {
            setPriorityMissionAlert(null);
          }
          return;
        }
      } catch {}
    }

    if (!acceptedViaBackend) {
      try {
        await runTransaction(db, async (transaction) => {
          const [missionSnap, deliverySnap] = await Promise.all([
            transaction.get(missionDocRef),
            transaction.get(deliveryDocRef),
          ]);

          if (!missionSnap.exists() && !deliverySnap.exists()) {
            throw new Error('MISSION_NOT_FOUND');
          }

          if (deliverySnap.exists()) {
            const dData = deliverySnap.data();
            if (dData.status !== 'en_attente' || Boolean(dData.courierId)) {
              throw new Error('MISSION_ALREADY_ASSIGNED');
            }
            if (dData.targetCourierId && dData.targetCourierId !== authenticatedCourierUid && !isDirectorModeActive) {
              throw new Error('NOT_TARGETED_COURIER');
            }
          }

          if (missionSnap.exists()) {
            const mData = missionSnap.data();
            if (mData.status !== 'en_attente' || Boolean(mData.courierId)) {
              throw new Error('MISSION_ALREADY_ASSIGNED');
            }
          }

          if (missionSnap.exists()) {
            transaction.update(missionDocRef, {
              status: 'assignee',
              dispatchState: 'assigned',
              targetCourierId: null,
              targetCourierName: null,
              courierId: authenticatedCourierUid,
              courierName: safeCourierName,
              assignedAt: nowEpoch,
              updatedAt: nowIso,
            });
          }

          if (deliverySnap.exists()) {
            transaction.update(deliveryDocRef, {
              status: 'assignee',
              dispatchState: 'assigned',
              targetCourierId: null,
              targetCourierName: null,
              courierId: authenticatedCourierUid,
              courierName: safeCourierName,
              assignedAt: nowEpoch,
              updatedAt: nowEpoch,
            });
          }
        });
      } catch (err: any) {
        console.error('Erreur transaction acceptation mission:', err?.message || err);
        if (err?.message === 'MISSION_ALREADY_ASSIGNED' || err?.message?.includes('ALREADY_ASSIGNED')) {
          showToast("Cette mission vient d'être prise par un autre livreur.", 'error');
          return;
        }
        if (err?.message === 'NOT_TARGETED_COURIER') {
          showToast("Cette mission est proposée à un autre livreur pour le moment.", 'error');
          return;
        }
        showToast('Impossible de réserver la mission sur le serveur Firestore.', 'error');
        return;
      }
    }

    // Commit local state ONLY AFTER atomic backend/transaction acceptance succeeds
    setSelectedCourier(courier);
    setCourierSettings(prev => ({
      ...prev,
      fullName: courier.name,
      phone: courier.phone,
      email: courier.email || prev.email,
      vehicleType: courier.vehicle || prev.vehicleType,
    }));
    setCouriers(prev => {
      const exists = prev.some(c => c.id === courier.id || c.name.toLowerCase() === courier.name.toLowerCase());
      if (!exists) return [courier, ...prev];
      return prev.map(c => (c.id === courier.id || c.name.toLowerCase() === courier.name.toLowerCase() ? courier : c));
    });

    const nowTime = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    setDeliveries(prev =>
      prev.map(ord => {
        if (ord.id === orderId) {
          const updatedTimeline = ord.timeline.map((step) => {
            if (step.stepNumber === 2) {
              return {
                ...step,
                status: 'completed' as const,
                title: 'Livreur assigné',
                description: `Attribuée à ${courier.name} (${courier.vehicle})`,
                timestamp: nowTime
              };
            }
            if (step.stepNumber === 3) {
              return {
                ...step,
                status: 'completed' as const,
                title: 'Course acceptée',
                description: `Acceptée par le livreur ${courier.name} à ${nowTime}`,
                timestamp: nowTime
              };
            }
            if (step.stepNumber === 4) {
              return {
                ...step,
                status: 'active' as const,
                description: `Livreur (${courier.name}) en route vers le point de collecte`
              };
            }
            return step;
          });

          return {
            ...ord,
            courier,
            courierId: courier.id,
            status: 'acceptee' as const,
            dispatchState: 'assigned',
            targetCourierId: null,
            targetCourierName: null,
            statusNote: `Course acceptée par le livreur (${courier.name}) • En route vers le point de collecte`,
            timeline: updatedTimeline,
          };
        }
        return ord;
      })
    );

    if (priorityMissionAlert && (priorityMissionAlert.orderId === orderId || priorityMissionAlert.id === orderId)) {
      setPriorityMissionAlert(null);
    }

    addAuditLog('system', `Course ${orderId} acceptée`, `Mission prise en charge par le coursier ${courier.name}`);
    addNotification({
      type: 'order_accepted',
      title: 'Mission acceptée par le coursier',
      message: `La course ${orderId} a été prise en charge par ${courier.name} (${courier.vehicle}).`,
      orderId,
      orderDocId: cleanDocId,
      actionView: 'vendeur_tracking'
    });
    if (!acceptedViaBackend) {
      void dispatchTrustedNotification({
        type: 'order_accepted',
        title: 'Mission acceptée par le coursier',
        message: `La course ${orderId} a été prise en charge par ${courier.name} (${courier.vehicle}).`,
        orderId,
        actionView: 'vendeur_tracking',
        dedupKey: `order_accepted:${cleanDocId}:${authenticatedCourierUid}`,
      });
    }
    showToast(`Course ${orderId} acceptée avec succès par ${courier.name} ! Vous êtes assigné à cette livraison.`, 'success');
  };

  const fetchCompatibleParcels = async (): Promise<CompatibleParcelCandidate[]> => {
    if (!auth.currentUser || isDirectorModeActive) return [];
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/couriers/compatible-parcels', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.success) {
        const list = Array.isArray(data.parcels) ? data.parcels : [];
        setCompatibleParcels(list);
        if (data.activeTour) {
          setActiveTourMeta(data.activeTour);
        }
        return list;
      }
      return [];
    } catch {
      return [];
    }
  };

  const acceptBatchTour = async (orderDocIds: string[]) => {
    const cleanIds = Array.from(new Set(orderDocIds.map((id) => id.replace(/[^a-zA-Z0-9_-]/g, '')).filter(Boolean)));
    if (cleanIds.length === 0) {
      return { success: false, code: 'EMPTY_BATCH', error: 'Sélectionnez au moins un colis.' };
    }
    if (!auth.currentUser || isDirectorModeActive) {
      showToast('Session authentifiée requise pour accepter une tournée.', 'error');
      return { success: false, code: 'AUTH_REQUIRED', error: 'Authentification requise.' };
    }
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/couriers/tours/accept-batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ orderDocIds: cleanIds }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data?.success) {
        setCourierSettings((prev) => ({ ...prev, isAvailable: false }));
        const count = Number(data.acceptedOrderDocIds?.length || cleanIds.length);
        const vendors = Number(data.vendorCount || 1);
        showToast(
          count > 1
            ? `Tournée acceptée : ${count} colis (${vendors} vendeur${vendors > 1 ? 's' : ''}).`
            : `Course acceptée avec succès.`,
          'success'
        );
        void fetchCompatibleParcels();
        return { success: true, tourId: data.tourId || null };
      }
      showToast(data?.error || 'Impossible d’accepter cette sélection de colis.', 'error');
      return {
        success: false,
        code: data?.code,
        error: data?.error || 'Acceptation groupée refusée.',
        offendingOrderDocIds: Array.isArray(data?.offendingOrderDocIds) ? data.offendingOrderDocIds : undefined,
      };
    } catch {
      showToast('Erreur réseau lors de l’acceptation de la tournée.', 'error');
      return { success: false, code: 'NETWORK_ERROR', error: 'Erreur réseau.' };
    }
  };

  const refuseDelivery = async (orderId: string, reason?: string) => {
    const targetOrderForRefuse =
      deliveriesRef.current.find((d) => d.id === orderId) ||
      deliveries.find((d) => d.id === orderId);
    const cleanDocId =
      targetOrderForRefuse?.firestoreDocId || orderId.replace(/[^a-zA-Z0-9_-]/g, '');
    const activeUid = auth.currentUser?.uid || firebaseUser?.uid || userProfile?.uid;

    if (priorityMissionAlert && (priorityMissionAlert.orderId === orderId || priorityMissionAlert.id === orderId)) {
      setPriorityMissionAlert(null);
    }

    let handledViaBackend = false;
    if (auth.currentUser) {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}/dispatch/respond`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ action: 'refuse', reason }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success) {
          handledViaBackend = true;
        } else if (res.status !== 503 && data?.code !== 'IAM_PERMISSION_DENIED') {
          showToast(data?.error || 'Impossible de refuser cette offre.', 'error');
          return;
        }
      } catch {}
    }

    if (!handledViaBackend && auth.currentUser && activeUid) {
      showToast("Service d'attribution temporairement indisponible. Le refus n'a pas pu être enregistré.", 'error');
      return;
    }

    // Remove targeted pending mission from this courier's list (it moved to next candidate)
    if (userProfile?.role === 'livreur' && !isAdminAuthenticated) {
      setDeliveries((prev) =>
        prev.filter((ord) => !(ord.id === orderId && ord.status === 'en_attente' && !ord.courierId))
      );
    }

    addAuditLog('system', `Course ${orderId} refusée`, `Déclinée par le coursier • Passage au livreur suivant`);
    showToast(`Course ${orderId} déclinée. Proposition transférée au livreur disponible suivant.`, 'info');
  };

  const updateDeliveryStatus = (
    orderId: string,
    newStatus: DeliveryStatus,
    note?: string,
    callerRoleOverride?: UserRole,
    returnProofInput?: { receivedByName?: string; returnReason?: string; note?: string }
  ): { success: boolean; reason?: string } => {
    // 0. Strict Role Check: Only assigned delivery couriers (or admin / director mode) can validate delivery steps
    const activeRole = callerRoleOverride || currentRole || userProfile?.role;
    const isSupervisory = isDirectorModeActive || activeRole === 'admin';

    if (activeRole === 'vendeur' && !isSupervisory) {
      const reason = "Action réservée au livreur : Seul le coursier assigné à cette mission peut valider les étapes de livraison. Le vendeur suit l'avancement en temps réel.";
      showToast(reason, "error");
      return { success: false, reason };
    }

    if (activeRole === 'livreur' && newStatus === 'livree' && !isSupervisory) {
      const reason = "Certification POD requise : La clôture d'une livraison doit passer par la validation OTP + Signature.";
      showToast(reason, "error");
      return { success: false, reason };
    }

    const orderToUpdate = deliveriesRef.current.find(d => d.id === orderId) || deliveries.find(d => d.id === orderId);
    if (activeRole === 'livreur' && !isSupervisory && orderToUpdate) {
      const assignedCourierId = orderToUpdate.courier?.id || orderToUpdate.courierId;
      const currentCourierId = userProfile?.uid || auth.currentUser?.uid || selectedCourier?.id;
      const isAssigned = Boolean(assignedCourierId && currentCourierId && assignedCourierId === currentCourierId);

      if ((orderToUpdate.courier || orderToUpdate.courierId) && !isAssigned) {
        const reason = "Mission non attribuée : Vous ne pouvez valider que les étapes de votre propre mission assignée.";
        showToast(reason, "error");
        return { success: false, reason };
      }
    }

    // Clôture 'livree' : jamais de mise à jour optimiste ni de contournement setDoc sans confirmation serveur POD
    if (newStatus === 'livree' && !callerRoleOverride && !auth.currentUser) {
      const reason = 'Session expirée : authentification requise pour certifier une livraison côté serveur.';
      showToast(reason, 'error');
      return { success: false, reason };
    }

    const statusLabels: Record<string, string> = {
      'colis_recupere': 'Colis récupéré par le livreur',
      'en_cours': 'Colis en cours de livraison',
      'livree': 'Colis livré au destinataire',
      'echec': 'Incident / Échec de livraison',
      'retourne_vendeur': 'Colis retourné au vendeur',
      'en_attente': 'Course en attente de coursier'
    };

    const notifTitle = statusLabels[newStatus] || `Mise à jour statut ${orderId}`;
    const notifMessage = note || `La livraison ${orderId} est passée au statut : ${newStatus}`;
    const previousSelectedSnapshot =
      selectedDelivery && selectedDelivery.id === orderId ? selectedDelivery : null;

    const emitStatusSideEffects = (confirmedNote?: string) => {
      const finalMsg = confirmedNote || notifMessage;
      addAuditLog('system', `Statut course ${orderId}`, confirmedNote || note || `Nouveau statut: ${newStatus}`);
      addNotification({
        type: 'order_status',
        title: notifTitle,
        message: finalMsg,
        orderId,
        actionView: 'vendeur_tracking'
      });

      if (orderToUpdate && !callerRoleOverride && orderToUpdate.merchantEmail) {
        let eventType: 'delivery_picked_up' | 'delivery_completed' | 'delivery_cancelled' | 'delivery_accepted' = 'delivery_picked_up';
        if (newStatus === 'colis_recupere') eventType = 'delivery_picked_up';
        else if (newStatus === 'en_cours') eventType = 'delivery_accepted';
        else if (newStatus === 'livree') eventType = 'delivery_completed';
        else if (newStatus === 'echec' || newStatus === 'retourne_vendeur') eventType = 'delivery_cancelled';

        sendPlatformNotification({
          eventType,
          recipientEmail: orderToUpdate.merchantEmail,
          recipientName: orderToUpdate.merchantStoreName || 'Commerçant',
          details: {
            orderId,
            pickupName: orderToUpdate.pickupLocation.name,
            dropoffCommune: orderToUpdate.dropoffLocation.commune,
            courierName: orderToUpdate.courier?.name || userProfile?.fullName,
            courierPhone: orderToUpdate.courier?.phone,
            reason: confirmedNote || note,
            otpVerified: newStatus === 'livree',
          },
        });
      }
    };

    // Transitions non terminales : mise à jour optimiste avec rollback si la persistance échoue
    const shouldConfirmAfterSync = !callerRoleOverride && Boolean(auth.currentUser);
    const optimisticReturnProof: DeliveryOrder['returnProof'] | undefined =
      newStatus === 'retourne_vendeur'
        ? {
            returnedAt: new Date().toISOString(),
            returnedByCourierId: userProfile?.uid || auth.currentUser?.uid || selectedCourier?.id || '',
            returnedByCourierName:
              userProfile?.fullName || orderToUpdate?.courier?.name || selectedCourier?.name || 'Coursier LivraLink',
            receivedByName:
              returnProofInput?.receivedByName?.trim() ||
              orderToUpdate?.merchantStoreName ||
              orderToUpdate?.pickupLocation?.name ||
              'Boutique vendeur',
            ...(returnProofInput?.returnReason?.trim() ? { returnReason: returnProofInput.returnReason.trim() } : {}),
            ...(returnProofInput?.note?.trim() ? { note: returnProofInput.note.trim() } : {}),
            confirmedByRole: isSupervisory ? 'admin' : 'livreur',
          }
        : undefined;

    if (newStatus !== 'livree') {
      if (orderToUpdate && orderToUpdate.status === newStatus && newStatus !== 'echec' && newStatus !== 'retourne_vendeur') {
        return { success: true };
      }
      setDeliveries(prev =>
        prev.map(ord =>
          ord.id === orderId ? applyStatusPatchToOrder(ord, newStatus, note, undefined, optimisticReturnProof) : ord
        )
      );
      if (previousSelectedSnapshot) {
        setSelectedDelivery(prev =>
          prev && prev.id === orderId
            ? applyStatusPatchToOrder(prev, newStatus, note, undefined, optimisticReturnProof)
            : prev
        );
      }
      if (!shouldConfirmAfterSync) {
        emitStatusSideEffects();
        showToast(`Statut de la course ${orderId} mis à jour : ${newStatus}`, 'info');
      }
    }

    if (shouldConfirmAfterSync && auth.currentUser) {
      const cleanDocId =
        orderToUpdate?.firestoreDocId || orderId.replace(/[^a-zA-Z0-9_-]/g, '');
      void executeDeliveryStatusSync({
        orderId,
        cleanDocId,
        newStatus,
        note,
        isSupervisory,
        previousOrder: orderToUpdate || null,
        previousSelectedDelivery: previousSelectedSnapshot,
        currentUserProfileUid: userProfile?.uid,
        completePodEndpoint: async (docId, signedByName) => {
          const token = await auth.currentUser!.getIdToken();
          const res = await fetch(`/api/deliveries/${encodeURIComponent(docId)}/complete-pod`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ signedByName }),
          });
          const data = await res.json().catch(() => null);
          return { ok: res.ok, status: res.status, data };
        },
        persistNonPodStatus: async (docId, statusToWrite, statusNote) => {
          const token = await auth.currentUser!.getIdToken();
          if (isSupervisory) {
            const res = await fetch(`/api/deliveries/${encodeURIComponent(docId)}`, {
              method: 'PATCH',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                status: statusToWrite,
                statusNote: statusNote || `Statut mis à jour : ${statusToWrite}`,
              }),
            });
            const data = await res.json().catch(() => ({}));
            if (!res.ok || data?.success === false) {
              throw new Error(data?.error || 'Mise à jour du statut refusée par le serveur.');
            }
            return;
          }

          let handledByServer = false;
          try {
            const res = await fetch(`/api/deliveries/${encodeURIComponent(docId)}/status`, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                status: statusToWrite,
                statusNote: statusNote || `Statut mis à jour : ${statusToWrite}`,
                ...(statusToWrite === 'retourne_vendeur' && returnProofInput ? { returnProof: returnProofInput } : {}),
              }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && data?.success) {
              handledByServer = true;
              if (statusToWrite === 'retourne_vendeur' && data.returnProof) {
                setDeliveries((prev) =>
                  prev.map((ord) =>
                    ord.id === orderId
                      ? { ...ord, returnProof: data.returnProof, returnedToVendorAt: data.returnedToVendorAt }
                      : ord
                  )
                );
              }
              if (data.courierReleasedOnline === true) {
                const targetCourierId = userProfile?.uid || auth.currentUser?.uid;
                if (targetCourierId) {
                  setCouriers((prev) =>
                    prev.map((c) =>
                      c.id === targetCourierId
                        ? { ...c, status: 'en_ligne' as const, isAvailable: true }
                        : c
                    )
                  );
                  setCourierSettings((prev) => ({ ...prev, isAvailable: true }));
                }
              }
            } else if (res.status !== 503 && data?.code !== 'IAM_PERMISSION_DENIED') {
              throw new Error(data?.error || 'Mise à jour du statut refusée par le serveur.');
            }
          } catch (err: any) {
            if (err?.message && err.message !== 'Failed to fetch' && !err.message.includes('NetworkError')) {
              throw err;
            }
          }

          if (!handledByServer) {
            await setDoc(doc(db, 'deliveries', docId), {
              status: statusToWrite,
              statusNote: statusNote || `Statut mis à jour : ${statusToWrite}`,
              ...(statusToWrite === 'retourne_vendeur' && optimisticReturnProof
                ? { returnProof: optimisticReturnProof, returnedToVendorAt: optimisticReturnProof.returnedAt }
                : {}),
              updatedAt: Date.now(),
            }, { merge: true });

            if (
              statusToWrite === 'colis_recupere' ||
              statusToWrite === 'en_cours' ||
              statusToWrite === 'echec' ||
              statusToWrite === 'retourne_vendeur'
            ) {
              await setDoc(doc(db, 'priority_missions', docId), {
                status: statusToWrite,
                updatedAt: new Date().toISOString()
              }, { merge: true }).catch(() => {});
            }
          }
        },
        persistMissionDeliveredBestEffort: isSupervisory
          ? undefined
          : async (docId) => {
              await setDoc(doc(db, 'priority_missions', docId), {
                status: 'livree',
                updatedAt: new Date().toISOString()
              }, { merge: true });
            },
        setDeliveries,
        setSelectedDelivery,
        setCouriers,
        setUserProfile,
        setCourierSettings,
        onPodConfirmed: (payload) => {
          emitStatusSideEffects(payload.statusNote);
          void dispatchTrustedNotification({
            type: 'order_status',
            title: notifTitle,
            message: payload.statusNote || notifMessage,
            orderId,
            actionView: 'vendeur_tracking',
            dedupKey: `status:${cleanDocId}:livree`,
          });
          showToast(`Livraison ${orderId} certifiée et clôturée avec succès.`, 'success');
        },
        onNonPodSynced: () => {
          emitStatusSideEffects();
          void dispatchTrustedNotification({
            type: 'order_status',
            title: notifTitle,
            message: notifMessage,
            orderId,
            actionView: 'vendeur_tracking',
            dedupKey: `status:${cleanDocId}:${newStatus}`,
          });
          if (newStatus === 'colis_recupere') {
            showToast(`Colis récupéré pour la course ${orderId}. En route vers le destinataire !`, 'success');
          } else if (newStatus === 'en_cours') {
            showToast(`Course ${orderId} en transit vers le client.`, 'success');
          } else if (newStatus === 'echec') {
            showToast(`Incident enregistré pour la course ${orderId}. Pensez à confirmer le retour au vendeur une fois le colis restitué.`, 'info');
          } else if (newStatus === 'retourne_vendeur') {
            showToast(`Retour vendeur confirmé et enregistré pour la course ${orderId}.`, 'success');
          } else {
            showToast(`Statut de la course ${orderId} mis à jour : ${newStatus}`, 'info');
          }
        },
        showToast,
      });
    }

    return { success: true };
  };

  const assignCourierToDelivery = async (orderId: string, courierId: string): Promise<boolean> => {
    const activeUid = userProfile?.uid || firebaseUser?.uid;
    const isSupervisory = isAdminAuthenticated || isDirectorModeActive;
    const targetOrder = deliveriesRef.current.find(d => d.id === orderId);
    if (!targetOrder) return false;
    if (!isSupervisory && !isOrderOwnedByVendor(targetOrder, activeUid)) {
      showToast('Accès refusé : vous ne pouvez assigner que vos propres livraisons.', 'error');
      return false;
    }

    const courier = couriers.find(c => c.id === courierId);
    if (!courier) {
      showToast('Livreur introuvable dans la flotte vérifiée.', 'error');
      return false;
    }

    let serverCourierObj = courier;
    if (auth.currentUser) {
      const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/admin/deliveries/${encodeURIComponent(cleanDocId)}/assign`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ courierId: courier.id }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) {
          showToast(data.error || 'Impossible d\'assigner ce livreur côté serveur.', 'error');
          return false;
        }
        if (data.courier) {
          serverCourierObj = { ...courier, ...data.courier };
        }
      } catch (err: any) {
        showToast(err?.message || 'Erreur réseau lors de l\'assignation du livreur.', 'error');
        return false;
      }
    }

    setDeliveries(prev =>
      prev.map(ord => {
        if (ord.id === orderId) {
          return {
            ...ord,
            courierId: courier.id,
            courierName: serverCourierObj.name,
            courier: serverCourierObj,
            status: 'assignee',
            dispatchState: 'assigned',
            targetCourierId: null,
            targetCourierName: null,
            statusNote: `Assignée à ${serverCourierObj.name} (${serverCourierObj.vehicle})`
          };
        }
        return ord;
      })
    );
    addAuditLog('system', `Assignation course ${orderId}`, `Attribuée à ${serverCourierObj.name}`);
    showToast(`Course ${orderId} assignée à ${serverCourierObj.name}`, 'success');
    return true;
  };

  const generateNewOTP = async (orderId: string): Promise<string> => {
    const activeUid = userProfile?.uid || firebaseUser?.uid || auth.currentUser?.uid;
    const isSupervisory = isAdminAuthenticated || isDirectorModeActive;
    const targetOrder = deliveriesRef.current.find(d => d.id === orderId);
    if (!targetOrder || (!isSupervisory && !isOrderOwnedByVendor(targetOrder, activeUid))) {
      showToast('Accès refusé : vous ne pouvez régénérer le code OTP que pour vos propres livraisons.', 'error');
      return '';
    }

    let newOtp = secureRandomInt(1000, 10000).toString();
    const timestamp = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');

    if (auth.currentUser && cleanDocId) {
      let persistedViaServer = false;
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}/otp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({}),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.success && /^\d{4}$/.test(String(data.otpCode || ''))) {
          newOtp = String(data.otpCode);
          persistedViaServer = true;
        }
      } catch {}

      if (!persistedViaServer) {
        try {
          await setDoc(
            doc(db, 'deliveries', cleanDocId, 'private', 'otp'),
            {
              otpCode: newOtp,
              merchantId: targetOrder.merchantId || activeUid,
              updatedAt: Date.now(),
            },
            { merge: true }
          );
        } catch (err: any) {
          console.error('Erreur sauvegarde OTP privé Firestore:', err?.message || err);
          showToast('Impossible d\'enregistrer le nouveau code OTP sur Firestore.', 'error');
          return '';
        }
      }
    }

    setPrivateOtps(prev => ({ ...prev, [orderId]: newOtp }));
    setDeliveries(prev =>
      prev.map(ord => {
        if (ord.id === orderId) {
          return {
            ...ord,
            otpCode: newOtp,
            otpGeneratedAt: timestamp,
          };
        }
        return ord;
      })
    );
    if (selectedDelivery && selectedDelivery.id === orderId) {
      setSelectedDelivery(prev => prev ? { ...prev, otpCode: newOtp, otpGeneratedAt: timestamp } : null);
    }
    addAuditLog('system', `Nouveau code OTP généré pour ${orderId}`, `Code secret régénéré par le marchand`);
    return newOtp;
  };

  const validatePOD = async (
    orderId: string,
    methodOrData: 'otp' | 'photo' | 'signature' | 'complete_tri_factor' | {
      otpCode: string;
      podOtpToken?: string;
      photoUrl?: string;
      signatureDataUrl: string;
      signedByName: string;
    },
    code?: string,
    callerRoleOverride?: UserRole
  ): Promise<{ success: boolean; reason?: string }> => {
    // 0. Strict Role Check: Only assigned delivery couriers (or admin / director mode) can validate POD
    const activeRole = callerRoleOverride || currentRole || userProfile?.role;
    const isSupervisory = isDirectorModeActive || activeRole === 'admin';

    if (activeRole === 'vendeur' && !isSupervisory) {
      const reason = "Action réservée au livreur : Seul le coursier assigné à cette mission peut certifier la preuve de livraison POD. Le vendeur suit l'avancement en temps réel.";
      showToast(reason, "error");
      return { success: false, reason };
    }

    const orderToUpdate = deliveries.find(d => d.id === orderId);
    if (activeRole === 'livreur' && !isSupervisory && orderToUpdate) {
      const assignedCourierId = orderToUpdate.courier?.id;
      const currentCourierId = userProfile?.uid || auth.currentUser?.uid || selectedCourier?.id;
      const isAssigned = Boolean(assignedCourierId && currentCourierId && assignedCourierId === currentCourierId);

      if (orderToUpdate.courier && !isAssigned) {
        const reason = "Mission non attribuée : Vous ne pouvez valider que les étapes de votre propre mission assignée.";
        showToast(reason, "error");
        return { success: false, reason };
      }
    }

    const nowTime = new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const isTriFactorObject = typeof methodOrData === 'object' && methodOrData !== null;
    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');

    let finalSigUrl = isTriFactorObject ? methodOrData.signatureDataUrl : '';
    let serverPodData: DeliveryOrder['podData'] | undefined;
    let serverCompletePodPayload: {
      deliveredAt?: string;
      walletCreditApplied?: boolean;
      walletCreditAmountFCFA?: number;
      commissionApplied?: boolean;
      commissionAmountFCFA?: number;
      commissionRatePercent?: number;
      commissionEnabled?: boolean;
      commissionSnapshot?: DeliveryOrder['commissionSnapshot'];
      remunerationSnapshot?: DeliveryOrder['remunerationSnapshot'];
      walletBalanceAfterFCFA?: number;
      courierWalletBalanceAfterFCFA?: number;
      commissionWalletBalanceAfterFCFA?: number;
      commissionDebtAfterFCFA?: number;
      courierReleasedOnline?: boolean;
    } | null = null;
    let resolvedStatusNote = isTriFactorObject
      ? `Livrée avec succès (Preuve OTP & Signature certifiée • ${methodOrData.signedByName})`
      : `Livrée avec succès (Preuve ${String(methodOrData).toUpperCase()} validée)`;

    // Real production submission: upload signature proof to Firebase Storage (for couriers) and certify atomically via backend
    if (!callerRoleOverride && isTriFactorObject) {
      const currentUser = auth.currentUser;
      if (!currentUser) {
        const reason = 'Session Firebase expirée. Veuillez vous reconnecter pour certifier la livraison.';
        showToast(reason, 'error');
        return { success: false, reason };
      }

      const isAdminDirectOverride = isAdminAuthenticated && activeRole === 'admin';

      if (!isAdminDirectOverride) {
        if (!finalSigUrl || !methodOrData.signedByName?.trim()) {
          const reason = 'Les 2 preuves (code OTP vérifié, signature tactile et nom) sont obligatoires.';
          showToast(reason, 'error');
          return { success: false, reason };
        }

        try {
          finalSigUrl = await uploadPODSignature(cleanDocId, finalSigUrl);
        } catch (uploadErr: any) {
          const reason = uploadErr?.message || 'Échec du téléversement de la signature vers Firebase Storage.';
          showToast(reason, 'error');
          return { success: false, reason };
        }
      } else {
        try {
          if (finalSigUrl && (finalSigUrl.startsWith('data:') || finalSigUrl.startsWith('blob:'))) {
            finalSigUrl = await uploadPODSignature(cleanDocId, finalSigUrl);
          }
        } catch (uploadErr: any) {
          const reason = uploadErr?.message || 'Échec du téléversement de la signature vers Firebase Storage.';
          showToast(reason, 'error');
          return { success: false, reason };
        }
      }

      try {
        const idToken = await currentUser.getIdToken();
        const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}/complete-pod`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${idToken}`,
          },
          body: JSON.stringify({
            otpCode: methodOrData.otpCode,
            podOtpToken: methodOrData.podOtpToken,
            photoUrl: '',
            signatureDataUrl: finalSigUrl,
            signedByName: (methodOrData.signedByName || orderToUpdate?.clientName || 'Destinataire').trim(),
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          const reason = data.error || 'Certification POD refusée par le serveur.';
          showToast(reason, 'error');
          return { success: false, reason };
        }
        serverPodData = data.podData;
        serverCompletePodPayload = {
          deliveredAt: data.deliveredAt,
          walletCreditApplied: data.walletCreditApplied,
          walletCreditAmountFCFA: data.walletCreditAmountFCFA,
          commissionApplied: data.commissionApplied,
          commissionAmountFCFA: data.commissionAmountFCFA,
          commissionRatePercent: data.commissionRatePercent,
          commissionEnabled: data.commissionEnabled,
          commissionSnapshot: data.commissionSnapshot,
          remunerationSnapshot: data.remunerationSnapshot,
          walletBalanceAfterFCFA:
            typeof data.walletBalanceAfterFCFA === 'number' ? data.walletBalanceAfterFCFA : undefined,
          courierWalletBalanceAfterFCFA:
            typeof data.courierWalletBalanceAfterFCFA === 'number'
              ? data.courierWalletBalanceAfterFCFA
              : undefined,
          commissionWalletBalanceAfterFCFA:
            typeof data.commissionWalletBalanceAfterFCFA === 'number'
              ? data.commissionWalletBalanceAfterFCFA
              : undefined,
          commissionDebtAfterFCFA:
            typeof data.commissionDebtAfterFCFA === 'number'
              ? data.commissionDebtAfterFCFA
              : undefined,
          courierReleasedOnline:
            typeof data.courierReleasedOnline === 'boolean' ? data.courierReleasedOnline : undefined,
        };
        if (data.statusNote) {
          resolvedStatusNote = data.statusNote;
        }
      } catch (apiErr: any) {
        const reason = apiErr?.message || 'Impossible de joindre le serveur pour certifier la livraison.';
        showToast(reason, 'error');
        return { success: false, reason };
      }
    }

    const podData: DeliveryOrder['podData'] = serverPodData || (
      isTriFactorObject
        ? {
            type: 'complete_tri_factor',
            otpCode: methodOrData.otpCode ? '••••' : undefined,
            otpVerified: true,
            signatureDataUrl: finalSigUrl,
            signedByName: methodOrData.signedByName,
            validatedAt: nowTime,
          }
        : {
            type: methodOrData as 'otp' | 'photo' | 'signature',
            validatedAt: nowTime,
            code: code || undefined,
          }
    );

    const serverOrderPatch: Partial<DeliveryOrder> = serverCompletePodPayload
      ? {
          ...(serverCompletePodPayload.deliveredAt ? { deliveredAt: serverCompletePodPayload.deliveredAt } : {}),
          ...(typeof serverCompletePodPayload.walletCreditApplied === 'boolean'
            ? { walletCreditApplied: serverCompletePodPayload.walletCreditApplied }
            : {}),
          ...(typeof serverCompletePodPayload.walletCreditAmountFCFA === 'number'
            ? { walletCreditAmountFCFA: serverCompletePodPayload.walletCreditAmountFCFA }
            : {}),
          ...(typeof serverCompletePodPayload.commissionApplied === 'boolean'
            ? { commissionApplied: serverCompletePodPayload.commissionApplied }
            : {}),
          ...(typeof serverCompletePodPayload.commissionAmountFCFA === 'number'
            ? { commissionAmountFCFA: serverCompletePodPayload.commissionAmountFCFA }
            : {}),
          ...(typeof serverCompletePodPayload.commissionRatePercent === 'number'
            ? { commissionRatePercent: serverCompletePodPayload.commissionRatePercent }
            : {}),
          ...(typeof serverCompletePodPayload.commissionEnabled === 'boolean'
            ? { commissionEnabled: serverCompletePodPayload.commissionEnabled }
            : {}),
          ...(serverCompletePodPayload.commissionSnapshot
            ? { commissionSnapshot: serverCompletePodPayload.commissionSnapshot }
            : {}),
          ...(serverCompletePodPayload.remunerationSnapshot
            ? { remunerationSnapshot: serverCompletePodPayload.remunerationSnapshot }
            : {}),
        }
      : {};

    setDeliveries(prev =>
      prev.map(ord => {
        if (ord.id === orderId) {
          const updatedTimeline = ord.timeline.map(s => {
            if (s.stepNumber === 6) {
              return {
                ...s,
                status: 'completed' as const,
                title: 'Livrée (POD OTP & Signature certifiée)',
                description: isTriFactorObject
                  ? `Certifiée à ${nowTime} : Code OTP vérifié & Signature (${methodOrData.signedByName})`
                  : `Validation effectuée à ${nowTime}`,
                timestamp: nowTime
              };
            }
            return { ...s, status: 'completed' as const };
          });

          return {
            ...ord,
            ...serverOrderPatch,
            status: 'livree' as const,
            statusNote: resolvedStatusNote,
            podData,
            timeline: updatedTimeline,
          };
        }
        return ord;
      })
    );

    if (selectedDelivery && selectedDelivery.id === orderId) {
      setSelectedDelivery(prev => prev ? {
        ...prev,
        ...serverOrderPatch,
        status: 'livree' as const,
        statusNote: resolvedStatusNote,
        podData,
        timeline: prev.timeline.map(s => ({ ...s, status: 'completed' as const }))
      } : null);
    }

    const assignedCourierId =
      orderToUpdate?.courier?.id ||
      orderToUpdate?.courierId ||
      (activeRole === 'livreur' ? userProfile?.uid || firebaseUser?.uid : undefined);

    if (
      assignedCourierId &&
      serverCompletePodPayload &&
      (typeof serverCompletePodPayload.courierWalletBalanceAfterFCFA === 'number' ||
        typeof serverCompletePodPayload.walletBalanceAfterFCFA === 'number' ||
        typeof serverCompletePodPayload.commissionDebtAfterFCFA === 'number' ||
        typeof serverCompletePodPayload.commissionWalletBalanceAfterFCFA === 'number' ||
        serverCompletePodPayload.courierReleasedOnline)
    ) {
      const nextCourierBal =
        typeof serverCompletePodPayload.courierWalletBalanceAfterFCFA === 'number'
          ? serverCompletePodPayload.courierWalletBalanceAfterFCFA
          : undefined;
      const nextCommBal =
        typeof serverCompletePodPayload.commissionWalletBalanceAfterFCFA === 'number'
          ? serverCompletePodPayload.commissionWalletBalanceAfterFCFA
          : undefined;
      const nextCommDebt =
        typeof serverCompletePodPayload.commissionDebtAfterFCFA === 'number'
          ? serverCompletePodPayload.commissionDebtAfterFCFA
          : undefined;

      setCouriers(prev =>
        prev.map(c => {
          if (c.id !== assignedCourierId) return c;
          return {
            ...c,
            ...(typeof nextCourierBal === 'number' ? { courierWalletBalanceFCFA: nextCourierBal } : {}),
            ...(typeof nextCommBal === 'number' ? { commissionWalletBalanceFCFA: nextCommBal } : {}),
            ...(typeof nextCommDebt === 'number'
              ? { commissionDebtFCFA: nextCommDebt, commissionBlocked: nextCommDebt > 0 }
              : {}),
            ...(serverCompletePodPayload?.courierReleasedOnline ? { status: 'en_ligne' as const } : {}),
          };
        })
      );

      if (userProfile?.uid === assignedCourierId) {
        if (
          typeof nextCourierBal === 'number' ||
          typeof nextCommBal === 'number' ||
          typeof nextCommDebt === 'number'
        ) {
          setUserProfile(prev =>
            prev
              ? {
                  ...prev,
                  ...(typeof nextCourierBal === 'number' ? { courierWalletBalanceFCFA: nextCourierBal } : {}),
                  ...(typeof nextCommBal === 'number' ? { commissionWalletBalanceFCFA: nextCommBal } : {}),
                  ...(typeof nextCommDebt === 'number'
                    ? { commissionDebtFCFA: nextCommDebt, commissionBlocked: nextCommDebt > 0 }
                    : {}),
                }
              : prev
          );
        }
        if (serverCompletePodPayload.courierReleasedOnline) {
          setCourierSettings(prev => ({ ...prev, isAvailable: true }));
        }
      }
    }

    setIsPODModalOpen(false);

    addAuditLog(
      'system',
      `Preuve de livraison certifiée ${orderId}`,
      isTriFactorObject
        ? `Validation POD obligatoire (Code OTP vérifié & Signature de ${methodOrData.signedByName})`
        : `Validation par ${methodOrData}`
    );
    addNotification({
      type: 'pod_validated',
      title: 'Certificat de livraison POD validé',
      message: `La livraison ${orderId} a été certifiée et remise avec succès.`,
      orderId,
      actionView: 'vendeur_tracking'
    });
    showToast(`Livraison ${orderId} certifiée et validée avec succès !`, 'success');
    return { success: true };
  };

  const hasActiveCourierMission = React.useMemo(() => {
    const uid = userProfile?.uid || firebaseUser?.uid;
    if (!uid || userProfile?.role !== 'livreur') return false;
    return deliveries.some(
      (d) =>
        (d.courierId === uid || d.courier?.id === uid) &&
        isNonTerminalOrderStatus(d.status)
    );
  }, [deliveries, userProfile?.uid, userProfile?.role, firebaseUser?.uid]);

  const syncCourierGpsPosition = React.useCallback(async (coords?: {
    lat: number;
    lng: number;
    accuracyMeters?: number;
    source?: 'browser_gps' | 'live_watch';
  }): Promise<boolean> => {
    const activeUser = auth.currentUser;
    if (!activeUser || !activeUser.emailVerified) return false;

    let lat = coords?.lat;
    let lng = coords?.lng;
    let accuracyMeters = coords?.accuracyMeters;
    const source = coords?.source || 'browser_gps';

    if (typeof lat !== 'number' || typeof lng !== 'number') {
      if (typeof window === 'undefined' || !navigator.geolocation) {
        setGpsTrackingStatus('unavailable');
        return false;
      }
      try {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 8000,
            maximumAge: 15000,
          });
        });
        lat = Math.round(pos.coords.latitude * 100000) / 100000;
        lng = Math.round(pos.coords.longitude * 100000) / 100000;
        accuracyMeters = Math.round(pos.coords.accuracy);
        setGpsTrackingStatus('active');
      } catch (err: any) {
        if (err?.code === 1) setGpsTrackingStatus('denied');
        else setGpsTrackingStatus('unavailable');
        return false;
      }
    }

    const nowIso = new Date().toISOString();
    const gpsFormatted = `${lat.toFixed(4)}° N, ${lng.toFixed(4)}° E`;

    setCourierSettings((prev) => ({
      ...prev,
      gpsCoordinates: gpsFormatted,
    }));
    setUserProfile((prev) =>
      prev && prev.uid === activeUser.uid
        ? {
            ...prev,
            locationLat: lat,
            locationLng: lng,
            locationUpdatedAt: nowIso,
            locationSource: source,
            locationAccuracyMeters: accuracyMeters,
            gpsCoordinates: gpsFormatted,
          }
        : prev
    );
    setCouriers((prev) =>
      prev.map((c) =>
        c.id === activeUser.uid
          ? {
              ...c,
              locationLat: lat,
              locationLng: lng,
              locationUpdatedAt: nowIso,
              locationSource: source,
              locationAccuracyMeters: accuracyMeters,
            }
          : c
      )
    );
    setDeliveries((prev) =>
      prev.map((d) =>
        (d.courierId === activeUser.uid || d.courier?.id === activeUser.uid) &&
        isNonTerminalOrderStatus(d.status)
          ? {
              ...d,
              courierLat: lat,
              courierLng: lng,
              courierLocationUpdatedAt: nowIso,
            }
          : d
      )
    );

    const hasOngoingMission = deliveriesRef.current.some(
      (d) =>
        (d.courierId === activeUser.uid || d.courier?.id === activeUser.uid) &&
        isNonTerminalOrderStatus(d.status)
    );

    let syncedViaBackend = false;
    try {
      const token = await activeUser.getIdToken();
      const res = await fetch('/api/couriers/availability', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...(courierSettings.isAvailable && !hasOngoingMission ? { isAvailable: true } : {}),
          lat,
          lng,
          accuracyMeters,
          locationSource: source,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok && data.success) {
        syncedViaBackend = true;
      }
    } catch {}

    if (!syncedViaBackend) {
      await updateDoc(doc(db, 'users', activeUser.uid), {
        locationLat: lat,
        locationLng: lng,
        locationUpdatedAt: nowIso,
        locationSource: source,
        ...(typeof accuracyMeters === 'number' ? { locationAccuracyMeters: accuracyMeters } : {}),
        gpsCoordinates: gpsFormatted,
        updatedAt: nowIso,
      }).catch(() => {});

      // Propagate ISO timestamp GPS coords to all active non-terminal deliveries
      const ongoingOrders = deliveriesRef.current.filter(
        (d) =>
          (d.courierId === activeUser.uid || d.courier?.id === activeUser.uid) &&
          isNonTerminalOrderStatus(d.status)
      );
      for (const ongoingOrder of ongoingOrders) {
        const cleanDocId = ongoingOrder.id.replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanDocId) continue;
        await updateDoc(doc(db, 'deliveries', cleanDocId), {
          courierLat: lat,
          courierLng: lng,
          courierLocationUpdatedAt: nowIso,
          updatedAt: Date.now(),
        }).catch(() => {});
      }
    }

    return true;
  }, [courierSettings.isAvailable]);

  // Continuous throttled GPS watch when verified courier is En Ligne OR has an active mission
  useEffect(() => {
    const shouldWatchGps =
      Boolean(firebaseUser?.emailVerified) &&
      isEmailVerified &&
      userProfile?.role === 'livreur' &&
      Boolean(userProfile?.isKycVerified) &&
      (courierSettings.isAvailable || hasActiveCourierMission);

    if (!shouldWatchGps) {
      setGpsTrackingStatus((prev) => (prev === 'denied' ? 'denied' : 'idle'));
      return;
    }
    if (typeof window === 'undefined' || !navigator.geolocation) {
      setGpsTrackingStatus('unavailable');
      return;
    }

    const pushGpsPosition = (pos: GeolocationPosition, force = false) => {
      const lat = Math.round(pos.coords.latitude * 100000) / 100000;
      const lng = Math.round(pos.coords.longitude * 100000) / 100000;
      const accuracyMeters = Math.round(pos.coords.accuracy);
      setGpsTrackingStatus('active');

      const now = Date.now();
      const last = lastGpsWatchSyncRef.current;
      const movedKm = last ? computeHaversineDistanceKm({ lat: last.lat, lng: last.lng }, { lat, lng }) : 999;
      const minIntervalMs = hasActiveCourierMission ? 30_000 : 90_000;
      const minDistanceKm = hasActiveCourierMission ? 0.05 : 0.15;
      if (force || !last || now - last.at >= minIntervalMs || movedKm >= minDistanceKm) {
        lastGpsWatchSyncRef.current = { at: now, lat, lng };
        void syncCourierGpsPosition({ lat, lng, accuracyMeters, source: 'live_watch' });
      }
    };

    const watchId = navigator.geolocation.watchPosition(
      (pos) => pushGpsPosition(pos),
      (err) => {
        if (err?.code === 1) {
          setGpsTrackingStatus('denied');
        } else {
          setGpsTrackingStatus('unavailable');
        }
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 20000 }
    );

    // Stationary heartbeat every 3.5 min so idle online couriers maintain fresh GPS (< 10 min)
    const heartbeatTimer = window.setInterval(() => {
      const lastAt = lastGpsWatchSyncRef.current?.at || 0;
      if (Date.now() - lastAt < 180_000) return;
      navigator.geolocation.getCurrentPosition(
        (pos) => pushGpsPosition(pos, true),
        () => {},
        { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 }
      );
    }, 210_000);

    return () => {
      navigator.geolocation.clearWatch(watchId);
      window.clearInterval(heartbeatTimer);
    };
  }, [
    firebaseUser?.uid,
    firebaseUser?.emailVerified,
    isEmailVerified,
    userProfile?.role,
    userProfile?.isKycVerified,
    courierSettings.isAvailable,
    hasActiveCourierMission,
    syncCourierGpsPosition,
  ]);

  const toggleCourierAvailability = async () => {
    const activeUid = userProfile?.uid || auth.currentUser?.uid || selectedCourier?.id;
    const turningOn = !courierSettings.isAvailable;

    if (turningOn) {
      const isKycApproved =
        Boolean(selectedCourier?.isKycVerified && selectedCourier.id === activeUid) ||
        Boolean(userProfile?.isKycVerified) ||
        Boolean(courierSettings.isKycVerified) ||
        kycRequests.some((k) => k.courierId === activeUid && k.status === 'valide');

      if (!isKycApproved) {
        showToast(
          "Contrôle KYC Requis : Vous devez soumettre votre dossier KYC et attendre la validation administrative avant de démarrer votre activité de coursier.",
          'error'
        );
        setIsKYCModalOpen(true);
        return;
      }
    }

    let capturedCoords: { lat: number; lng: number; accuracyMeters?: number } | null = null;
    if (turningOn && typeof window !== 'undefined' && navigator.geolocation) {
      try {
        const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, {
            enableHighAccuracy: true,
            timeout: 7000,
            maximumAge: 15000,
          });
        });
        capturedCoords = {
          lat: Math.round(pos.coords.latitude * 100000) / 100000,
          lng: Math.round(pos.coords.longitude * 100000) / 100000,
          accuracyMeters: Math.round(pos.coords.accuracy),
        };
        setGpsTrackingStatus('active');
      } catch (err: any) {
        if (err?.code === 1) {
          setGpsTrackingStatus('denied');
          showToast(
            'GPS refusé : activez la géolocalisation dans votre navigateur pour recevoir les courses les plus proches.',
            'error'
          );
        } else {
          setGpsTrackingStatus('unavailable');
        }
      }
    } else if (!turningOn) {
      setGpsTrackingStatus('idle');
    }

    const previousAvailability = courierSettings.isAvailable;
    setCourierSettings((prev) => {
      const updated = {
        ...prev,
        isAvailable: turningOn,
        ...(capturedCoords
          ? { gpsCoordinates: `${capturedCoords.lat.toFixed(4)}° N, ${capturedCoords.lng.toFixed(4)}° E` }
          : {}),
      };
      if (activeUid) {
        try {
          localStorage.setItem(`livralink_courier_settings_${activeUid}`, JSON.stringify(updated));
        } catch {}
      }
      return updated;
    });

    let effectiveTurningOn = turningOn;
    let releasedStaleEnCourse = false;

    if (auth.currentUser && auth.currentUser.emailVerified) {
      const uid = auth.currentUser.uid;
      let syncedViaBackend = false;
      let explicitServerRejection = false;
      let serverErrorMessage: string | null = null;
      let serverKeptOfflineWhileTurningOn = false;
      let serverReturnedStatus: string | null = null;
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch('/api/couriers/availability', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            isAvailable: turningOn,
            ...(capturedCoords
              ? {
                  lat: capturedCoords.lat,
                  lng: capturedCoords.lng,
                  accuracyMeters: capturedCoords.accuracyMeters,
                  locationSource: 'browser_gps',
                }
              : {}),
          }),
        });
        const responseJson = await res.json().catch(() => null);
        if (res.ok) {
          syncedViaBackend = true;
          serverReturnedStatus = typeof responseJson?.status === 'string' ? responseJson.status : null;
          releasedStaleEnCourse = Boolean(responseJson?.staleEnCourseReleased);
          if (typeof responseJson?.isAvailable === 'boolean') {
            effectiveTurningOn = responseJson.isAvailable;
            if (turningOn && !responseJson.isAvailable) {
              serverKeptOfflineWhileTurningOn = true;
            }
            setCourierSettings((prev) => {
              const synced = { ...prev, isAvailable: responseJson.isAvailable };
              if (activeUid) {
                try {
                  localStorage.setItem(`livralink_courier_settings_${activeUid}`, JSON.stringify(synced));
                } catch {}
              }
              return synced;
            });
          }
        } else if (res.status >= 400 && res.status < 500) {
          explicitServerRejection = true;
          if (typeof responseJson?.error === 'string' && responseJson.error.trim()) {
            serverErrorMessage = responseJson.error.trim();
          }
        }
      } catch {}

      if (!syncedViaBackend && !explicitServerRejection) {
        const nowIso = new Date().toISOString();
        try {
          await updateDoc(doc(db, 'users', uid), {
            isAvailable: turningOn,
            status: turningOn ? 'en_ligne' : 'hors_ligne',
            ...(capturedCoords
              ? {
                  locationLat: capturedCoords.lat,
                  locationLng: capturedCoords.lng,
                  locationUpdatedAt: nowIso,
                  locationSource: 'browser_gps',
                  locationAccuracyMeters: capturedCoords.accuracyMeters,
                }
              : {}),
            updatedAt: nowIso,
          });
          syncedViaBackend = true;
        } catch {}
      }

      if (!syncedViaBackend && explicitServerRejection) {
        // Optimistic UI Rollback when server rejects transition (e.g., KYC/account suspension)
        setCourierSettings((prev) => {
          const rolledBack = { ...prev, isAvailable: previousAvailability };
          if (activeUid) {
            try {
              localStorage.setItem(`livralink_courier_settings_${activeUid}`, JSON.stringify(rolledBack));
            } catch {}
          }
          return rolledBack;
        });
        showToast(
          serverErrorMessage ||
            'Impossible de modifier votre disponibilité pour le moment (vérifiez votre statut KYC).',
          'error'
        );
        return;
      }

      if (serverKeptOfflineWhileTurningOn) {
        showToast(
          serverReturnedStatus === 'en_course'
            ? 'Passage en ligne impossible : une livraison active est encore en cours sur votre compte. Clôturez-la pour redevenir disponible.'
            : 'Le serveur a maintenu votre compte en pause. Vérifiez le statut de votre compte auprès de l’administrateur.',
          'error'
        );
        return;
      }
    }

    if (!effectiveTurningOn && priorityMissionAlert) {
      setPriorityMissionAlert(null);
    }

    showToast(
      effectiveTurningOn
        ? releasedStaleEnCourse
          ? 'Statut précédent réinitialisé automatiquement : vous êtes désormais EN LIGNE.'
          : capturedCoords
          ? 'En ligne avec position GPS active pour les propositions de proximité.'
          : 'Vous êtes EN LIGNE. Activez le GPS pour recevoir les propositions par proximité.'
        : 'Vous êtes passé EN PAUSE / HORS-LIGNE.',
      effectiveTurningOn ? 'success' : 'info'
    );
  };

  const inFlightKycSubmitUidsRef = React.useRef<Set<string>>(new Set());

  const submitKYCRequest = async (
    data: Partial<KYCUserRequest>,
    options?: {
      onProgress?: (percent: number) => void;
      onSlotProgress?: (slot: KycDocumentSlotKey, percent: number) => void;
      onSlotUploaded?: (slot: KycDocumentSlotKey, asset: UploadedKYCDocumentResult) => void;
      reuseUploadedAsset?: UploadedKYCDocumentResult | null;
      reuseUploadedAssetsBySlot?: Partial<Record<KycDocumentSlotKey, UploadedKYCDocumentResult>>;
      replacedStoragePaths?: string[];
      signal?: AbortSignal;
    }
  ): Promise<KYCUserRequest> => {
    // KYC-STEP-A : Authentification et fraîcheur des claims (email_verified)
    const activeUser = auth.currentUser;
    const authUid = activeUser?.uid || '';
    const cleanCourierId = authUid.replace(/[^a-zA-Z0-9_-]/g, '');

    if (!activeUser || !authUid || cleanCourierId !== authUid) {
      throw createKYCStepError('KYC-STEP-A', 'Authentification Firebase valide requise pour transmettre un dossier KYC.');
    }
    if (data.courierId && data.courierId !== cleanCourierId) {
      throw createKYCStepError('KYC-STEP-A', 'Identifiant du dossier KYC incohérent avec le compte connecté.');
    }

    if (inFlightKycSubmitUidsRef.current.has(cleanCourierId)) {
      throw createKYCStepError(
        'KYC-STEP-C',
        'Une soumission de votre dossier KYC est déjà en cours. Veuillez patienter.'
      );
    }
    inFlightKycSubmitUidsRef.current.add(cleanCourierId);
    try {

    let freshIdToken = '';
    try {
      await activeUser.reload();
      freshIdToken = await activeUser.getIdToken(true);
    } catch (authErr: any) {
      throw createKYCStepError(
        'KYC-STEP-A',
        'Impossible de rafraîchir votre session Firebase. Reconnectez-vous puis réessayez.',
        { originalCode: String(authErr?.code || '') }
      );
    }

    if (!activeUser.emailVerified) {
      throw createKYCStepError(
        'KYC-STEP-A',
        'Veuillez vérifier votre adresse e-mail avant de soumettre votre dossier KYC.'
      );
    }

    // KYC-STEP-C : Vérification du rôle + dossier existant (client Firestore + pré-contrôle serveur)
    const kycRef = doc(db, 'kyc', cleanCourierId);
    const userRef = doc(db, 'users', cleanCourierId);
    const [kycReadResult, userReadResult] = await Promise.allSettled([getDoc(kycRef), getDoc(userRef)]);

    if (kycReadResult.status === 'rejected') {
      const readErr: any = kycReadResult.reason;
      throw createKYCStepError(
        'KYC-STEP-C',
        readErr?.code === 'permission-denied'
          ? 'Lecture du dossier KYC refusée par les règles Firestore.'
          : 'Impossible de vérifier l’état de votre dossier KYC existant.',
        { originalCode: String(readErr?.code || '') }
      );
    }

    if (userReadResult.status === 'rejected') {
      const readErr: any = userReadResult.reason;
      throw createKYCStepError(
        'KYC-STEP-C',
        readErr?.code === 'permission-denied'
          ? 'Lecture du profil utilisateur refusée par les règles Firestore.'
          : 'Impossible de vérifier votre profil utilisateur avant soumission KYC.',
        { originalCode: String(readErr?.code || '') }
      );
    }

    const existingKycSnap = kycReadResult.value;
    const userSnap = userReadResult.value;

    const existingKycData = existingKycSnap.exists() ? (existingKycSnap.data() || {}) : null;
    if (existingKycData) {
      const existingStatus = existingKycData.status;
      if (existingStatus === 'en_attente') {
        throw createKYCStepError(
          'KYC-STEP-C',
          'Votre dossier KYC est déjà en cours de vérification par l’administration.'
        );
      }
      if (existingStatus === 'valide') {
        throw createKYCStepError('KYC-STEP-C', 'Votre dossier KYC est déjà validé.');
      }
    }

    const existingUserData = userSnap.exists() ? (userSnap.data() || {}) : null;
    if (existingUserData) {
      const accountRole = String(existingUserData.role || '').trim().toLowerCase();
      if (accountRole && accountRole !== 'livreur') {
        throw createKYCStepError(
          'KYC-STEP-A',
          'Seuls les comptes livreurs peuvent déposer un dossier de vérification KYC.'
        );
      }
      if (existingUserData.isKycVerified === true || existingUserData.kycStatus === 'valide') {
        throw createKYCStepError('KYC-STEP-C', 'Votre dossier KYC est déjà validé.');
      }
      if (existingUserData.kycStatus === 'en_attente' && existingKycData?.status !== 'refuse') {
        throw createKYCStepError(
          'KYC-STEP-C',
          'Votre dossier KYC est déjà en cours de vérification par l’administration.'
        );
      }
    }

    // Pré-validation serveur best-effort (bloque en 409 si serveur confirme dossier actif)
    if (freshIdToken && typeof fetch === 'function') {
      try {
        const authzRes = await fetch('/api/courier/kyc/authorize-upload', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${freshIdToken}`,
          },
          signal: options?.signal,
        });
        if (authzRes.status === 409) {
          const authzBody = await authzRes.json().catch(() => ({}));
          throw createKYCStepError(
            'KYC-STEP-C',
            authzBody?.error || 'Votre dossier KYC est déjà en attente ou validé côté serveur.'
          );
        }
      } catch (authzErr: any) {
        if (authzErr?.stepCode === 'KYC-STEP-C') {
          throw authzErr;
        }
        if (authzErr?.name === 'AbortError') {
          throw createKYCStepError('KYC-STEP-B', 'Soumission annulée par l’utilisateur.');
        }
      }
    }

    // KYC-STEP-B : Téléversement privé des justificatifs (CIP = 1 face unique, autres pièces = recto/verso, permis facultatif)
    const isSingleFaceId = isSingleSidedIdType(data.idType);
    const slotOrder: KycDocumentSlotKey[] = isSingleFaceId
      ? ['idFront', 'drivingLicenseFront', 'drivingLicenseBack']
      : ['idFront', 'idBack', 'drivingLicenseFront', 'drivingLicenseBack'];
    const requiredSlots = new Set<KycDocumentSlotKey>(
      isSingleFaceId ? ['idFront'] : ['idFront', 'idBack']
    );
    const slotToDocType: Record<KycDocumentSlotKey, KycStorageDocType> = {
      idFront: 'id_front',
      idBack: 'id_back',
      drivingLicenseFront: 'driving_license_front',
      drivingLicenseBack: 'driving_license_back',
    };
    const slotLabels: Record<KycDocumentSlotKey, string> = {
      idFront: isSingleFaceId ? 'Face unique du CIP' : "Recto de la pièce d'identité",
      idBack: "Verso de la pièce d'identité",
      drivingLicenseFront: 'Recto du permis de conduire',
      drivingLicenseBack: 'Verso du permis de conduire',
    };

    const uploadedAssetsBySlot: Partial<Record<KycDocumentSlotKey, UploadedKYCDocumentResult>> = {
      ...(options?.reuseUploadedAssetsBySlot || {}),
    };
    const finalDocsMeta: Partial<Record<KycDocumentSlotKey, KycUploadedDocumentMeta>> = {};
    const pendingFiles = data.pendingFiles || {};
    const hasExplicitDocumentsMap = Boolean(data.documents && typeof data.documents === 'object');

    for (let idx = 0; idx < slotOrder.length; idx += 1) {
      const slotKey = slotOrder[idx];
      const docType = slotToDocType[slotKey];
      const basePct = Math.round((idx / slotOrder.length) * 100);
      const pendingFile = pendingFiles[slotKey];

      if (pendingFile) {
        try {
          const uploaded = await uploadKYCDocument(cleanCourierId, docType, pendingFile, {
            originalFileName: (pendingFile as File).name,
            onProgress: (pct) => {
              options?.onSlotProgress?.(slotKey, pct);
              options?.onProgress?.(Math.min(98, basePct + Math.round(pct / slotOrder.length)));
            },
            signal: options?.signal,
          });
          uploadedAssetsBySlot[slotKey] = uploaded;
          options?.onSlotUploaded?.(slotKey, uploaded);
          finalDocsMeta[slotKey] = {
            uploaded: true,
            storagePath: uploaded.storagePath,
            docType,
            fileName: uploaded.fileName,
            ...(uploaded.originalFileName ? { originalFileName: uploaded.originalFileName } : {}),
            mimeType: uploaded.contentType,
            size: uploaded.size,
            uploadedAt: uploaded.uploadedAt,
            uploadedBy: cleanCourierId,
          };
        } catch (upErr: any) {
          throw createKYCStepError(
            upErr?.stepCode || 'KYC-STEP-B',
            `${slotLabels[slotKey]} : ${upErr?.message || 'échec du téléversement sécurisé.'}`,
            {
              originalCode: upErr?.originalCode,
              uploadedAssetsBySlot,
            }
          );
        }
        continue;
      }

      const reusedAsset = uploadedAssetsBySlot[slotKey];
      if (reusedAsset && reusedAsset.storagePath) {
        finalDocsMeta[slotKey] = {
          uploaded: true,
          storagePath: reusedAsset.storagePath,
          docType,
          fileName: reusedAsset.fileName,
          ...(reusedAsset.originalFileName ? { originalFileName: reusedAsset.originalFileName } : {}),
          mimeType: reusedAsset.contentType,
          size: reusedAsset.size,
          uploadedAt: reusedAsset.uploadedAt || new Date().toISOString(),
          uploadedBy: cleanCourierId,
        };
        options?.onSlotProgress?.(slotKey, 100);
        options?.onProgress?.(Math.round(((idx + 1) / slotOrder.length) * 100));
        continue;
      }

      const providedSlot = hasExplicitDocumentsMap
        ? data.documents?.[slotKey]
        : existingKycData?.documents?.[slotKey];
      if (
        providedSlot &&
        typeof providedSlot === 'object' &&
        providedSlot.uploaded !== false &&
        typeof providedSlot.storagePath === 'string' &&
        providedSlot.storagePath.startsWith(`kyc/${cleanCourierId}/`)
      ) {
        finalDocsMeta[slotKey] = {
          uploaded: true,
          storagePath: providedSlot.storagePath,
          docType,
          fileName: providedSlot.fileName || providedSlot.storagePath.split('/').pop() || `${docType}.bin`,
          ...(providedSlot.originalFileName ? { originalFileName: providedSlot.originalFileName } : {}),
          mimeType: providedSlot.mimeType || 'image/jpeg',
          ...(typeof providedSlot.size === 'number' && providedSlot.size > 0 ? { size: providedSlot.size } : {}),
          uploadedAt: providedSlot.uploadedAt || new Date().toISOString(),
          uploadedBy: cleanCourierId,
        };
        options?.onSlotProgress?.(slotKey, 100);
        options?.onProgress?.(Math.round(((idx + 1) / slotOrder.length) * 100));
        continue;
      }

      if (requiredSlots.has(slotKey)) {
        throw createKYCStepError(
          'KYC-STEP-B',
          `Justificatif obligatoire manquant : ${slotLabels[slotKey]}.`,
          { uploadedAssetsBySlot }
        );
      }
      options?.onProgress?.(Math.round(((idx + 1) / slotOrder.length) * 100));
    }

    const idFrontMeta = finalDocsMeta.idFront!;
    if (!isSingleFaceId && !finalDocsMeta.idBack) {
      throw createKYCStepError(
        'KYC-STEP-B',
        `Justificatif obligatoire manquant : ${slotLabels.idBack}.`,
        { uploadedAssetsBySlot }
      );
    }
    const firestoreDocumentsPayload: Record<string, KycUploadedDocumentMeta> = {
      idFront: idFrontMeta,
      ...(!isSingleFaceId && finalDocsMeta.idBack ? { idBack: finalDocsMeta.idBack } : {}),
      ...(finalDocsMeta.drivingLicenseFront ? { drivingLicenseFront: finalDocsMeta.drivingLicenseFront } : {}),
      ...(finalDocsMeta.drivingLicenseBack ? { drivingLicenseBack: finalDocsMeta.drivingLicenseBack } : {}),
    };

    const cleanFullName = (data.fullName || userProfile?.fullName || courierSettings.fullName || 'Coursier LivraLink').trim();
    const safeFullName = cleanFullName.length >= 2 ? cleanFullName.slice(0, 128) : `${cleanFullName} LL`.slice(0, 128);
    const cleanPhone = (data.phone || userProfile?.phone || courierSettings.phone || '').trim().slice(0, 32);
    const cleanEmail = (userProfile?.email || courierSettings.email || activeUser.email || '').trim().toLowerCase().slice(0, 128);
    const nowEpoch = Date.now();

    const newReq: KYCUserRequest = {
      id: cleanCourierId,
      courierId: cleanCourierId,
      lastName: data.lastName?.trim(),
      firstName: data.firstName?.trim(),
      fullName: safeFullName,
      phone: cleanPhone,
      email: cleanEmail,
      role: 'coursier',
      vehicleType: data.vehicleType || courierSettings.vehicleType || 'Moto',
      vehiclePlate: data.vehiclePlate || courierSettings.vehiclePlate || '',
      idType: data.idType || 'CIP',
      npi: data.npi?.trim() || undefined,
      idNumber: data.idNumber || '',
      ifuNumber: data.ifuNumber?.trim() || undefined,
      operatingZone: data.operatingZone || userProfile?.locationCommune || 'Cotonou',
      submittedAt: new Date(nowEpoch).toISOString(),
      status: 'en_attente',
      documentStoragePath: idFrontMeta.storagePath,
      documentMimeType: idFrontMeta.mimeType,
      documentFileName: idFrontMeta.originalFileName || idFrontMeta.fileName,
      documents: {
        ...firestoreDocumentsPayload,
        cni: true,
        permis: Boolean(finalDocsMeta.drivingLicenseFront || finalDocsMeta.drivingLicenseBack),
      },
    };

    // KYC-STEP-D & KYC-STEP-E : Écriture atomique /kyc/{uid} + /users/{uid}
    const updateAllowedFields: Record<string, any> = {
      fullName: newReq.fullName,
      phone: newReq.phone,
      email: newReq.email || '',
      vehicleType: newReq.vehicleType,
      vehiclePlate: newReq.vehiclePlate || '',
      idType: newReq.idType || 'CIP',
      idNumber: newReq.idNumber,
      operatingZone: newReq.operatingZone,
      documentPhotoUrl: '',
      documentStoragePath: idFrontMeta.storagePath,
      documentMimeType: idFrontMeta.mimeType,
      documentFileName: idFrontMeta.originalFileName || idFrontMeta.fileName,
      documents: firestoreDocumentsPayload,
      status: 'en_attente',
      isApproved: false,
      verified: false,
      submittedAt: nowEpoch,
      updatedAt: nowEpoch,
    };
    if (newReq.lastName) updateAllowedFields.lastName = newReq.lastName;
    if (newReq.firstName) updateAllowedFields.firstName = newReq.firstName;
    if (newReq.ifuNumber) updateAllowedFields.ifuNumber = newReq.ifuNumber;
    if (newReq.npi) updateAllowedFields.npi = newReq.npi;

    const batch = writeBatch(db);
    if (existingKycData) {
      const updatePayload: Record<string, any> = { ...updateAllowedFields };
      if (!existingKycData.id) updatePayload.id = cleanCourierId;
      if (!existingKycData.userId) updatePayload.userId = cleanCourierId;
      if (!existingKycData.courierId) updatePayload.courierId = cleanCourierId;
      if (!existingKycData.role) updatePayload.role = 'coursier';
      batch.update(kycRef, updatePayload);
    } else {
      batch.set(kycRef, {
        id: cleanCourierId,
        userId: cleanCourierId,
        courierId: cleanCourierId,
        role: 'coursier',
        createdAt: nowEpoch,
        ...updateAllowedFields,
      });
    }

    const userNowIso = new Date(nowEpoch).toISOString();
    if (userSnap.exists()) {
      const existingUser = userSnap.data() || {};
      const userPatch: Record<string, any> = {
        kycStatus: 'en_attente',
        kycSubmittedAt: userNowIso,
        updatedAt: userNowIso,
      };
      if (!existingUser.uid) userPatch.uid = cleanCourierId;
      if (typeof existingUser.email !== 'string' || existingUser.email.trim().length < 5) {
        const tokenEmail = (activeUser.email || '').trim();
        if (tokenEmail.length >= 5) userPatch.email = tokenEmail;
      }
      const existingRoleNorm = typeof existingUser.role === 'string' ? existingUser.role.trim().toLowerCase() : '';
      if (!existingRoleNorm || existingRoleNorm === 'coursier' || existingRoleNorm === 'courier' || existingRoleNorm === 'driver') {
        userPatch.role = 'livreur';
      }
      if (typeof existingUser.phone !== 'string') userPatch.phone = cleanPhone;
      if (typeof existingUser.fullName !== 'string' || existingUser.fullName.trim().length < 2) {
        userPatch.fullName = safeFullName;
      }
      batch.update(userRef, userPatch);
    } else {
      batch.set(
        userRef,
        {
          uid: cleanCourierId,
          email: newReq.email || activeUser.email || `${cleanCourierId}@livralink.bj`,
          fullName: newReq.fullName,
          phone: newReq.phone,
          role: 'livreur',
          isKycVerified: false,
          kycStatus: 'en_attente',
          kycSubmittedAt: userNowIso,
          createdAt: userNowIso,
          updatedAt: userNowIso,
        },
        { merge: true }
      );
    }

    try {
      await batch.commit();
    } catch (fsErr: any) {
      const code = String(fsErr?.code || '');
      const rawMsg = String(fsErr?.message || '');
      const isPermissionDenied =
        code === 'permission-denied' || /permission-denied|Missing or insufficient permissions/i.test(rawMsg);
      const stepCode = rawMsg.includes('/users/') ? 'KYC-STEP-E' : 'KYC-STEP-D';
      const friendlyMsg = isPermissionDenied
        ? 'Enregistrement refusé par les règles de sécurité Firestore (/kyc ou /users). Vérifiez que votre e-mail est vérifié et que votre dossier n’est pas déjà verrouillé.'
        : rawMsg || 'Erreur lors de l’enregistrement du dossier KYC dans Firestore.';
      console.warn(`[${stepCode}] Échec commit Firestore:`, code || 'error');
      throw createKYCStepError(stepCode, friendlyMsg, {
        originalCode: code,
        uploadedAssetsBySlot,
      });
    }

    // Nettoyage sécurisé des anciens fichiers remplacés APRÈS succès du commit Firestore
    const activePaths = new Set(
      [
        firestoreDocumentsPayload.idFront?.storagePath,
        firestoreDocumentsPayload.idBack?.storagePath,
        firestoreDocumentsPayload.drivingLicenseFront?.storagePath,
        firestoreDocumentsPayload.drivingLicenseBack?.storagePath,
      ].filter((p): p is string => Boolean(p))
    );
    if (Array.isArray(options?.replacedStoragePaths)) {
      for (const oldPath of options.replacedStoragePaths) {
        if (oldPath && !activePaths.has(oldPath)) {
          void cleanupOrphanKYCDocument(oldPath);
        }
      }
    }

    // Notification persistante + alerte e-mail administrateur + synchronisation kycLocked claim (best-effort)
    if (freshIdToken && typeof fetch === 'function') {
      fetch('/api/courier/kyc/notify-submitted', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${freshIdToken}`,
        },
      }).catch((err) => console.warn('Notice notification admin KYC:', err?.message || err));
    }

    setKycRequests(prev => [
      newReq,
      ...prev.filter(r => r.id !== cleanCourierId && r.courierId !== cleanCourierId),
    ]);

    setCourierSettings(prev => {
      const updated = {
        ...prev,
        isKycVerified: false,
        kycStatus: 'en_attente' as const,
      };
      try {
        localStorage.setItem(`livralink_courier_settings_${cleanCourierId}`, JSON.stringify(updated));
      } catch {}
      return updated;
    });

    if (userProfile?.role === 'livreur' || userProfile?.uid === cleanCourierId) {
      setUserProfile(prev => (prev ? { ...prev, isKycVerified: false, kycStatus: 'en_attente' } : null));
    }

    const submittedDocCount = Object.keys(firestoreDocumentsPayload).length;
    const docDesc = newReq.idNumber
      ? `${newReq.idType} #${newReq.idNumber}`
      : `${newReq.idType || 'Pièce'}${newReq.vehiclePlate ? ` • Plaque ${newReq.vehiclePlate}` : ''}`;
    addAuditLog('kyc', 'Dépôt Dossier KYC', `Dossier #${cleanCourierId} soumis par ${newReq.fullName} (${submittedDocCount} justificatif(s))`);
    addNotification({
      type: 'kyc',
      title: 'Dossier KYC transmis',
      message: `Votre dossier KYC avec ${submittedDocCount} justificatif(s) (${docDesc}) a été transmis pour accréditation.`,
      actionView: 'livreur_dashboard',
    });

    const targetEmail = userProfile?.email || courierSettings.email || activeUser.email || '';
    if (targetEmail) {
      sendKycSubmissionEmail({
        email: targetEmail,
        fullName: newReq.fullName,
        role: 'livreur',
        idType: newReq.idType,
        idNumber: newReq.idNumber,
      }).catch(err => console.warn('Notice email dépôt KYC:', err));
    }

    showToast(`Dossier KYC complet transmis avec succès ! En attente de validation administrative.`, 'success');
    return newReq;
    } finally {
      inFlightKycSubmitUidsRef.current.delete(cleanCourierId);
    }
  };

  const approveKYC = async (requestId: string): Promise<boolean> => {
    if (!isAdminAuthenticated) {
      showToast('Action réservée au Super-Admin authentifié.', 'error');
      return false;
    }
    if (!auth.currentUser) {
      showToast('Session Firebase requise pour valider un dossier KYC.', 'error');
      return false;
    }

    const targetReq = kycRequests.find(r => r.id === requestId || r.courierId === requestId);
    const approvedCourierName = targetReq?.fullName || '';
    const approvedCourierId = targetReq?.courierId || requestId;

    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/kyc/decision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          targetUid: approvedCourierId,
          requestId: targetReq?.id || requestId,
          decision: 'valide',
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const cleanErr = String(data.error || '').replace(/^\[KYC-STEP-[A-Z0-9]+\]\s*/i, '');
        showToast(cleanErr || 'Échec de validation KYC sur le serveur.', 'error');
        return false;
      }
    } catch (err: any) {
      const cleanErr = String(err?.message || '').replace(/^\[KYC-STEP-[A-Z0-9]+\]\s*/i, '');
      showToast(cleanErr || 'Erreur réseau lors de la validation KYC.', 'error');
      return false;
    }

    setKycRequests(prev =>
      prev.map(req => (req.id === requestId || req.courierId === approvedCourierId ? { ...req, status: 'valide' as const } : req))
    );

    setCouriers(prev =>
      prev.map(c =>
        c.id === approvedCourierId
          ? { ...c, isKycVerified: true, kycStatus: 'valide' as const, badge: 'Livreur Vérifié KYC' }
          : c
      )
    );

    setSelectedCourier(prev =>
      prev.id === approvedCourierId
        ? { ...prev, isKycVerified: true, kycStatus: 'valide' as const, badge: 'Livreur Vérifié KYC' }
        : prev
    );

    if (userProfile && userProfile.uid === approvedCourierId) {
      setUserProfile(prev => (prev ? { ...prev, isKycVerified: true, kycStatus: 'valide' } : null));
      setCourierSettings(prev => ({ ...prev, isKycVerified: true, kycStatus: 'valide' }));
    }

    addAuditLog('kyc', 'Validation KYC', `Dossier ${requestId} approuvé par l'administrateur (${approvedCourierName})`);
    showToast(`Dossier KYC (${approvedCourierName || requestId}) approuvé avec succès !`, 'success');
    void refreshAdminData(true);
    return true;
  };

  const rejectKYC = async (requestId: string, reason?: string): Promise<boolean> => {
    if (!isAdminAuthenticated) {
      showToast('Action réservée au Super-Admin authentifié.', 'error');
      return false;
    }
    if (!auth.currentUser) {
      showToast('Session Firebase requise pour refuser un dossier KYC.', 'error');
      return false;
    }

    const rejectionReason = reason || 'Documents d\'identité non conformes ou illisibles.';
    const targetReq = kycRequests.find(r => r.id === requestId || r.courierId === requestId);
    const targetCourierId = targetReq?.courierId || requestId;

    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/kyc/decision', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          targetUid: targetCourierId,
          requestId: targetReq?.id || requestId,
          decision: 'refuse',
          reason: rejectionReason,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const cleanErr = String(data.error || '').replace(/^\[KYC-STEP-[A-Z0-9]+\]\s*/i, '');
        showToast(cleanErr || 'Échec du rejet KYC sur le serveur.', 'error');
        return false;
      }
    } catch (err: any) {
      const cleanErr = String(err?.message || '').replace(/^\[KYC-STEP-[A-Z0-9]+\]\s*/i, '');
      showToast(cleanErr || 'Erreur réseau lors du rejet KYC.', 'error');
      return false;
    }

    setKycRequests(prev =>
      prev.map(req => (req.id === requestId || req.courierId === targetCourierId ? { ...req, status: 'refuse' as const, rejectionReason } : req))
    );

    setCouriers(prev =>
      prev.map(c =>
        c.id === targetCourierId
          ? { ...c, isKycVerified: false, kycStatus: 'refuse' as const, kycRejectionReason: rejectionReason }
          : c
      )
    );

    if (userProfile && userProfile.uid === targetCourierId) {
      setUserProfile(prev => (prev ? { ...prev, isKycVerified: false, kycStatus: 'refuse' } : null));
      setCourierSettings(prev => ({ ...prev, isKycVerified: false, kycStatus: 'refuse', kycRejectionReason: rejectionReason }));
    }

    addAuditLog('kyc', 'Rejet KYC', `Dossier ${requestId} rejeté : ${rejectionReason}`);
    showToast(`Dossier KYC rejeté : ${rejectionReason}`, 'error');
    void refreshAdminData(true);
    return true;
  };

  const analyzeKYCWithGemini = async (
    requestId: string,
    options?: { force?: boolean }
  ): Promise<{ success: boolean; aiAnalysis?: KycAiAnalysisData; error?: string; code?: string }> => {
    if (!isAdminAuthenticated) {
      const error = 'Action réservée au Super-Admin authentifié.';
      showToast(error, 'error');
      return { success: false, error, code: 'ADMIN_REQUIRED' };
    }
    if (!auth.currentUser) {
      const error = "Session Firebase requise pour lancer l'analyse Gemini.";
      showToast(error, 'error');
      return { success: false, error, code: 'AUTH_REQUIRED' };
    }

    const targetReq = kycRequests.find((r) => r.id === requestId || r.courierId === requestId);
    const resolvedId = targetReq?.id || requestId;

    setKycRequests((prev) =>
      prev.map((req) =>
        req.id === resolvedId || req.courierId === resolvedId
          ? {
              ...req,
              aiAnalysis: {
                ...(req.aiAnalysis || { status: 'processing' }),
                status: 'processing',
                provider: 'gemini',
                startedAt: new Date().toISOString(),
                error: undefined,
              },
            }
          : req
      )
    );

    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch(`/api/admin/kyc/${encodeURIComponent(resolvedId)}/analyze`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ force: Boolean(options?.force) }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.aiAnalysis) {
        const errMsg = data?.error || "Échec de l'analyse documentaire Gemini sur le serveur.";
        const errCode = data?.code || 'GEMINI_ANALYSIS_FAILED';
        setKycRequests((prev) =>
          prev.map((req) =>
            req.id === resolvedId || req.courierId === resolvedId
              ? {
                  ...req,
                  aiAnalysis: {
                    ...(req.aiAnalysis || { status: 'failed' }),
                    status: 'failed',
                    provider: 'gemini',
                    analyzedAt: new Date().toISOString(),
                    error: errMsg,
                    errorCode: errCode,
                  },
                }
              : req
          )
        );
        showToast(errMsg, 'error');
        return { success: false, error: errMsg, code: errCode };
      }

      const aiAnalysis = data.aiAnalysis as KycAiAnalysisData;
      setKycRequests((prev) =>
        prev.map((req) =>
          req.id === resolvedId || req.courierId === resolvedId
            ? { ...req, aiAnalysis }
            : req
        )
      );

      addAuditLog(
        'kyc',
        'Analyse IA Gemini KYC',
        `Rapport d'aide à la décision généré pour le dossier ${resolvedId} (statut dossier inchangé)`
      );
      showToast('Analyse documentaire Gemini terminée.', 'success');
      return { success: true, aiAnalysis };
    } catch (err: any) {
      const errMsg = err?.message || "Erreur réseau lors de l'analyse Gemini.";
      setKycRequests((prev) =>
        prev.map((req) =>
          req.id === resolvedId || req.courierId === resolvedId
            ? {
                ...req,
                aiAnalysis: {
                  ...(req.aiAnalysis || { status: 'failed' }),
                  status: 'failed',
                  provider: 'gemini',
                  analyzedAt: new Date().toISOString(),
                  error: errMsg,
                },
              }
            : req
        )
      );
      showToast(errMsg, 'error');
      return { success: false, error: errMsg, code: 'NETWORK_ERROR' };
    }
  };

  const rateCourier = (
    orderId: string,
    courierId: string,
    rating: number,
    comment?: string,
    tags?: string[],
    ratedBy?: string
  ) => {
    const nowTime =
      new Date().toLocaleDateString('fr-FR') +
      ' à ' +
      new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const courierRatingData = {
      rating,
      ...(comment ? { comment } : {}),
      tags: tags || [],
      ratedAt: nowTime,
      ratedBy: ratedBy || merchantSettings.storeName || 'Commerçant',
    };

    // Update delivery order
    setDeliveries(prev =>
      prev.map(ord => {
        if (ord.id === orderId) {
          return {
            ...ord,
            courierRating: courierRatingData,
          };
        }
        return ord;
      })
    );

    if (selectedDelivery && selectedDelivery.id === orderId) {
      setSelectedDelivery(prev => (prev ? { ...prev, courierRating: courierRatingData } : null));
    }

    // Persist rating cleanly to Firestore (allowed once by owning vendor on delivered orders)
    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (auth.currentUser && auth.currentUser.emailVerified && cleanDocId) {
      updateDoc(doc(db, 'deliveries', cleanDocId), {
        courierRating: courierRatingData,
        updatedAt: Date.now(),
      }).catch((err: any) => {
        console.warn('Erreur persistance Firestore courierRating:', err?.message || err);
      });
    }

    // Update courier average rating and review count
    setCouriers(prev =>
      prev.map(c => {
        if (
          c.id === courierId ||
          (selectedDelivery?.courier && c.name.toLowerCase() === selectedDelivery.courier.name.toLowerCase())
        ) {
          const currentTotal = c.totalReviews || c.totalDeliveries || 10;
          const currentRating = c.rating || 5.0;
          const newAvg = Number((((currentRating * currentTotal) + rating) / (currentTotal + 1)).toFixed(1));
          return {
            ...c,
            rating: newAvg,
            totalReviews: currentTotal + 1,
          };
        }
        return c;
      })
    );

    // Update selectedCourier if matched
    setSelectedCourier(prev => {
      if (
        prev.id === courierId ||
        (selectedDelivery?.courier && prev.name.toLowerCase() === selectedDelivery.courier.name.toLowerCase())
      ) {
        const currentTotal = prev.totalReviews || prev.totalDeliveries || 10;
        const currentRating = prev.rating || 5.0;
        const newAvg = Number((((currentRating * currentTotal) + rating) / (currentTotal + 1)).toFixed(1));
        return {
          ...prev,
          rating: newAvg,
          totalReviews: currentTotal + 1,
        };
      }
      return prev;
    });

    addAuditLog(
      'system',
      `Évaluation Livreur ${orderId}`,
      `Note de ${rating}/5 attribuée à ${selectedDelivery?.courier?.name || courierId} par ${courierRatingData.ratedBy}`
    );

    addNotification({
      type: 'order_status',
      recipientId: courierId || undefined,
      title: 'Nouvel avis reçu !',
      message: `Vous avez reçu une note de ${rating}/5 étoiles de la part de ${courierRatingData.ratedBy} pour la course ${orderId}.`,
      orderId,
      actionView: 'livreur_dashboard',
    });

    if (courierId) {
      void dispatchTrustedNotification({
        type: 'order_status',
        recipientId: courierId,
        title: 'Nouvel avis reçu !',
        message: `Vous avez reçu une note de ${rating}/5 étoiles de la part de ${courierRatingData.ratedBy} pour la course ${orderId}.`,
        orderId,
        actionView: 'livreur_dashboard',
        dedupKey: `rating:${cleanDocId}:${courierId}`,
      });
    }
  };

  const resolveDispute = (orderId: string, resolutionNote: string) => {
    updateDeliveryStatus(orderId, 'en_cours', `Litige résolu par Dispatch : ${resolutionNote}`);
    addAuditLog('dispute', `Litige résolu sur ${orderId}`, resolutionNote);
    showToast(`Litige résolu sur la course ${orderId}`, 'success');
  };

  // --- Admin Couriers Management ---
  const addCourier = async (newCourier: Partial<Courier>) => {
    const id = `c_${Date.now()}_${secureRandomHex(3)}`;
    const initials = newCourier.name
      ? newCourier.name.split(' ').map(w => w[0]).join('').toUpperCase().substring(0, 2)
      : 'LV';

    const courier: Courier = {
      id,
      name: newCourier.name || 'Nouveau Livreur',
      phone: newCourier.phone || '+229 97 00 00 00',
      email: newCourier.email || '',
      avatarInitials: initials,
      rating: 5.0,
      totalDeliveries: 0,
      vehicle: newCourier.vehicle || 'Moto 125cc',
      vehiclePlate: newCourier.vehiclePlate || 'BJ-0000-RB',
      zone: newCourier.zone || 'Cotonou Centre',
      distanceKm: 1.5,
      etaMinutes: 10,
      status: 'en_ligne',
      courierWalletBalanceFCFA: 0,
      priceFCFA: 2500,
      commissionFCFA: 0,
      netEarningFCFA: 2500,
      badge: 'Nouveau Partenaire',
      isKycVerified: false,
      kycStatus: 'non_soumis',
      createdAt: new Date().toISOString().split('T')[0]
    };

    if (auth.currentUser && isAdminAuthenticated) {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch('/api/admin/directory/user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            uid: id,
            role: 'livreur',
            fullName: courier.name,
            phone: courier.phone,
            email: courier.email,
            vehicle: courier.vehicle,
            zone: courier.zone,
            isKycVerified: false,
          }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || 'Échec de l\'enregistrement serveur du livreur.', 'error');
          return;
        }
      } catch {
        showToast('Impossible de joindre le serveur pour enregistrer le livreur.', 'error');
        return;
      }
    }

    setCouriers(prev => [courier, ...prev]);
    addAuditLog('system', 'Livreur ajouté', `Nouveau coursier ${courier.name} (${courier.vehicle}) enregistré`);
    showToast(`Livreur ${courier.name} ajouté avec succès !`, 'success');
  };

  const updateCourier = async (id: string, updates: Partial<Courier>) => {
    if (!isAdminAuthenticated) return;
    if (auth.currentUser) {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/admin/directory/user/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(updates),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || 'Mise à jour du coursier refusée par le serveur.', 'error');
          return;
        }
      } catch {
        showToast('Erreur réseau lors de la mise à jour du coursier.', 'error');
        return;
      }
    }
    setCouriers(prev =>
      prev.map(c => c.id === id ? { ...c, ...updates } : c)
    );
    addAuditLog('system', 'Livreur modifié', `Mise à jour des informations pour le coursier #${id}`);
    showToast(`Informations du coursier mises à jour !`, 'success');
  };

  const toggleCourierStatus = async (id: string) => {
    if (!isAdminAuthenticated) return;
    const target = couriers.find(c => c.id === id);
    if (!target) return;
    const newStatus = target.status === 'suspendu' ? 'en_ligne' : 'suspendu';

    const commitLocalUpdate = () => {
      setCouriers(prev =>
        prev.map(c => (c.id === id ? { ...c, status: newStatus } : c))
      );
      addAuditLog('system', `Statut coursier #${id}`, `Statut passé à: ${newStatus}`);
      showToast(`Coursier ${target.name} est maintenant : ${newStatus.toUpperCase()}`, newStatus === 'suspendu' ? 'error' : 'success');
    };

    if (auth.currentUser) {
      const currentUser = auth.currentUser;
      await executeAdminDirectoryMutation({
        request: async () => {
          const token = await currentUser.getIdToken();
          return fetch(`/api/admin/directory/user/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ status: newStatus }),
          });
        },
        fallbackErrorMessage: 'Modification du statut coursier refusée par le serveur.',
        networkErrorMessage: 'Erreur réseau lors de la modification du statut coursier.',
        onSuccess: commitLocalUpdate,
        onError: (msg) => showToast(msg, 'error'),
      });
      return;
    }

    commitLocalUpdate();
  };

  // --- Admin Delivery Management (Supervision) ---
  const deleteDelivery = async (orderId: string) => {
    if (!isAdminAuthenticated) return;
    const commitLocalDelete = () => {
      setDeliveries(prev => prev.filter(d => d.id !== orderId));
      if (selectedDelivery?.id === orderId) {
        setSelectedDelivery(null);
      }
      addAuditLog('system', `Course supprimée ${orderId}`, `Suppression définitive effectuée par le Superviseur`);
      showToast(`Course ${orderId} supprimée avec succès.`, 'info');
    };

    if (auth.currentUser) {
      const currentUser = auth.currentUser;
      const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
      await executeAdminDirectoryMutation({
        request: async () => {
          const token = await currentUser.getIdToken();
          return fetch(`/api/admin/deliveries/${encodeURIComponent(cleanDocId)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
        },
        fallbackErrorMessage: 'Échec suppression Firestore de la course.',
        networkErrorMessage: 'Erreur réseau lors de la suppression de la course.',
        onSuccess: commitLocalDelete,
        onError: (msg) => showToast(msg, 'error'),
      });
      return;
    }

    commitLocalDelete();
  };

  const duplicateDeliveryOrder = (orderId: string): boolean => {
    const targetOrder = deliveriesRef.current.find((d) => d.id === orderId);
    const activeUid = userProfile?.uid || firebaseUser?.uid;
    const isSupervisory = isAdminAuthenticated || isDirectorModeActive;
    const draft = sanitizeDuplicateOrderDraft(targetOrder, activeUid, isSupervisory);
    if (!draft) {
      showToast('Action non autorisée : vous ne pouvez dupliquer que vos propres livraisons.', 'error');
      return false;
    }
    setDeliveryDraft(draft);
    setCurrentView('vendeur_new_delivery');
    showToast(`Modèle copié depuis ${targetOrder?.id}. Complétez ou publiez votre nouvelle course.`, 'info');
    return true;
  };

  const updateDeliveryDetails = async (orderId: string, updates: Partial<DeliveryOrder>): Promise<boolean> => {
    const activeUid = userProfile?.uid || firebaseUser?.uid;
    const isSupervisory = isAdminAuthenticated || isDirectorModeActive;
    const targetOrder = deliveriesRef.current.find((d) => d.id === orderId);

    if (!targetOrder) return false;
    if (!isSupervisory && !isOrderOwnedByVendor(targetOrder, activeUid)) {
      showToast('Accès refusé : vous ne pouvez modifier que vos propres commandes.', 'error');
      return false;
    }
    if (!isSupervisory && targetOrder.status !== 'en_attente') {
      showToast('Modification verrouillée : cette course a déjà été prise en charge.', 'error');
      return false;
    }
    if (!auth.currentUser) {
      showToast('Authentification requise pour modifier cette course.', 'error');
      return false;
    }

    const requestPatch: Record<string, any> = isSupervisory
      ? {
          ...(updates.clientName !== undefined ? { clientName: updates.clientName } : {}),
          ...(updates.clientPhone !== undefined ? { clientPhone: updates.clientPhone } : {}),
          ...(updates.itemDescription !== undefined ? { itemDescription: updates.itemDescription } : {}),
          ...(updates.pickupLocation !== undefined ? { pickupLocation: updates.pickupLocation } : {}),
          ...(updates.dropoffLocation !== undefined ? { dropoffLocation: updates.dropoffLocation } : {}),
          ...(updates.itemValueCOD !== undefined ? { itemValueCOD: updates.itemValueCOD } : {}),
          ...(updates.itemWeightKg !== undefined ? { itemWeightKg: updates.itemWeightKg } : {}),
          ...(updates.isFragile !== undefined ? { isFragile: updates.isFragile } : {}),
          ...(updates.deliveryType !== undefined ? { deliveryType: updates.deliveryType } : {}),
          ...(updates.vehicleCategory !== undefined ? { vehicleCategory: updates.vehicleCategory } : {}),
          ...(updates.promoCode !== undefined ? { promoCode: updates.promoCode } : {}),
          ...(updates.deliveryFee !== undefined ? { deliveryFee: updates.deliveryFee } : {}),
          ...(updates.status !== undefined ? { status: updates.status } : {}),
          ...(updates.statusNote !== undefined ? { statusNote: updates.statusNote } : {}),
        }
      : {
          ...(updates.clientName !== undefined ? { clientName: updates.clientName } : {}),
          ...(updates.clientPhone !== undefined ? { clientPhone: updates.clientPhone } : {}),
          ...(updates.itemDescription !== undefined ? { itemDescription: updates.itemDescription } : {}),
          ...(updates.pickupLocation !== undefined ? { pickupLocation: updates.pickupLocation } : {}),
          ...(updates.dropoffLocation !== undefined ? { dropoffLocation: updates.dropoffLocation } : {}),
          ...(updates.itemValueCOD !== undefined ? { itemValueCOD: updates.itemValueCOD } : {}),
          ...(updates.itemWeightKg !== undefined ? { itemWeightKg: updates.itemWeightKg } : {}),
          ...(updates.isFragile !== undefined ? { isFragile: updates.isFragile } : {}),
          ...(updates.deliveryType !== undefined ? { deliveryType: updates.deliveryType } : {}),
          ...(updates.vehicleCategory !== undefined ? { vehicleCategory: updates.vehicleCategory } : {}),
          ...(updates.promoCode !== undefined ? { promoCode: updates.promoCode } : {}),
        };

    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');

    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(requestPatch),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success || !data?.delivery) {
        showToast(data?.error || 'Impossible de mettre à jour la livraison côté serveur.', 'error');
        return false;
      }

      const rawUpdated = data.delivery;
      setDeliveries((prev) =>
        prev.map((ord) => {
          if (ord.id !== orderId) return ord;
          const merged: DeliveryOrder = {
            ...ord,
            ...rawUpdated,
            createdAt:
              rawUpdated.createdAtIso ||
              ord.createdAt,
            merchantId: ord.merchantId,
          };
          if (isSupervisory && updates.status && updates.status !== ord.status) {
            merged.timeline = [
              ...(ord.timeline || []),
              {
                id: 't-up-' + Date.now(),
                stepNumber: (ord.timeline?.length || 0) + 1,
                title: `Statut modifié : ${updates.status.toUpperCase()}`,
                description: updates.statusNote || 'Mise à jour administrative',
                timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
                status: 'completed' as const,
              },
            ];
          }
          return merged;
        })
      );

      addAuditLog('system', `Course modifiée ${orderId}`, `Détails et montants recalculés côté serveur pour ${orderId}`);
      showToast(`Course ${orderId} mise à jour avec succès !`, 'success');
      return true;
    } catch (err: any) {
      console.warn('Erreur synchro updateDeliveryDetails:', err?.message || err);
      showToast('Erreur réseau lors de la mise à jour sécurisée de la livraison.', 'error');
      return false;
    }
  };

  // --- Admin Couriers Management (Flotte & Livreurs) ---
  const creditCourierWallet = (id: string, amount: number, note?: string) => {
    void adjustCourierWallet(id, amount, 'credit', note);
  };

  const adjustCourierWallet = async (
    id: string,
    amount: number,
    type: 'credit' | 'debit',
    note?: string,
    idempotencyKey?: string
  ): Promise<{
    ok: boolean;
    balanceAfter?: number;
    duplicate?: boolean;
    txId?: string;
    walletType?: 'courier';
    error?: string;
  }> => {
    const delta = Math.abs(Math.round(amount));
    if (!Number.isFinite(delta) || delta <= 0) {
      const error = 'Montant d’ajustement invalide.';
      showToast(error, 'error');
      return { ok: false, error };
    }

    if (!auth.currentUser || !isAdminAuthenticated) {
      const error = 'Authentification administrateur requise pour ajuster un portefeuille.';
      showToast(error, 'error');
      return { ok: false, error };
    }

    const effectiveIdempotencyKey =
      typeof idempotencyKey === 'string' && idempotencyKey.trim().length >= 6
        ? idempotencyKey.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 96)
        : `cw_adj_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;

    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/admin/wallet/adjust', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          targetUid: id,
          walletType: 'courier',
          amount: delta,
          type,
          note,
          idempotencyKey: effectiveIdempotencyKey,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        const error = data.error || 'Échec de l\'ajustement portefeuille côté serveur.';
        showToast(error, 'error');
        return { ok: false, error };
      }
      const nextBalance = Number(data.balanceAfter);
      // Never mutate frozen legacy walletBalanceFCFA (NEW-05)
      if (Number.isFinite(nextBalance)) {
        setCouriers(prev =>
          prev.map(c => (c.id === id ? { ...c, courierWalletBalanceFCFA: nextBalance } : c))
        );
      }
      const opLabel = type === 'credit' ? `+${delta.toLocaleString('fr-FR')} FCFA` : `-${delta.toLocaleString('fr-FR')} FCFA`;
      if (!data.duplicate) {
        addAuditLog('system', `Portefeuille livreur #${id} : ${opLabel}`, note || `Ajustement admin (${type})`);
      }
      showToast(
        data.duplicate
          ? `Ajustement déjà appliqué (idempotence) — Solde livreur : ${Number(data.balanceAfter).toLocaleString('fr-FR')} FCFA`
          : `Portefeuille livreur mis à jour : ${opLabel} (Solde : ${Number(data.balanceAfter).toLocaleString('fr-FR')} FCFA)`,
        'success'
      );
      return {
        ok: true,
        balanceAfter: Number.isFinite(nextBalance) ? nextBalance : undefined,
        duplicate: Boolean(data.duplicate),
        txId: typeof data.txId === 'string' ? data.txId : undefined,
        walletType: 'courier',
      };
    } catch (err: any) {
      const error = err?.message || 'Erreur réseau lors de l\'ajustement portefeuille.';
      showToast(error, 'error');
      return { ok: false, error };
    }
  };

  const deleteCourier = async (id: string) => {
    if (!isAdminAuthenticated) return;
    const commitLocalDelete = () => {
      setCouriers(prev => {
        const remaining = prev.filter(c => c.id !== id);
        if (selectedCourier.id === id && remaining.length > 0) {
          setSelectedCourier(remaining[0]);
        }
        return remaining;
      });
      addAuditLog('system', `Livreur supprimé #${id}`, `Compte coursier retiré de la flotte`);
      showToast(`Livreur retiré de la flotte avec succès.`, 'info');
    };

    if (auth.currentUser) {
      const currentUser = auth.currentUser;
      await executeAdminDirectoryMutation({
        request: async () => {
          const token = await currentUser.getIdToken();
          return fetch(`/api/admin/directory/user/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
        },
        fallbackErrorMessage: 'Suppression du livreur refusée par le serveur.',
        networkErrorMessage: 'Erreur réseau lors de la suppression du livreur.',
        onSuccess: commitLocalDelete,
        onError: (msg) => showToast(msg, 'error'),
      });
      return;
    }

    commitLocalDelete();
  };

  // --- Admin Merchants Management (Boutiques & Vendeurs) ---
  const addMerchant = async (newMerchant: Partial<Merchant>) => {
    const id = `m_${Date.now()}_${secureRandomHex(3)}`;
    const merchant: Merchant = {
      id,
      storeName: newMerchant.storeName || 'Nouvelle Boutique',
      managerName: newMerchant.managerName || 'Gérant Marchand',
      phone: newMerchant.phone || '+229 97 00 00 00',
      email: newMerchant.email || `${id}@boutique.bj`,
      commune: newMerchant.commune || 'Cotonou - Haie Vive',
      address: newMerchant.address || 'Cotonou, Bénin',
      channel: newMerchant.channel || 'WhatsApp',
      totalOrders: 0,
      totalVolumeFCFA: 0,
      rating: 5.0,
      status: 'actif',
      isVerified: false,
      preferredRateDiscountPercent: newMerchant.preferredRateDiscountPercent || 0,
      createdAt: new Date().toISOString().split('T')[0]
    };

    if (auth.currentUser && isAdminAuthenticated) {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch('/api/admin/directory/user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            uid: id,
            role: 'vendeur',
            fullName: merchant.managerName,
            storeName: merchant.storeName,
            phone: merchant.phone,
            email: merchant.email,
            commune: merchant.commune,
            address: merchant.address,
            channel: merchant.channel,
            isVerified: false,
          }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || 'Échec de l\'enregistrement serveur du marchand.', 'error');
          return;
        }
      } catch {
        showToast('Impossible de joindre le serveur pour enregistrer le marchand.', 'error');
        return;
      }
    }

    setMerchants(prev => [merchant, ...prev]);
    addAuditLog('system', 'Vendeur ajouté', `Boutique ${merchant.storeName} ajoutée au réseau`);
    showToast(`Marchand ${merchant.storeName} enregistré avec succès !`, 'success');
  };

  const updateMerchant = async (id: string, updates: Partial<Merchant>) => {
    if (!isAdminAuthenticated) return;
    if (auth.currentUser) {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/admin/directory/user/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify(updates),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(data.error || 'Mise à jour de la boutique refusée par le serveur.', 'error');
          return;
        }
      } catch {
        showToast('Erreur réseau lors de la mise à jour de la boutique.', 'error');
        return;
      }
    }
    setMerchants(prev =>
      prev.map(m => m.id === id ? { ...m, ...updates } : m)
    );
    addAuditLog('system', 'Marchand modifié', `Mise à jour des coordonnées boutique #${id}`);
    showToast(`Boutique mise à jour !`, 'success');
  };

  const deleteMerchant = async (id: string) => {
    if (!isAdminAuthenticated) return;
    const commitLocalDelete = () => {
      setMerchants(prev => prev.filter(m => m.id !== id));
      addAuditLog('system', `Boutique supprimée #${id}`, `Boutique marchande retirée du réseau`);
      showToast(`Boutique supprimée avec succès.`, 'info');
    };

    if (auth.currentUser) {
      const currentUser = auth.currentUser;
      await executeAdminDirectoryMutation({
        request: async () => {
          const token = await currentUser.getIdToken();
          return fetch(`/api/admin/directory/user/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
        },
        fallbackErrorMessage: 'Suppression de la boutique refusée par le serveur.',
        networkErrorMessage: 'Erreur réseau lors de la suppression de la boutique.',
        onSuccess: commitLocalDelete,
        onError: (msg) => showToast(msg, 'error'),
      });
      return;
    }

    commitLocalDelete();
  };

  const toggleMerchantStatus = async (id: string) => {
    if (!isAdminAuthenticated) return;
    const target = merchants.find(m => m.id === id);
    if (!target) return;
    const newStatus = target.status === 'suspendu' ? 'actif' : 'suspendu';

    const commitLocalUpdate = () => {
      setMerchants(prev =>
        prev.map(m => (m.id === id ? { ...m, status: newStatus } : m))
      );
      addAuditLog('system', `Statut boutique #${id}`, `Statut passé à : ${newStatus}`);
      showToast(`Boutique ${target.storeName} : ${newStatus.toUpperCase()}`, newStatus === 'suspendu' ? 'error' : 'success');
    };

    if (auth.currentUser) {
      const currentUser = auth.currentUser;
      await executeAdminDirectoryMutation({
        request: async () => {
          const token = await currentUser.getIdToken();
          return fetch(`/api/admin/directory/user/${encodeURIComponent(id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ status: newStatus }),
          });
        },
        fallbackErrorMessage: 'Modification du statut boutique refusée par le serveur.',
        networkErrorMessage: 'Erreur réseau lors de la modification du statut boutique.',
        onSuccess: commitLocalUpdate,
        onError: (msg) => showToast(msg, 'error'),
      });
      return;
    }

    commitLocalUpdate();
  };

  const toggleMerchantVerification = async (id: string) => {
    if (!isAdminAuthenticated) return;
    const target = merchants.find(m => m.id === id);
    if (!target) return;
    const next = !target.isVerified;

    if (auth.currentUser) {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch(`/api/admin/directory/user/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ isVerified: next }),
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          showToast(
            data.error || 'Modification du badge vérifié refusée (dossier KYC validé requis).',
            'error'
          );
          return;
        }
      } catch {
        showToast('Erreur réseau lors de la modification du badge vérifié.', 'error');
        return;
      }
    }

    setMerchants(prev =>
      prev.map(m => (m.id === id ? { ...m, isVerified: next } : m))
    );
    addAuditLog('system', `Badge vérifié boutique #${id}`, next ? 'Badge accordé' : 'Badge révoqué');
    showToast(next ? `Badge vérifié accordé à ${target.storeName}` : `Badge révoqué pour ${target.storeName}`, 'info');
  };

  // --- Unified Users Management ---
  const deleteUser = (id: string, role: 'livreur' | 'vendeur' | 'admin') => {
    if (role === 'livreur') {
      deleteCourier(id);
    } else if (role === 'vendeur') {
      deleteMerchant(id);
    } else {
      showToast(`Impossible de supprimer le profil administrateur principal.`, 'error');
    }
  };

  const updateUser = (id: string, role: 'livreur' | 'vendeur' | 'admin', updates: any) => {
    if (role === 'livreur') {
      updateCourier(id, updates);
    } else if (role === 'vendeur') {
      updateMerchant(id, updates);
    } else {
      showToast(`Profil administrateur sécurisé.`, 'info');
    }
  };

  // --- Admin Full Validation Suite (Strictly Isolated Sandbox — Zero Production Mutations) ---
  const runAdminValidationSuite = async (): Promise<AdminTestResultItem[]> => {
    return executeIsolatedAdminValidationSuite({
      couriersCount: couriers.length,
      merchantsCount: merchants.length,
      authorizedAdminEmails,
      allowExpressCreation: featureFlags.allowExpressCreation,
      pricingConfig: platformConfig.pricing,
      courierRemunerationConfig: platformConfig.courierRemuneration,
      commissionsConfig: platformConfig.commissions,
      isEmailAuthorizedAdmin,
    });
  };

  const openWhatsAppModal = (phone: string, name: string, message: string) => {
    setWhatsAppData({ phone, name, message });
    setIsWhatsAppModalOpen(true);
  };

  const acceptUrgentOffer = () => {
    setIsUrgentOfferOpen(false);
    const existingUrgent = deliveriesRef.current.find(
      (d) => d.id.replace('#', '') === 'LL-4195' && d.status === 'en_attente'
    );
    if (existingUrgent) {
      void acceptDelivery(existingUrgent.id);
      return;
    }
    showToast('Cette offre prioritaire n\'est plus disponible ou a déjà été attribuée.', 'info');
  };

  const dismissUrgentOffer = () => {
    setIsUrgentOfferOpen(false);
    showToast('Course ignorée.', 'info');
  };

  const sendAdminBroadcast = async (params: {
    targetCategory?: 'all' | 'vendeurs' | 'livreurs' | 'individual' | 'tous' | 'admins' | 'individuel';
    targetUserEmail?: string;
    title: string;
    message: string;
    audience?: 'tous' | 'vendeurs' | 'livreurs' | 'admins' | 'individuel' | 'all' | 'individual';
    channel?: 'notification' | 'email' | 'both' | 'in_app';
    targetUid?: string;
    targetEmail?: string;
    sendEmailCopy?: boolean;
  }) => {
    if (!auth.currentUser) {
      showToast('Authentification Super-Admin Firebase requise.', 'error');
      return { success: false, message: 'Non authentifié' };
    }
    try {
      const token = await auth.currentUser.getIdToken();
      const payload = {
        targetCategory: params.targetCategory || params.audience || 'all',
        targetUserEmail: params.targetUserEmail || params.targetEmail,
        title: params.title,
        message: params.message,
        sendEmailCopy: params.sendEmailCopy ?? (params.channel === 'email' || params.channel === 'both'),
      };
      const response = await fetch('/api/admin/broadcast', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (response.ok && data.success) {
        showToast(data.message || 'Diffusion enregistrée avec succès !', 'success');
        return { success: true, recipientCount: data.recipientCount, message: data.message };
      } else {
        showToast(data.message || data.error || 'Erreur lors de la diffusion.', 'error');
        return { success: false, message: data.message || data.error };
      }
    } catch (err: any) {
      showToast('Impossible de contacter le serveur de diffusion.', 'error');
      return { success: false, message: err?.message || 'Erreur réseau.' };
    }
  };

  return (
    <AppContext.Provider
      value={{
        currentView,
        setCurrentView,
        viewHistory,
        navigateBack,
        canGoBack,
        currentRole,
        setCurrentRole,
        firebaseUser,
        userProfile,
        setUserProfile,
        isAuthLoading,
        isEmailVerified,
        emailVerificationActionState,
        clearEmailVerificationActionState,
        refreshEmailVerification,
        resendVerificationEmail,
        logout,
        deliveries,
        setDeliveries,
        couriers,
        setCouriers,
        merchants,
        setMerchants,
        selectedCourier,
        setSelectedCourier,
        selectedDelivery,
        setSelectedDelivery,
        merchantSettings,
        setMerchantSettings,
        courierSettings,
        setCourierSettings,
        kycRequests,
        auditLogs,
        searchQuery,
        setSearchQuery,
        pricingRules,
        setPricingRules,
        fetchDeliveries,
        createDelivery,
        relaunchDeliveryDispatch,
        advanceExpiredOffer,
        loadEligibleCouriers,
        syncCourierGpsPosition,
        gpsTrackingStatus,
        acceptDelivery,
        refuseDelivery,
        compatibleParcels,
        activeTourMeta,
        fetchCompatibleParcels,
        acceptBatchTour,
        updateDeliveryStatus,
        assignCourierToDelivery,
        validatePOD,
        generateNewOTP,
        privateOtps,
        fetchOrderPrivateOtp,
        toggleCourierAvailability,
        selectActiveCourier,
        approveKYC,
        rejectKYC,
        analyzeKYCWithGemini,
        resolveDispute,
        deleteDelivery,
        updateDeliveryDetails,
        deliveryDraft,
        setDeliveryDraft,
        duplicateDeliveryOrder,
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
        addAuditLog,
        runAdminValidationSuite,
        toastMessage,
        showToast,
        isPODModalOpen,
        setIsPODModalOpen,
        isWhatsAppModalOpen,
        setIsWhatsAppModalOpen,
        whatsAppData,
        openWhatsAppModal,
        isUrgentOfferOpen,
        setIsUrgentOfferOpen,
        urgentOfferTimer,
        acceptUrgentOffer,
        dismissUrgentOffer,
        isGoogleModalOpen,
        googleModalRole,
        openGoogleModal,
        closeGoogleModal,
        isTestModalOpen,
        setIsTestModalOpen,
        openTestModal,
        closeTestModal,
        adminActiveTab,
        setAdminActiveTab,
        courierMissionsFilter,
        setCourierMissionsFilter,
        adminSyncWarnings,
        sendAdminBroadcast,
        authorizedAdminEmails,
        isEmailAuthorizedAdmin,
        addAuthorizedAdminEmail,
        removeAuthorizedAdminEmail,
        isUserMasterAdmin,
        isAdminAuthenticated,
        adminLoginWithGoogle,
        adminLogout,
        verifyAdminPassword,
        changeAdminPassword,
        isSyncingAdminData,
        lastAdminSyncAt,
        refreshAdminData,
        themeMode,
        systemTheme,
        resolvedTheme,
        setThemeMode,
        isDarkMode,
        toggleDarkMode,
        setIsDarkMode,
        detectedLocation,
        detectAndSaveLocation,
        featureFlags,
        setFeatureFlags,
        updateFeatureFlag,
        resetFeatureFlagsToDefault,
        platformConfig,
        setPlatformConfig,
        savePlatformConfigSection: persistPlatformConfigToServer,
        computeQuotePreview,
        adminRoleId,
        adminPermissions,
        isSuperAdminMaster,
        hasAdminPermission,
        authorizedGetIdToken,
        isDirectorModeActive,
        directorTargetId,
        directorTargetName,
        impersonateMerchant,
        impersonateCourier,
        exitDirectorMode,
        priorityMissionAlert,
        dismissPriorityMissionAlert,
        simulateNewPriorityMission,
        isEmailCenterOpen,
        setIsEmailCenterOpen,
        openEmailCenter,
        closeEmailCenter,
        notifications,
        addNotification,
        markNotificationAsRead,
        markAllNotificationsAsRead,
        deleteNotification,
        clearAllNotifications,
        isNotificationCenterOpen,
        setIsNotificationCenterOpen,
        openNotificationCenter,
        closeNotificationCenter,
        sendTestNotification,
        notificationPermission,
        requestBrowserNotificationPermission,
        isLivreurSearchModalOpen,
        openLivreurSearchModal,
        closeLivreurSearchModal,
        livreurSearchTargetOrderId,
        isKYCModalOpen,
        openKYCModal,
        closeKYCModal,
        submitKYCRequest,
        isRateLivreurModalOpen,
        rateLivreurTargetOrder,
        openRateLivreurModal,
        closeRateLivreurModal,
        rateCourier,
        chatMessages,
        sendChatMessage,
        retryChatMessage,
        markChatAsRead,
        isChatModalOpen,
        chatModalOrder,
        openChatModal,
        closeChatModal,
        chatActiveTarget,
        setChatActiveTarget,
      }}
    >
      {children}
    </AppContext.Provider>
  );
};

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};
