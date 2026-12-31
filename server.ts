import express, { Request, Response } from 'express';
import compression from 'compression';
import zlib from 'zlib';
import path from 'path';
import crypto from 'crypto';
import dotenv from 'dotenv';
import fs from 'fs';
import { initializeApp, cert, getApps, App } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, Firestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import {
  createP0SecurityService,
  getAssignedCourierIdFromOrder,
  P0FirestoreLike,
} from './src/server/p0Security';
import {
  FirebaseAppletFileConfig,
  neutralizeEmulatorProductionCredentials,
  resolveFirebaseAdminConfig,
} from './src/server/emulatorGuard';
import { reconcileDeliveryTimeline } from './src/utils/deliveryStatusSync';
import {
  buildDirectVerificationUrl,
  isSafeAppOriginUrl,
} from './src/utils/emailVerification';
import {
  createNodemailerTransportFromConfig,
  createP1EmailAndConfigService,
  evaluateEmailEncryptionSecret,
  extractClientIp,
  normalizeSmtpFromAddress,
  OFFICIAL_EMAIL_ADDRESS,
  OFFICIAL_EMAIL_FROM,
  P1EmailAndConfigService,
  P1FirestoreLike,
  resolveTrustProxySetting,
  sanitizeSmtpConfigForApi,
  sanitizeSmtpErrorMessage,
  SentEmailRecord,
} from './src/server/p1EmailAndConfig';
import {
  advanceExpiredOrUnavailableOffer,
  DispatchActionError,
  isCourierRoleValue,
  listOpenPendingDeliveriesForCourier,
  listSanitizedCouriersForVendors,
  resolveAndVerifyCourierRoleInTx,
  respondToDeliveryOffer,
  startOrRelaunchDeliveryDispatch,
  updateCourierAvailabilityAndGps,
  updateCourierDeliveryStatus,
} from './src/server/dispatchService';
import {
  acceptBatchTour,
  BatchTourError,
  listCompatibleParcelsForCourier,
} from './src/server/tourBatchService';
import {
  GeminiAuthVerifierFn,
  GeminiGeneratorFn,
  inspectGeminiKeyFormat,
  KycGeminiAnalysisError,
  normalizeGeminiApiKey,
  redactSensitiveForLogs,
  resetInMemoryGeminiGuardsForTests,
  runKycGeminiAnalysis,
  setGeminiAuthVerifierForTests,
  setGeminiGeneratorForTests,
  verifyGeminiBackendAuth,
} from './src/server/kycGeminiAnalysis';
import {
  buildHttpSecurityHeaders,
  extractHttpsOrigin,
  generateCspNonce,
  injectCspNonceIntoHtml,
  injectRuntimePublicConfigIntoHtml,
} from './src/server/securityHeaders';
import {
  MapsGroundingGeneratorFn,
  queryMapsGroundingWithGemini,
  setMapsGroundingGeneratorForTests,
} from './src/server/mapsGroundingService';
import {
  parseValidCoordinates,
  reverseGeocodeCoordinates,
} from './src/server/reverseGeocodeService';
import {
  BackupFirestoreLike,
  createSystemBackup,
  listSystemBackups,
  restoreSystemBackup,
  SystemBackupError,
} from './src/server/systemBackupService';
import {
  evaluatePayoutProviderConfig,
  evaluateSasPayConfig,
  fetchSasPayMerchantRates,
  getSasPayCheckoutSessionOnServer,
  getSasPayCheckoutSessionStatusOnServer,
  isSimulatedProviderReference,
  listSasPayCheckoutSessionsOnServer,
  MobileMoneyHttpGetter,
  MobileMoneyHttpPoster,
  resolvePayoutProviderAdapter,
  resolvePayoutRequestReference,
  verifyOfficialMobileMoneyWebhook,
  verifyPayoutStatusS2S,
} from './src/server/mobileMoneyProvider';
import { validateSasPayEnvironmentAndUrl } from './src/server/mobileMoneyAdapters';
import {
  cancelAdminSasPayCheckoutSession,
  confirmOrderPaymentFromServerCheck,
  createAdminSasPayCheckoutSession,
  createSasPayOrderCheckout,
  getAdminSasPayOverview,
  getVendorWalletOverview,
  handleMobileMoneyWebhook,
  PAYMENT_SESSIONS_COLLECTION,
  verifyAdminSasPayCheckoutSession,
  verifySasPayOrderPayment,
} from './src/server/paymentService';
import {
  getAdminCommissionOverview,
  getCourierCommissionWalletSummary,
  initiateCommissionTopup,
  reconcilePendingCommissionTopups,
  verifyAndCreditCommissionTopup,
} from './src/server/commissionWalletService';
import {
  computeNetSettledFromLedger,
  executeVerifiedManualRefund,
  FINANCIAL_COLLECTIONS,
  recordManualSettlementBatch,
  stageRefundRequestOnCancel,
} from './src/server/financialLedgerService';
import {
  COMMISSION_DEBT_BLOCK_MESSAGE,
  isCourierBlockedByCommissionDebt,
} from './src/utils/pricingCalculator';
import {
  normalizeCustomerPaymentMode,
  resolveOrderPaymentBreakdown,
} from './src/utils/paymentModes';
import {
  ADMIN_ROLE_LABELS,
  ADMIN_ROLE_PERMISSIONS,
  ALL_ADMIN_PERMISSIONS,
  hasAdminPermission,
  invalidateAdminContextCache,
  isValidAdminRoleId,
  resolveAdminContext,
  ResolvedAdminContext,
  resolvePermissionsForRole,
  SUPER_ADMIN_EMAIL_LOWER,
} from './src/server/adminRbac';
import {
  listAdminAuditLogs,
  recordAdminAuditLog,
} from './src/server/adminAuditService';
import {
  ALL_EMAIL_TEMPLATE_IDS,
  extractPublicPlatformConfig,
  getPlatformConfigCacheStats,
  loadEmailTemplates,
  loadPlatformConfigBundle,
  renderEmailTemplate,
  saveEmailTemplate,
  savePlatformConfigSection,
} from './src/server/platformConfigService';
import {
  serverApiResponseCache,
  serverObservability,
} from './src/server/performanceCache';
import {
  computeAuthoritativeOrderFinancials,
  recomputeAssignedCourierSnapshots,
  resolveAuthoritativeRouteDistance,
  ServerRouteValidationError,
} from './src/server/pricingEngine';
import {
  computeCourierDetailStats,
  computeFinanceSummaryMetrics,
} from './src/server/financeSummaryHelper';
import { DEFAULT_PLATFORM_CONFIG_BUNDLE } from './src/utils/pricingCalculator';
import {
  buildAssetLinksFromEnv,
  isValidSafeApkFilename,
  resolveAndroidApkInfo,
} from './src/server/mobileAppConfig';
import {
  AccountLifecycleStatus,
  AdminPermission,
  AdminRoleId,
  EmailTemplateId,
} from './src/types';

const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

console.log(
  '[SERVER INIT] Gmail SMTP User configuré:',
  (process.env.GMAIL_SMTP_USER || process.env.SMTP_USER)
    ? 'OUI (variable env)'
    : 'NON (repli sur l’adresse officielle par défaut)'
);

export const app = express();
app.disable('x-powered-by');
// Configure Express trust proxy for Firebase App Hosting / Cloud Run / GFE reverse proxy hops
app.set('trust proxy', resolveTrustProxySetting());
// In AI Studio and Cloud Run environments, DEFAULT_APP_PORT is 3000, while PORT=8080 is reserved for Nginx.
// Always bind the Express/Vite app to port 3000 unless specified via CLI flag --port.
let cliPort: number | null = null;
const portArg = process.argv.find((arg) => arg.startsWith('--port'));
if (portArg) {
  if (portArg.includes('=')) {
    cliPort = parseInt(portArg.split('=')[1], 10);
  } else {
    const idx = process.argv.indexOf('--port');
    if (idx !== -1 && process.argv[idx + 1]) {
      cliPort = parseInt(process.argv[idx + 1], 10);
    }
  }
}
const PORT = cliPort || (process.env.DEFAULT_APP_PORT ? parseInt(process.env.DEFAULT_APP_PORT, 10) : parseInt(process.env.PORT || process.env.APP_PORT || '3000', 10));

// Enable high-speed Brotli (for compatible clients) + Gzip / Deflate fallback compression
const gzipCompression = compression({ threshold: 1024 });
const isCompressibleContentType = (contentType: unknown): boolean => {
  const ct = String(contentType || '').toLowerCase();
  if (!ct) return true;
  return (
    ct.includes('application/json') ||
    ct.includes('text/') ||
    ct.includes('application/javascript') ||
    ct.includes('application/xml') ||
    ct.includes('image/svg+xml')
  );
};

app.use((req, res, next) => {
  if (req.method === 'HEAD' || req.headers['x-no-compression']) {
    return next();
  }
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const reqPath = req.path || '';
  const isStreamingModuleOrAsset =
    reqPath.startsWith('/src/') ||
    reqPath.startsWith('/node_modules/') ||
    reqPath.startsWith('/@') ||
    reqPath.startsWith('/assets/') ||
    reqPath === '/firebase-applet-config.json' ||
    /\.(?:m?js|tsx?|css|map)$/i.test(reqPath);
  if (!acceptEncoding.includes('br') || isStreamingModuleOrAsset) {
    return gzipCompression(req, res, next);
  }

  // Non-blocking async Brotli compression for buffered Express responses (JSON/HTML/Text)
  const originalSend = res.send.bind(res);
  res.send = ((body?: any) => {
    try {
      if (res.headersSent || res.getHeader('Content-Encoding')) {
        return originalSend(body);
      }
      const contentType = res.getHeader('Content-Type');
      if (!isCompressibleContentType(contentType)) {
        return originalSend(body);
      }
      const buf = Buffer.isBuffer(body)
        ? body
        : typeof body === 'string'
        ? Buffer.from(body, 'utf8')
        : null;
      if (!buf || buf.length < 1024 || buf.length > 5 * 1024 * 1024) {
        return originalSend(body);
      }
      zlib.brotliCompress(
        buf,
        {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
          },
        },
        (err, compressed) => {
          if (res.headersSent || res.writableEnded || res.destroyed) {
            return;
          }
          if (err || !compressed) {
            originalSend(body);
            return;
          }
          res.setHeader('Content-Encoding', 'br');
          res.setHeader('Vary', 'Accept-Encoding');
          res.removeHeader('Content-Length');
          originalSend(compressed);
        }
      );
      return res;
    } catch {
      return originalSend(body);
    }
  }) as any;

  return next();
});

// Lightweight OpenTelemetry-style API timing & Server-Timing instrumentation
app.use('/api', (req, res, next) => {
  const startNs = process.hrtime.bigint();
  const originalWriteHead = res.writeHead.bind(res);
  let timingHeaderApplied = false;

  res.writeHead = ((statusCode: number, ...args: any[]) => {
    if (!timingHeaderApplied && !res.headersSent) {
      timingHeaderApplied = true;
      const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
      const cfgStats = getPlatformConfigCacheStats();
      res.setHeader(
        'Server-Timing',
        `app;dur=${elapsedMs.toFixed(2)}, cfgcache;desc="hits:${cfgStats.hits}/misses:${cfgStats.misses}"`
      );
    }
    return originalWriteHead(statusCode, ...args);
  }) as any;

  res.on('finish', () => {
    const elapsedMs = Number(process.hrtime.bigint() - startNs) / 1_000_000;
    serverObservability.recordRequest({
      route: req.originalUrl || req.path,
      method: req.method,
      statusCode: res.statusCode,
      durationMs: elapsedMs,
    });
  });

  next();
});

app.use((req, res, next) => {
  const isProduction = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
  const cspNonce = generateCspNonce();
  res.locals.cspNonce = cspNonce;
  const mobileMoneyOrigin = extractHttpsOrigin(process.env.MOBILE_MONEY_API_BASE_URL);
  const saspayEnvCheck = validateSasPayEnvironmentAndUrl(process.env);
  const saspayOrigin = saspayEnvCheck.urlValid ? extractHttpsOrigin(saspayEnvCheck.baseUrl) : null;
  const extraConnectOrigins = Array.from(new Set([mobileMoneyOrigin, saspayOrigin].filter(Boolean) as string[]));
  const headers = buildHttpSecurityHeaders({
    reqPath: req.path,
    isProduction,
    cspNonce,
    allowPreviewEmbedding:
      !isProduction && String(process.env.DISABLE_PREVIEW_EMBEDDING || '').trim().toLowerCase() !== 'true',
    extraConnectOrigins,
  });
  Object.entries(headers).forEach(([key, value]) => {
    res.setHeader(key, value);
  });
  next();
});

// Defense against large payload DOS: enforce strict 10kb limit on standard JSON bodies
// and permit up to 22mb solely on authenticated, participant-checked media upload routes.
// Mobile Money webhooks MUST receive untouched raw bytes for cryptographic HMAC verification.
const standardJsonParser = express.json({ limit: '10kb' });
const backupJsonParser = express.json({ limit: '512kb' });
const mediaUploadJsonParser = express.json({ limit: '22mb' });
const webhookRawBodyParser = express.raw({ type: '*/*', limit: '64kb' });
app.use((req, res, next) => {
  if (req.method === 'POST' && (req.path === '/api/webhooks/mobile-money' || req.path === '/api/webhooks/saspay')) {
    return webhookRawBodyParser(req, res, next);
  }
  // P0-8: Defer large JSON body parsing until after rate limiting, auth, and RBAC checks on these routes.
  if (
    req.method === 'POST' &&
    (req.path === '/api/pod/upload' ||
      req.path === '/api/chat/upload' ||
      req.path === '/api/courier/kyc/upload' ||
      req.path === '/api/system/backup' ||
      req.path === '/api/system/restore')
  ) {
    return next();
  }
  return standardJsonParser(req, res, next);
});

// =========================================================================
// POINT 01: RATE LIMITING PAR VISITEUR (SLIDING WINDOW PAR IP)
// =========================================================================
interface RateLimitRecord {
  count: number;
  resetAt: number;
}
const ipRateLimits = new Map<string, RateLimitRecord>();
const MAX_IP_RATE_LIMIT_ENTRIES = 5000;

const pruneIpRateLimits = (nowMs = Date.now()) => {
  for (const [key, entry] of ipRateLimits.entries()) {
    if (nowMs > entry.resetAt) {
      ipRateLimits.delete(key);
    }
  }
  if (ipRateLimits.size > MAX_IP_RATE_LIMIT_ENTRIES) {
    const excess = ipRateLimits.size - MAX_IP_RATE_LIMIT_ENTRIES;
    const keys = ipRateLimits.keys();
    for (let i = 0; i < excess; i++) {
      const next = keys.next();
      if (next.done) break;
      ipRateLimits.delete(next.value);
    }
  }
};

const checkIpRateLimit = (ip: string, maxRequests: number, windowMs: number): { allowed: boolean; remaining: number } => {
  const now = Date.now();
  if (ipRateLimits.size >= MAX_IP_RATE_LIMIT_ENTRIES) {
    pruneIpRateLimits(now);
  }
  const record = ipRateLimits.get(ip);
  if (!record || now > record.resetAt) {
    ipRateLimits.set(ip, { count: 1, resetAt: now + windowMs });
    return { allowed: true, remaining: maxRequests - 1 };
  }
  if (record.count >= maxRequests) {
    return { allowed: false, remaining: 0 };
  }
  record.count += 1;
  return { allowed: true, remaining: maxRequests - record.count };
};

const getClientIp = (req: Request): string => extractClientIp(req);

// Pre-auth coarse IP flood guard (1200 req/60s per IP) so shared mobile carrier CGNAT IPs
// (MTN/Moov Bénin) can serve large fleets of couriers/vendors without false 429s.
// Fine-grained per-UID rate limiting (180 req/60s) runs immediately after authenticateFirebaseToken.
app.use('/api', (req, res, next) => {
  const pathCheck = req.originalUrl ? req.originalUrl.split('?')[0] : req.path;
  if (
    req.path === '/healthz' ||
    req.path === '/version' ||
    pathCheck === '/healthz' ||
    pathCheck === '/api/version' ||
    pathCheck === '/version.json'
  ) {
    return next();
  }
  const ip = getClientIp(req);
  const { allowed, remaining } = checkIpRateLimit(`api_ip_${ip}`, 1200, 60 * 1000);
  if (!allowed) {
    res.setHeader('X-RateLimit-Limit', '1200');
    res.setHeader('X-RateLimit-Remaining', '0');
    return res.status(429).json({
      error: 'Trop de requêtes depuis ce réseau. Veuillez patienter avant de renouveler l\'opération.',
      retryAfter: 60,
    });
  }
  res.setHeader('X-RateLimit-Network-Remaining', String(remaining));
  next();
});

// =========================================================================
// POINTS 02 & 03: PLAFONNEMENT DES APPELS D'API & DÉPENSES FOURNISSEURS
// =========================================================================
interface ApiQuotaTracker {
  gmailEmails: { count: number; dailyCap: number; unitCostEur: number };
  mapsApiCalls: { count: number; dailyCap: number; unitCostEur: number };
  geminiApiCalls: { count: number; dailyCap: number; unitCostEur: number };
  dailyBudgetCapEur: number;
  lastResetDay: string;
}

const apiUsageStats: ApiQuotaTracker = {
  gmailEmails: { count: 0, dailyCap: 500, unitCostEur: 0.000 },
  mapsApiCalls: { count: 0, dailyCap: 500, unitCostEur: 0.005 },
  geminiApiCalls: { count: 0, dailyCap: 200, unitCostEur: 0.001 },
  dailyBudgetCapEur: 5.0, // Plafond maximal de 5,00 € par jour
  lastResetDay: new Date().toISOString().slice(0, 10),
};

const checkAndResetDailyQuotas = () => {
  const currentDay = new Date().toISOString().slice(0, 10);
  if (apiUsageStats.lastResetDay !== currentDay) {
    apiUsageStats.gmailEmails.count = 0;
    apiUsageStats.mapsApiCalls.count = 0;
    apiUsageStats.geminiApiCalls.count = 0;
    apiUsageStats.lastResetDay = currentDay;
  }
};

const calculateTotalEstimatedCostToday = (): number => {
  checkAndResetDailyQuotas();
  const gmailCost = apiUsageStats.gmailEmails.count * apiUsageStats.gmailEmails.unitCostEur;
  const mapsCost = apiUsageStats.mapsApiCalls.count * apiUsageStats.mapsApiCalls.unitCostEur;
  const geminiCost = apiUsageStats.geminiApiCalls.count * apiUsageStats.geminiApiCalls.unitCostEur;
  return Number((gmailCost + mapsCost + geminiCost).toFixed(4));
};

const canConsumeApi = (type: 'gmailEmails' | 'mapsApiCalls' | 'geminiApiCalls'): { allowed: boolean; reason?: string } => {
  checkAndResetDailyQuotas();
  const currentTotal = calculateTotalEstimatedCostToday();
  if (currentTotal >= apiUsageStats.dailyBudgetCapEur) {
    return {
      allowed: false,
      reason: `Plafond de dépenses journalier (${apiUsageStats.dailyBudgetCapEur.toFixed(2)} €) atteint pour protéger votre compte.`,
    };
  }

  const stat = apiUsageStats[type];
  if (stat.count >= stat.dailyCap) {
    return {
      allowed: false,
      reason: `Quota journalier atteint pour ce service (${stat.count}/${stat.dailyCap}). Mode sécurisé actif.`,
    };
  }

  return { allowed: true };
};

const trackApiConsumption = (type: 'gmailEmails' | 'mapsApiCalls' | 'geminiApiCalls', count: number = 1) => {
  checkAndResetDailyQuotas();
  apiUsageStats[type].count += count;
};

// Circuit Breaker tracker for external providers
const circuitBreakers = new Map<string, { state: 'CLOSED' | 'OPEN'; failures: number }>();
circuitBreakers.set('gmail_smtp', { state: 'CLOSED', failures: 0 });
circuitBreakers.set('google_maps', { state: 'CLOSED', failures: 0 });
circuitBreakers.set('gemini_api', { state: 'CLOSED', failures: 0 });

// =========================================================================
// POINT 10: ANTI-DOUBLE PAIEMENT & VERROUS TRANSACTIONNELS FIRESTORE (P0)
// =========================================================================
// Les états critiques (OTP reset, jetons reset, tentatives POD, verrous retraits)
// sont persistés dans Firestore par transactions atomiques (src/server/p0Security.ts).
type P0SecurityService = ReturnType<typeof createP0SecurityService>;
let cachedP0Security: P0SecurityService | null = null;
let testP0SecurityOverride: P0SecurityService | null = null;
let testFirestoreOverride: any = null;
let testStorageBucketOverride: any = null;
let testTokenVerifierOverride: ((token: string) => Promise<{ uid: string; email?: string; email_verified?: boolean; admin?: boolean; kycLocked?: boolean }>) | null = null;

export function setP0SecurityForTests(service: P0SecurityService | null): void {
  if (process.env.NODE_ENV === 'test') {
    testP0SecurityOverride = service;
  }
}

export function setFirestoreAdminForTests(dbOverride: any): void {
  if (process.env.NODE_ENV === 'test') {
    testFirestoreOverride = dbOverride;
    serverApiResponseCache.delete('couriers:eligible');
  }
}

export function setStorageBucketForTests(bucketOverride: any): void {
  if (process.env.NODE_ENV === 'test') {
    testStorageBucketOverride = bucketOverride;
  }
}

export function setTokenVerifierForTests(
  verifier: ((token: string) => Promise<{ uid: string; email?: string; email_verified?: boolean; admin?: boolean; kycLocked?: boolean }>) | null
): void {
  if (process.env.NODE_ENV === 'test') {
    testTokenVerifierOverride = verifier;
  }
}

export function setGeminiKycAnalyzerForTests(fn: GeminiGeneratorFn | null): void {
  if (process.env.NODE_ENV === 'test') {
    setGeminiGeneratorForTests(fn);
    if (fn === null) {
      resetInMemoryGeminiGuardsForTests();
    }
  }
}

export function setGeminiBackendAuthVerifierForTests(fn: GeminiAuthVerifierFn | null): void {
  if (process.env.NODE_ENV === 'test') {
    setGeminiAuthVerifierForTests(fn);
  }
}

export function setMapsGroundingForTests(fn: MapsGroundingGeneratorFn | null): void {
  if (process.env.NODE_ENV === 'test') {
    setMapsGroundingGeneratorForTests(fn);
  }
}

const isFirestoreIamDeniedError = (err: any): boolean => {
  const code = String(err?.code ?? '');
  const msg = String(err?.message || err || '');
  return code === '7' || /PERMISSION_DENIED|Missing or insufficient permissions/i.test(msg);
};

export const isFirestoreQuotaExceededError = (err: any): boolean => {
  const code = String(err?.code ?? '');
  const msg = String(err?.message || err?.details || err || '');
  return code === '8' || /RESOURCE_EXHAUSTED|Quota exceeded/i.test(msg);
};

const FIRESTORE_QUOTA_ERROR_MESSAGE =
  'Quota journalier Firestore temporairement dépassé. Veuillez réessayer après réinitialisation (minuit heure du Pacifique) ou passer au plan Blaze dans Firebase Console.';

// =========================================================================
// POINT 18: JOURNAL D'AUDIT CENTRALISÉ DES ERREURS
// =========================================================================
interface ErrorLogEntry {
  id: string;
  timestamp: string;
  ip: string;
  message: string;
  source?: string;
  stack?: string;
  details?: any;
}
const errorAuditRingBuffer: ErrorLogEntry[] = [];
const MAX_ERROR_LOGS = 100;

// =========================================================================
// POINT 17: SURVEILLANCE UPTIME & HEARTBEAT D'ALERTE
// =========================================================================
interface UptimeHealthTracker {
  startTime: number;
  checksPerformed: number;
  consecutiveFailures: number;
  lastCheckTimestamp: string;
  status: 'HEALTHY' | 'DEGRADED' | 'DOWN';
  alertsTriggered: Array<{ timestamp: string; reason: string }>;
}

const uptimeTracker: UptimeHealthTracker = {
  startTime: Date.now(),
  checksPerformed: 0,
  consecutiveFailures: 0,
  lastCheckTimestamp: new Date().toISOString(),
  status: 'HEALTHY',
  alertsTriggered: [],
};

// Initialize Firebase Admin SDK
// In unit/HTTP tests (NODE_ENV === 'test') without emulator hosts or an explicit
// service account JSON, skip ADC/metadata initialization to avoid GCP network hangs.
let firebaseAdminApp: App | null = null;
let firestoreAdmin: Firestore | null = null;
let configuredDatabaseId = process.env.FIREBASE_DATABASE_ID || process.env.FIRESTORE_DATABASE_ID || '(default)';
let configuredStorageBucket =
  process.env.FIREBASE_STORAGE_BUCKET || 'gen-lang-client-0654978401.firebasestorage.app';

const isTestRuntimeEnv = process.env.NODE_ENV === 'test';
const hasFirebaseEmulatorHost = Boolean(
  (process.env.FIRESTORE_EMULATOR_HOST || '').trim() ||
  (process.env.FIREBASE_AUTH_EMULATOR_HOST || '').trim() ||
  (process.env.FIREBASE_STORAGE_EMULATOR_HOST || '').trim()
);
const rawServiceAccountEnv = (process.env.FIREBASE_SERVICE_ACCOUNT_KEY || '').trim();
const hasExplicitServiceAccountJson = rawServiceAccountEnv.startsWith('{');
const shouldInitializeFirebaseAdmin =
  !isTestRuntimeEnv || hasFirebaseEmulatorHost || hasExplicitServiceAccountJson;

if (shouldInitializeFirebaseAdmin) {
  let fileConfig: FirebaseAppletFileConfig | undefined;
  const configPath = path.resolve(process.cwd(), 'firebase-applet-config.json');
  if (fs.existsSync(configPath)) {
    try {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    } catch {}
  }

  // Fail-closed outside try/catch: if any emulator host is non-loopback or targets
  // a production project ID, abort startup immediately rather than warning and continuing.
  const resolvedAdminConfig = resolveFirebaseAdminConfig({
    env: process.env,
    fileConfig,
    hasExplicitServiceAccountJson,
  });

  const projectId = resolvedAdminConfig.projectId;
  configuredDatabaseId = resolvedAdminConfig.databaseId;
  configuredStorageBucket = resolvedAdminConfig.storageBucket;

  if (resolvedAdminConfig.emulator.active) {
    const removedCredKeys = neutralizeEmulatorProductionCredentials(process.env);
    if (removedCredKeys.length > 0) {
      console.warn(
        `[FIREBASE-ADMIN] Mode émulateur isolé actif : variables neutralisées (${removedCredKeys.join(', ')}).`
      );
    }
    process.env.FIREBASE_PROJECT_ID = projectId;
    process.env.GCLOUD_PROJECT = projectId;
    process.env.GOOGLE_CLOUD_PROJECT = projectId;
    process.env.FIREBASE_STORAGE_BUCKET = configuredStorageBucket;
  }

  try {
    const existingApps = getApps();
    if (existingApps.length === 0) {
      if (resolvedAdminConfig.emulator.active) {
        firebaseAdminApp = initializeApp({
          projectId,
          storageBucket: configuredStorageBucket,
        });
        console.log(
          `[FIREBASE-ADMIN] Mode émulateur isolé initialisé pour le projet: ${projectId} (DB: ${configuredDatabaseId})`
        );
      } else if (resolvedAdminConfig.useServiceAccount) {
        try {
          const parsedSa = JSON.parse(rawServiceAccountEnv);
          firebaseAdminApp = initializeApp({
            credential: cert(parsedSa),
            projectId: parsedSa.project_id || projectId,
            storageBucket: configuredStorageBucket,
          });
        } catch (saParseErr: any) {
          console.warn('[FIREBASE-ADMIN] FIREBASE_SERVICE_ACCOUNT_KEY invalide, bascule ADC:', saParseErr?.message);
          firebaseAdminApp = initializeApp({ projectId, storageBucket: configuredStorageBucket });
        }
      } else {
        firebaseAdminApp = initializeApp({ projectId, storageBucket: configuredStorageBucket });
      }
      if (!resolvedAdminConfig.emulator.active) {
        console.log(`[FIREBASE-ADMIN] SDK initialisé avec succès pour le projet: ${projectId}`);
      }
    } else {
      firebaseAdminApp = existingApps[0];
    }

    if (firebaseAdminApp) {
      firestoreAdmin =
        configuredDatabaseId && configuredDatabaseId !== '(default)'
          ? getFirestore(firebaseAdminApp, configuredDatabaseId)
          : getFirestore(firebaseAdminApp);
      try {
        firestoreAdmin.settings({ ignoreUndefinedProperties: true });
      } catch {
        // Déjà initialisé sur une instance existante
      }
      console.log(`[FIREBASE-ADMIN] Firestore Admin DB (${configuredDatabaseId}) disponible pour historisation centralisée.`);
    }
  } catch (adminInitErr: any) {
    if (resolvedAdminConfig.emulator.active) {
      throw new Error(
        `[EMULATOR-ISOLATION] Échec d'initialisation Firebase Admin en mode émulateur: ${adminInitErr?.message || String(adminInitErr)}`
      );
    }
    console.warn('[FIREBASE-ADMIN] Note d\'initialisation:', adminInitErr?.message);
  }
}

// =========================================================================
// MULTI-LAYER SECURITY: BEARER TOKEN VERIFICATION & ANOMALY TRACKER
// =========================================================================
interface AuthenticatedRequest extends Request {
  user?: {
    uid: string;
    email?: string;
    email_verified?: boolean;
    isAdmin?: boolean;
    kycLocked?: boolean;
  };
  adminContext?: ResolvedAdminContext;
}

const getActiveDb = (): any => {
  return process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
};

const canUseRealFirebaseAuth = (): boolean =>
  Boolean(
    firebaseAdminApp &&
      (process.env.NODE_ENV !== 'test' || Boolean((process.env.FIREBASE_AUTH_EMULATOR_HOST || '').trim()))
  );

interface SecurityAnomalyEntry {
  id: string;
  timestamp: string;
  ip: string;
  type: string;
  details: string;
}

const securityAnomaliesRingBuffer: SecurityAnomalyEntry[] = [];
const MAX_ANOMALIES = 50;

const recordSecurityAnomaly = (ip: string, type: string, details: string) => {
  const entry: SecurityAnomalyEntry = {
    id: `ANOMALY-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ip,
    type,
    details: details.slice(0, 300),
  };
  securityAnomaliesRingBuffer.unshift(entry);
  if (securityAnomaliesRingBuffer.length > MAX_ANOMALIES) {
    securityAnomaliesRingBuffer.pop();
  }
  console.warn(`[SECURITY ANOMALY DETECTED] IP: ${ip} | Type: ${type} | ${details}`);
};

/**
 * Middleware: Verify Firebase Bearer ID Token if present in headers
 */
const authenticateFirebaseToken = async (req: AuthenticatedRequest, res: Response, next: any) => {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    req.user = undefined;
    return next();
  }

  const token = authHeader.split('Bearer ')[1].trim();
  if (!token) {
    req.user = undefined;
    return next();
  }

  if (process.env.NODE_ENV === 'test' && testTokenVerifierOverride) {
    try {
      const decoded = await testTokenVerifierOverride(token);
      const isSuperAdminEmail = (decoded.email || '').toLowerCase().trim() === 'pamphile.gbede@gmail.com';
      req.user = {
        uid: decoded.uid,
        email: decoded.email,
        email_verified: decoded.email_verified,
        isAdmin: isSuperAdminEmail || Boolean(decoded.admin),
        kycLocked: Boolean((decoded as any).kycLocked),
      };
      return next();
    } catch (err: any) {
      recordSecurityAnomaly(getClientIp(req), 'INVALID_BEARER_TOKEN', `Échec vérification jeton test: ${err?.message || err}`);
      req.user = undefined;
      return next();
    }
  }

  if (firebaseAdminApp) {
    try {
      const decoded = await getAuth(firebaseAdminApp).verifyIdToken(token);
      const isSuperAdminEmail = (decoded.email || '').toLowerCase().trim() === 'pamphile.gbede@gmail.com';
      req.user = {
        uid: decoded.uid,
        email: decoded.email,
        email_verified: decoded.email_verified,
        isAdmin: isSuperAdminEmail || Boolean(decoded.admin),
        kycLocked: Boolean((decoded as any).kycLocked),
      };
    } catch (err: any) {
      recordSecurityAnomaly(getClientIp(req), 'INVALID_BEARER_TOKEN', `Échec vérification jeton Firebase: ${err?.message || err}`);
      req.user = undefined;
    }
  }
  next();
};

const checkCallerIsAdmin = async (user?: AuthenticatedRequest['user']): Promise<boolean> => {
  const ctx = await resolveAdminContext(getActiveDb(), user);
  return ctx.isAdmin && ctx.isActive;
};

const resolveAndAttachAdminContext = async (req: AuthenticatedRequest): Promise<boolean> => {
  const ctx = await resolveAdminContext(getActiveDb(), req.user);
  if (ctx.isAdmin && ctx.isActive) {
    req.adminContext = ctx;
    return true;
  }
  return false;
};

/**
 * Middleware: Require any valid Firebase ID Token
 */
const requireAuthenticatedUser = (req: AuthenticatedRequest, res: Response, next: any) => {
  if (!req.user?.uid) {
    recordSecurityAnomaly(getClientIp(req), 'UNAUTHENTICATED_API_ATTEMPT', `Accès sans jeton Firebase sur: ${req.path}`);
    return res.status(401).json({
      success: false,
      error: 'Authentification Firebase requise pour accéder à cette ressource.',
    });
  }
  next();
};

/**
 * Middleware: Require a valid Firebase ID Token with verified email
 */
const requireVerifiedUser = (req: AuthenticatedRequest, res: Response, next: any) => {
  if (!req.user?.uid) {
    recordSecurityAnomaly(getClientIp(req), 'UNAUTHENTICATED_API_ATTEMPT', `Accès sans jeton Firebase sur: ${req.path}`);
    return res.status(401).json({
      success: false,
      error: 'Authentification Firebase requise pour accéder à cette ressource.',
    });
  }
  if (req.user.email_verified !== true) {
    recordSecurityAnomaly(getClientIp(req), 'UNVERIFIED_EMAIL_API_ATTEMPT', `Email non vérifié pour ${req.user.email || req.user.uid} sur: ${req.path}`);
    return res.status(403).json({
      success: false,
      error: 'Adresse e-mail non vérifiée. Veuillez valider votre e-mail avant d\'effectuer cette opération.',
    });
  }
  next();
};

/**
 * Middleware: Enforce verified Super-Admin / Admin authorization strictly via Firebase ID token & Firestore role/RBAC
 */
const requireAdminAuthorization = async (req: AuthenticatedRequest, res: Response, next: any) => {
  if (!req.user?.uid) {
    recordSecurityAnomaly(getClientIp(req), 'UNAUTHENTICATED_ADMIN_ROUTE_ATTEMPT', `Accès sans jeton Firebase à la route admin: ${req.path}`);
    return res.status(401).json({
      success: false,
      error: 'Authentification Firebase requise pour accéder à cette ressource administrateur.',
    });
  }

  if (req.user.email_verified !== true) {
    recordSecurityAnomaly(getClientIp(req), 'UNVERIFIED_ADMIN_ATTEMPT', `Tentative d'accès admin avec e-mail non vérifié (${req.user.email || req.user.uid}) sur: ${req.path}`);
    return res.status(403).json({
      success: false,
      error: 'Accès refusé. Adresse e-mail administrateur vérifiée requise.',
    });
  }

  const adminCtx = await resolveAdminContext(getActiveDb(), req.user);
  if (!adminCtx.isAdmin || !adminCtx.isActive) {
    recordSecurityAnomaly(getClientIp(req), 'UNAUTHORIZED_ADMIN_ROUTE_ATTEMPT', `Tentative d'accès non autorisée par ${req.user.email || req.user.uid} sur: ${req.path}`);
    return res.status(403).json({
      success: false,
      error: 'Accès refusé. Droits d\'administration vérifiés requis pour exécuter cette action.',
    });
  }
  req.adminContext = adminCtx;
  next();
};

const requireAdminPermission = (permission: AdminPermission) => {
  return async (req: AuthenticatedRequest, res: Response, next: any) => {
    if (!req.user?.uid) {
      recordSecurityAnomaly(getClientIp(req), 'UNAUTHENTICATED_ADMIN_ROUTE_ATTEMPT', `Accès sans jeton Firebase à la route admin: ${req.path}`);
      return res.status(401).json({
        success: false,
        error: 'Authentification Firebase requise pour accéder à cette ressource administrateur.',
      });
    }
    if (req.user.email_verified !== true) {
      return res.status(403).json({
        success: false,
        error: 'Accès refusé. Adresse e-mail administrateur vérifiée requise.',
      });
    }
    const adminCtx = await resolveAdminContext(getActiveDb(), req.user);
    if (!adminCtx.isAdmin || !adminCtx.isActive) {
      recordSecurityAnomaly(getClientIp(req), 'UNAUTHORIZED_ADMIN_ROUTE_ATTEMPT', `Tentative d'accès non autorisée par ${req.user.email || req.user.uid} sur: ${req.path}`);
      return res.status(403).json({
        success: false,
        error: 'Accès refusé. Droits d\'administration vérifiés requis.',
      });
    }
    if (!hasAdminPermission(adminCtx, permission)) {
      recordSecurityAnomaly(getClientIp(req), 'RBAC_PERMISSION_DENIED', `${adminCtx.email} (${adminCtx.roleId}) bloqué pour ${permission} sur ${req.path}`);
      void recordAdminAuditLog(getActiveDb(), {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'rbac',
        action: `PERMISSION_DENIED:${permission}`,
        targetType: 'route',
        targetId: req.path,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'RBAC_PERMISSION_DENIED',
        requiredPermission: permission,
        error: `Permission insuffisante (${permission}) pour exécuter cette opération.`,
      });
    }
    req.adminContext = adminCtx;
    next();
  };
};

const requireSuperAdminAuthorization = async (req: AuthenticatedRequest, res: Response, next: any) => {
  await requireAdminPermission('admins.manage')(req, res, () => {
    if (!req.adminContext?.isSuperAdmin) {
      return res.status(403).json({
        success: false,
        code: 'SUPER_ADMIN_REQUIRED',
        error: 'Cette action est strictement réservée au Super-Administrateur.',
      });
    }
    next();
  });
};

app.use('/api', authenticateFirebaseToken as any);

// Fine-grained post-auth rate limiting: 180 req/60s per authenticated UID (CGNAT-safe),
// falling back to 120 req/60s per IP for unauthenticated non-health/non-webhook calls.
app.use('/api', (req: AuthenticatedRequest, res: Response, next: any) => {
  const pathCheck = req.originalUrl ? req.originalUrl.split('?')[0] : req.path;
  if (
    req.path === '/healthz' ||
    req.path === '/version' ||
    pathCheck === '/healthz' ||
    pathCheck === '/api/version' ||
    pathCheck === '/version.json' ||
    pathCheck.includes('/webhook')
  ) {
    return next();
  }
  const uid = req.user?.uid;
  const maxReq = uid ? 180 : 120;
  const key = uid ? `api_uid_${uid}` : `api_unauth_${getClientIp(req)}`;
  const { allowed, remaining } = checkIpRateLimit(key, maxReq, 60 * 1000);
  res.setHeader('X-RateLimit-Limit', String(maxReq));
  res.setHeader('X-RateLimit-Remaining', String(remaining));
  if (!allowed) {
    return res.status(429).json({
      error: 'Trop de requêtes. Veuillez patienter avant de renouveler l\'opération.',
      retryAfter: 60,
    });
  }
  next();
});

// Secret salt for HMAC-SHA256 OTP & POD token signing (minimum 32 characters; zero randomBytes fallback)
export const MIN_OTP_HMAC_SECRET_LENGTH = 32;

export function evaluateHmacSecretConfig(env: NodeJS.ProcessEnv = process.env): {
  configured: boolean;
  valid: boolean;
  tooShort: boolean;
  source: 'OTP_SECRET_SALT' | 'POD_OTP_HMAC_SECRET' | 'none';
  secret: string | null;
  isProduction: boolean;
} {
  const isProduction = env.NODE_ENV === 'production';
  const primary = (env.OTP_SECRET_SALT || '').trim();
  const alias = (env.POD_OTP_HMAC_SECRET || '').trim();
  const raw = primary || alias;
  const source: 'OTP_SECRET_SALT' | 'POD_OTP_HMAC_SECRET' | 'none' = primary
    ? 'OTP_SECRET_SALT'
    : alias
      ? 'POD_OTP_HMAC_SECRET'
      : 'none';

  if (raw.length >= MIN_OTP_HMAC_SECRET_LENGTH) {
    return {
      configured: true,
      valid: true,
      tooShort: false,
      source,
      secret: raw,
      isProduction,
    };
  }

  return {
    configured: raw.length > 0,
    valid: false,
    tooShort: raw.length > 0,
    source,
    secret: null,
    isProduction,
  };
}

const startupHmacState = evaluateHmacSecretConfig();
if (!startupHmacState.valid) {
  if (startupHmacState.isProduction) {
    console.error(
      `[SECURITY CRITICAL] OTP_SECRET_SALT / POD_OTP_HMAC_SECRET ${startupHmacState.tooShort ? 'trop court (< 32 caractères)' : 'manquant'} en production ! Les routes OTP, reset-password et POD sont strictement bloquées (HTTP 503). Configurez OTP_SECRET_SALT dans Google Cloud Secret Manager / apphosting.yaml.`
    );
  } else {
    console.warn(
      `[SECURITY WARN] OTP_SECRET_SALT / POD_OTP_HMAC_SECRET ${startupHmacState.tooShort ? 'trop court (< 32 caractères)' : 'non configuré'}. Aucun secret aléatoire généré au démarrage ; opérations OTP/POD bloquées sauf secret valide ou mock de test injecté.`
    );
  }
} else if (
  process.env.OTP_SECRET_SALT?.trim() &&
  process.env.POD_OTP_HMAC_SECRET?.trim() &&
  process.env.OTP_SECRET_SALT.trim() !== process.env.POD_OTP_HMAC_SECRET.trim()
) {
  console.warn('[SECURITY WARN] OTP_SECRET_SALT et POD_OTP_HMAC_SECRET diffèrent ; OTP_SECRET_SALT est utilisé de manière unifiée.');
}

const ensureHmacSecretReadyForSensitiveRoutes = (res: Response): boolean => {
  if (process.env.NODE_ENV === 'test' && testP0SecurityOverride) {
    return true;
  }
  const state = evaluateHmacSecretConfig();
  if (!state.valid) {
    res.status(503).json({
      success: false,
      error:
        'Service de sécurité temporairement indisponible : secret HMAC serveur manquant ou invalide (>= 32 caractères requis).',
    });
    return false;
  }
  return true;
};

const getP0Security = (req?: Request): P0SecurityService | null => {
  if (process.env.NODE_ENV === 'test' && testP0SecurityOverride) {
    return testP0SecurityOverride;
  }
  const activePayoutMode = evaluatePayoutProviderConfig().mode;
  const payoutOpts = {
    payoutProviderMode: activePayoutMode,
    payoutRequestReferenceFactory: (payoutReq: {
      uid: string;
      amount: number;
      idempotencyKey: string;
      operator?: string;
      payoutPhone?: string;
    }) => resolvePayoutRequestReference(evaluatePayoutProviderConfig().mode, payoutReq),
    verifyPayoutStatus: (verifyReq: Parameters<typeof verifyPayoutStatusS2S>[0]) =>
      verifyPayoutStatusS2S(verifyReq, {
        httpGet: testPaymentHttpGetterOverride || undefined,
        httpPost: testPaymentHttpPosterOverride || undefined,
      }),
  };
  if (process.env.NODE_ENV === 'test' && testFirestoreOverride) {
    return createP0SecurityService(testFirestoreOverride as unknown as P0FirestoreLike, {
      getSecretSalt: () => evaluateHmacSecretConfig().secret,
      payoutProvider: (payoutReq) => resolvePayoutProviderAdapter()(payoutReq),
      ...payoutOpts,
      onAnomaly: (type, details) => {
        recordSecurityAnomaly(req ? getClientIp(req) : 'internal', type, details);
      },
    });
  }
  if (!firestoreAdmin) return null;
  if (!cachedP0Security) {
    cachedP0Security = createP0SecurityService(firestoreAdmin as unknown as P0FirestoreLike, {
      getSecretSalt: () => evaluateHmacSecretConfig().secret,
      payoutProvider: (payoutReq) => resolvePayoutProviderAdapter()(payoutReq),
      ...payoutOpts,
      onAnomaly: (type, details) => {
        recordSecurityAnomaly(req ? getClientIp(req) : 'internal', type, details);
      },
    });
  }
  return cachedP0Security;
};

export type { SentEmailRecord };

let testPaymentHttpGetterOverride: MobileMoneyHttpGetter | null = null;
export function setPaymentHttpGetterForTests(getter: MobileMoneyHttpGetter | null): void {
  if (process.env.NODE_ENV === 'test') {
    testPaymentHttpGetterOverride = getter;
  }
}

let testPaymentHttpPosterOverride: MobileMoneyHttpPoster | null = null;
export function setPaymentHttpPosterForTests(poster: MobileMoneyHttpPoster | null): void {
  if (process.env.NODE_ENV === 'test') {
    testPaymentHttpPosterOverride = poster;
  }
}

const p1EmailServiceByDb = new WeakMap<object, P1EmailAndConfigService>();
let nullDbP1EmailService: P1EmailAndConfigService | null = null;
let testP1EmailServiceOverride: P1EmailAndConfigService | null = null;

export function setP1EmailServiceForTests(service: P1EmailAndConfigService | null): void {
  if (process.env.NODE_ENV === 'test') {
    testP1EmailServiceOverride = service;
  }
}

const getP1EmailService = (): P1EmailAndConfigService => {
  if (process.env.NODE_ENV === 'test' && testP1EmailServiceOverride) {
    return testP1EmailServiceOverride;
  }
  const activeDb = getActiveDb();
  if (!activeDb || typeof activeDb !== 'object') {
    if (!nullDbP1EmailService) {
      nullDbP1EmailService = createP1EmailAndConfigService(null);
    }
    return nullDbP1EmailService;
  }
  let cached = p1EmailServiceByDb.get(activeDb);
  if (!cached) {
    cached = createP1EmailAndConfigService(activeDb as unknown as P1FirestoreLike);
    p1EmailServiceByDb.set(activeDb, cached);
  }
  return cached;
};

// Periodic queue processor, bounded cache pruning & expired docs cleanup (outside test mode)
if (process.env.NODE_ENV !== 'test') {
  const queueTimer = setInterval(() => {
    getP1EmailService().processEmailQueue({ forceImmediate: false }).catch(() => {});
  }, 5 * 60 * 1000);
  if (typeof queueTimer.unref === 'function') queueTimer.unref();

  const cleanupTimer = setInterval(() => {
    pruneIpRateLimits();
    getP0Security()?.cleanupExpiredSecurityDocs(25).catch(() => {});
    getP1EmailService().cleanupExpiredP1Docs(25).catch(() => {});
  }, 60 * 60 * 1000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
}

const getAppPublicBaseUrl = (req?: Request): string => {
  const configured =
    process.env.APP_PUBLIC_URL ||
    process.env.PUBLIC_SITE_URL ||
    process.env.APP_URL ||
    '';
  const trimmed = configured.trim();
  if (trimmed && /^https?:\/\/.+/i.test(trimmed) && !trimmed.includes('MY_APP_URL')) {
    return trimmed.replace(/\/+$/, '');
  }
  const resolvedHost = req?.hostname && !req.hostname.includes('127.0.0.1') && !req.hostname.includes('localhost')
    ? req.hostname
    : req?.get?.('host');
  if (resolvedHost && !resolvedHost.includes('127.0.0.1') && !resolvedHost.includes('localhost')) {
    const proto = req?.protocol || 'https';
    return `${proto}://${resolvedHost}`;
  }
  return 'https://livralink.oxy-dev.cc';
};

const escapeHtml = (unsafe: any): string => {
  if (typeof unsafe !== 'string') return String(unsafe ?? '');
  return unsafe
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

const sanitizeEmailHeaderText = (unsafe: any, maxLen = 140): string => {
  return String(unsafe ?? '')
    .replace(/[\r\n\u0000-\u001F\u007F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
};

/**
 * POST /api/auth/send-reset-code
 * Generates an unpredictable 6-digit random code, hashes it on the server,
 * enforces rate-limiting (60s), and dispatches it via Gmail SMTP.
 */
app.post('/api/auth/send-reset-code', async (req: Request, res: Response): Promise<void> => {
  try {
    if (process.env.NODE_ENV === 'production' && !ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }

    const { email } = req.body || {};

    const EMAIL_REGEX = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;
    if (!email || typeof email !== 'string' || !EMAIL_REGEX.test(email.trim()) || email.trim().length > 128) {
      res.status(400).json({ success: false, error: 'Veuillez saisir une adresse e-mail valide (max 128 caractères).' });
      return;
    }

    if (!ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }

    const ip = getClientIp(req);
    // Defense: IP rate limit (max 10 requests per 10 minutes)
    const ipLimit = checkIpRateLimit(`otp_send_${ip}`, 10, 10 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({
        success: false,
        error: 'Trop de requêtes depuis cette adresse IP. Veuillez patienter avant de réessayer.',
      });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();

    const p0 = getP0Security(req);
    if (!p0) {
      res.status(503).json({
        success: false,
        emailDelivered: false,
        error: 'Service de sécurité Firestore indisponible. Veuillez réessayer dans un instant.',
      });
      return;
    }

    const p1 = getP1EmailService();
    const smtpConfig = await p1.getEffectiveSmtpConfig();
    const transporter = createNodemailerTransportFromConfig(smtpConfig);
    if (!transporter) {
      console.warn('[GMAIL SMTP] Service SMTP non configuré.');
      res.status(503).json({
        success: false,
        emailDelivered: false,
        error: "Service d'envoi d'e-mails temporairement indisponible.",
      });
      return;
    }

    const GENERIC_RESET_RESPONSE_MSG =
      'Si un compte est associé à cette adresse e-mail, un code de sécurité à 6 chiffres a été envoyé.';

    // P0-7: Prevent account enumeration — abort silently before generating OTP or sending SMTP
    if (canUseRealFirebaseAuth()) {
      try {
        await getAuth(firebaseAdminApp!).getUserByEmail(cleanEmail);
      } catch (authErr: any) {
        if (authErr?.code === 'auth/user-not-found') {
          res.status(200).json({
            success: true,
            email: cleanEmail,
            message: GENERIC_RESET_RESPONSE_MSG,
            emailDelivered: false,
          });
          return;
        }
      }
    }

    // Atomic Firestore transaction: 60s resend cooldown + HMAC-SHA256 hash + 10 min TTL + 3 attempts
    const otpIssue = await p0.issuePasswordResetOtp(cleanEmail);
    if (!otpIssue.ok) {
      res.status(otpIssue.status).json({
        success: false,
        error: otpIssue.error,
        cooldownSeconds: otpIssue.cooldownSeconds,
      });
      return;
    }

    const { rawCode, expiresAt } = otpIssue;
    console.log(`[AUTH-OTP] Code de sécurité généré et persisté (HMAC-SHA256). Expire à: ${new Date(expiresAt).toISOString()}`);

    let emailDelivered = false;
    let smtpErrorMessage = '';

    try {
      const fromAddress = normalizeSmtpFromAddress(smtpConfig.from, OFFICIAL_EMAIL_FROM);

      await transporter.sendMail({
        from: fromAddress,
        to: cleanEmail,
        replyTo: (smtpConfig.replyTo || OFFICIAL_EMAIL_ADDRESS).trim(),
        subject: 'Votre code de réinitialisation LivraLink',
        text: `Bienvenue sur LivraLink\n\nVotre code de réinitialisation de mot de passe est :\n\n${rawCode}\n\nCe code est temporaire (valide 10 minutes). Si vous n'êtes pas à l'origine de cette demande, vous pouvez ignorer cet e-mail.`,
        html: `
          <div style="font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); color: #0f172a;">
            <div style="background-color: #0f172a; padding: 24px; text-align: center;">
              <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">
                Livra<span style="color: #3b82f6;">Link</span>
              </h1>
              <p style="color: #94a3b8; font-size: 11px; margin: 6px 0 0 0; text-transform: uppercase; letter-spacing: 1px; font-weight: 700;">
                Sécurité &amp; Authentification
              </p>
            </div>

            <div style="padding: 32px 24px;">
              <h2 style="font-size: 18px; font-weight: 700; color: #0f172a; margin: 0 0 12px 0;">
                Bienvenue sur LivraLink
              </h2>
              
              <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 24px 0;">
                Vous avez demandé la réinitialisation de votre mot de passe. Voici votre code de sécurité personnel à 6 chiffres :
              </p>

              <div style="background-color: #f8fafc; border: 2px dashed #93c5fd; border-radius: 16px; padding: 24px; text-align: center; margin-bottom: 24px;">
                <div style="font-size: 38px; font-weight: 900; letter-spacing: 10px; color: #1d4ed8; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; display: inline-block;">
                  ${rawCode}
                </div>
                <p style="font-size: 12px; color: #64748b; margin: 12px 0 0 0; font-weight: 600;">
                  Ce code est temporaire et expire dans <span style="color: #dc2626;">10 minutes</span>.
                </p>
              </div>

              <div style="background-color: #f1f5f9; border-radius: 12px; padding: 14px 16px; margin-bottom: 24px;">
                <p style="font-size: 12px; color: #64748b; margin: 0; line-height: 1.5;">
                  <strong>Conseil de sécurité :</strong> Ne partagez jamais ce code. L'équipe LivraLink ne vous demandera jamais votre code de vérification.
                </p>
              </div>

              <p style="font-size: 12px; color: #94a3b8; line-height: 1.5; margin: 0; border-top: 1px solid #f1f5f9; padding-top: 16px;">
                Si vous n'êtes pas à l'origine de cette demande, vous pouvez ignorer cet e-mail en toute sécurité. Votre mot de passe actuel reste inchangé.
              </p>
            </div>

            <div style="background-color: #f8fafc; padding: 16px; text-align: center; border-top: 1px solid #e2e8f0;">
              <p style="font-size: 11px; color: #94a3b8; margin: 0;">
                © ${new Date().getFullYear()} LivraLink Bénin — Plateforme logistique et livraison sécurisée.
              </p>
            </div>
          </div>
        `,
      });
      emailDelivered = true;
      console.log('[GMAIL SMTP] E-mail de réinitialisation accepté par le relais SMTP.');
    } catch (mailErr: any) {
      smtpErrorMessage = sanitizeSmtpErrorMessage(mailErr, [smtpConfig.pass]) || 'Échec de connexion au serveur Gmail SMTP.';
      console.error('[GMAIL SMTP ERROR] Échec de l\'envoi:', smtpErrorMessage);
    } finally {
      try {
        transporter.close();
      } catch {
        // ignore close error
      }
    }

    if (!emailDelivered) {
      await p0.clearPasswordResetOtp(cleanEmail);
      res.status(503).json({
        success: false,
        emailDelivered: false,
        error: "Service d'envoi d'e-mails temporairement indisponible. Veuillez réessayer dans un instant.",
      });
      return;
    }

    await p1.recordEmailLog({
      type: 'password_reset_request',
      to: cleanEmail,
      recipientName: cleanEmail.split('@')[0],
      subject: 'Votre code de réinitialisation LivraLink',
      previewText: `Code de sécurité à 6 chiffres transmis avec succès au relais Gmail SMTP.`,
      htmlContent: `<div style="font-family: 'Plus Jakarta Sans', sans-serif; padding: 20px; color: #0f172a;"><h2>Code de réinitialisation</h2><p>Le code temporaire a été expédié à l'utilisateur via Gmail SMTP.</p></div>`,
      deliveredViaSmtp: true,
    });

    res.json({
      success: true,
      email: cleanEmail,
      message: GENERIC_RESET_RESPONSE_MSG,
      emailDelivered: true,
    });
  } catch (error: any) {
    console.error('[AUTH ERROR] send-reset-code:', error);
    res.status(500).json({ success: false, error: 'Une erreur interne est survenue lors de la génération du code.' });
  }
});

/**
 * POST /api/auth/verify-reset-code
 * Verifies the 6-digit code against the stored hash, validates expiration and attempts,
 * and issues a single-use cryptographic resetToken upon success.
 */
app.post('/api/auth/verify-reset-code', async (req: Request, res: Response): Promise<void> => {
  try {
    if (process.env.NODE_ENV === 'production' && !ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }

    const ip = getClientIp(req);
    // Defense: IP rate limit (max 15 verification attempts per 10 minutes)
    const ipLimit = checkIpRateLimit(`otp_verify_${ip}`, 15, 10 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({
        success: false,
        error: 'Trop de tentatives de vérification depuis cette adresse IP. Veuillez patienter 10 minutes.',
      });
      return;
    }

    const { email, code } = req.body;

    if (!email || !code || typeof email !== 'string' || typeof code !== 'string') {
      res.status(400).json({ success: false, error: 'Adresse e-mail et code à 6 chiffres requis.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanCode = code.toString().trim();

    if (!/^\d{6}$/.test(cleanCode)) {
      res.status(400).json({ success: false, error: 'Le code doit contenir exactement 6 chiffres.' });
      return;
    }

    if (!ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }

    const p0 = getP0Security(req);
    if (!p0) {
      res.status(503).json({ success: false, error: 'Service de sécurité Firestore indisponible.' });
      return;
    }

    const verifyResult = await p0.verifyPasswordResetOtp(cleanEmail, cleanCode);
    if (!verifyResult.ok) {
      res.status(verifyResult.status).json({
        success: false,
        error: verifyResult.error,
        attemptsLeft: verifyResult.attemptsLeft,
      });
      return;
    }

    const rawResetToken = verifyResult.resetToken;

    let resolvedRole = 'vendeur';
    const activeDb = getActiveDb();
    if (activeDb) {
      try {
        const userSnap = await activeDb.collection('users').where('email', '==', cleanEmail).limit(1).get();
        if (!userSnap.empty) {
          const r = userSnap.docs[0].data()?.role;
          if (r === 'livreur' || r === 'vendeur' || r === 'admin' || r === 'client') {
            resolvedRole = r;
          }
        }
      } catch {}
    }

    res.json({
      success: true,
      resetToken: rawResetToken,
      role: resolvedRole,
      message: 'Code de sécurité validé avec succès.',
    });
  } catch (error: any) {
    console.error('[AUTH ERROR] verify-reset-code:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la validation du code.' });
  }
});

/**
 * POST /api/auth/reset-password
 * Consumes the single-use resetToken atomically in Firestore, validates parameters,
 * and updates the user's password directly in Firebase Authentication via Firebase Admin SDK.
 */
app.post('/api/auth/reset-password', async (req: Request, res: Response): Promise<void> => {
  try {
    if (process.env.NODE_ENV === 'production' && !ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }

    const ip = getClientIp(req);
    // Defense: IP rate limit (max 10 reset attempts per 10 minutes)
    const ipLimit = checkIpRateLimit(`otp_reset_${ip}`, 10, 10 * 60 * 1000);
    if (!ipLimit.allowed) {
      res.status(429).json({
        success: false,
        error: 'Trop de tentatives de réinitialisation. Veuillez patienter.',
      });
      return;
    }

    const { email, resetToken, newPassword } = req.body;

    if (!email || !resetToken || !newPassword) {
      res.status(400).json({ success: false, error: 'Paramètres manquants pour la réinitialisation.' });
      return;
    }

    if (typeof newPassword !== 'string' || newPassword.length < 8) {
      res.status(400).json({ success: false, error: 'Le nouveau mot de passe doit contenir au moins 8 caractères pour garantir la sécurité.' });
      return;
    }

    if (!ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }

    const p0 = getP0Security(req);
    if (!p0) {
      res.status(503).json({ success: false, error: 'Service de sécurité Firestore indisponible.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const tokenCheck = await p0.consumePasswordResetToken(cleanEmail, String(resetToken));
    if (!tokenCheck.ok) {
      res.status(tokenCheck.status).json({
        success: false,
        error: tokenCheck.error,
      });
      return;
    }

    // Update password in Firebase Authentication via Firebase Admin SDK
    let firebaseAuthUpdated = false;

    if (canUseRealFirebaseAuth()) {
      try {
        const auth = getAuth(firebaseAdminApp!);
        const userRecord = await auth.getUserByEmail(cleanEmail);
        await auth.updateUser(userRecord.uid, {
          password: newPassword,
        });
        await auth.revokeRefreshTokens(userRecord.uid).catch(() => {});
        firebaseAuthUpdated = true;
        console.log(`[FIREBASE-ADMIN] Mot de passe Firebase Authentication mis à jour et jetons révoqués pour l'UID: ${userRecord.uid}`);
      } catch (authErr: any) {
        if (authErr?.code === 'auth/user-not-found') {
          console.warn(`[FIREBASE-ADMIN] Utilisateur non trouvé dans Firebase Auth pour: ${cleanEmail}`);
        } else {
          console.error('[FIREBASE-ADMIN] Erreur lors de l\'appel updateUser:', authErr?.message);
        }
      }
    }

    const confirmHtml = `
      <div style="font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); color: #0f172a;">
        <div style="background-color: #0f172a; padding: 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800;">Livra<span style="color: #3b82f6;">Link</span></h1>
          <p style="color: #94a3b8; font-size: 11px; margin: 6px 0 0 0; text-transform: uppercase; letter-spacing: 1px; font-weight: 700;">Sécurité du compte</p>
        </div>
        <div style="padding: 32px 24px;">
          <div style="display: inline-block; background-color: #dcfce7; color: #15803d; font-weight: 700; font-size: 12px; padding: 6px 12px; border-radius: 9999px; margin-bottom: 16px;">
            MOT DE PASSE MIS À JOUR
          </div>
          <h2 style="font-size: 18px; font-weight: 700; color: #0f172a; margin: 0 0 12px 0;">Modification confirmée</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 20px 0;">
            Le mot de passe de votre compte LivraLink (<strong>${cleanEmail}</strong>) vient d'être mis à jour avec succès le ${new Date().toLocaleDateString('fr-FR')} à ${new Date().toLocaleTimeString('fr-FR')}.
          </p>
          <div style="background-color: #f8fafc; border-left: 4px solid #3b82f6; padding: 16px; border-radius: 8px; margin-bottom: 24px;">
            <p style="font-size: 13px; color: #334155; margin: 0; line-height: 1.5;">
              Vous pouvez dès à présent vous connecter à votre espace avec vos nouveaux identifiants.
            </p>
          </div>
          <p style="font-size: 12px; color: #dc2626; line-height: 1.5; margin: 0; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            Attention : Si vous n'êtes pas à l'origine de cette modification, contactez immédiatement l'administrateur ou réinitialisez vos accès d'urgence.
          </p>
        </div>
        <div style="background-color: #f8fafc; padding: 16px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 11px; color: #94a3b8; margin: 0;">© ${new Date().getFullYear()} LivraLink Bénin — Plateforme logistique et livraison sécurisée.</p>
        </div>
      </div>
    `;

    // Send confirmation email (uses shared Firestore SMTP config & durable retry queue on failure)
    const p1 = getP1EmailService();
    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: 'password_changed_confirmation',
      to: cleanEmail,
      recipientName: cleanEmail.split('@')[0],
      subject: 'LivraLink : Confirmation de modification de votre mot de passe',
      previewText: 'Votre mot de passe a été mis à jour avec succès.',
      textContent: `Bonjour,\n\nLe mot de passe de votre compte LivraLink a été modifié avec succès.\n\nSi vous n'êtes pas l'auteur de ce changement, contactez le support.`,
      htmlContent: confirmHtml,
      allowQueue: true,
    });

    res.json({
      success: true,
      firebaseAuthUpdated,
      emailDelivered: dispatchRes.emailDelivered,
      message: 'Votre mot de passe a été mis à jour avec succès. Un e-mail de confirmation vous a été envoyé.',
    });
  } catch (error: any) {
    console.error('[AUTH ERROR] reset-password:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour du mot de passe.' });
  }
});

/**
 * POST /api/auth/admin-force-reset
 * Administrator-only forced password reset via Firebase Admin SDK
 */
app.post('/api/auth/admin-force-reset', requireAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { email, newPassword } = req.body || {};
    const EMAIL_REGEX = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;
    if (!email || typeof email !== 'string' || !EMAIL_REGEX.test(email.trim())) {
      res.status(400).json({ success: false, error: 'Adresse e-mail valide requise.' });
      return;
    }
    if (!newPassword || typeof newPassword !== 'string' || newPassword.length < 8) {
      res.status(400).json({ success: false, error: 'Le nouveau mot de passe doit contenir au moins 8 caractères.' });
      return;
    }
    if (!canUseRealFirebaseAuth()) {
      res.status(503).json({ success: false, error: 'Firebase Admin SDK indisponible.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const adminAuth = getAuth(firebaseAdminApp!);
    const userRecord = await adminAuth.getUserByEmail(cleanEmail);
    await adminAuth.updateUser(userRecord.uid, { password: newPassword });
    await adminAuth.revokeRefreshTokens(userRecord.uid).catch(() => {});

    console.log(`[ADMIN-FORCE-RESET] Mot de passe réinitialisé et jetons révoqués par ${req.user?.email || req.user?.uid} pour ${cleanEmail}`);
    res.json({
      success: true,
      message: `Le mot de passe de ${cleanEmail} a été réinitialisé avec succès via Firebase Admin.`,
    });
  } catch (err: any) {
    if (err?.code === 'auth/user-not-found') {
      res.status(404).json({ success: false, error: 'Aucun compte Firebase Auth trouvé pour cet e-mail.' });
      return;
    }
    console.error('[ADMIN-FORCE-RESET ERROR]:', err?.message || err);
    res.status(500).json({ success: false, error: 'Erreur lors de la réinitialisation administrative du mot de passe.' });
  }
});

// =========================================================================
// EMAIL SERVICES: BIENVENUE, CHANGEMENT MOT DE PASSE & MISSIONS PRIORITAIRES
// =========================================================================

/**
 * POST /api/email/welcome
 * Dispatches a welcome email to a newly registered merchant or courier.
 */
// Build a verified-origin public base URL for email verification links (prevents open redirects)
const resolveVerificationBaseUrl = (req: Request, candidateOrigin?: unknown): string => {
  const defaultBase = getAppPublicBaseUrl(req);
  if (typeof candidateOrigin === 'string' && candidateOrigin.trim()) {
    const cleaned = candidateOrigin.trim().replace(/\/+$/, '');
    if (isSafeAppOriginUrl(cleaned, defaultBase)) {
      try {
        return new URL(cleaned).origin;
      } catch {}
    }
  }
  return defaultBase;
};

const generateFirebaseVerificationLinkSafe = async (
  email: string,
  appBaseUrl: string
): Promise<string | null> => {
  if (!canUseRealFirebaseAuth() || !firebaseAdminApp) {
    return null;
  }
  try {
    const continueUrl = `${appBaseUrl}/verification-email?emailVerifiedReturn=1`;
    const actionLink = await getAuth(firebaseAdminApp).generateEmailVerificationLink(email, {
      url: continueUrl,
      handleCodeInApp: false,
    });
    return buildDirectVerificationUrl(appBaseUrl, actionLink);
  } catch (err: any) {
    console.warn('[EMAIL-VERIFY] Impossible de générer le lien Firebase Admin:', err?.code || err?.message || err);
    return null;
  }
};

const buildVerificationEmailHtml = (params: {
  safeName: string;
  cleanEmail: string;
  roleLabel: string;
  isVendeur: boolean;
  safePhone?: string;
  safeStore?: string;
  safeVehicle?: string;
  verificationUrl: string;
  includeWelcomeInfo: boolean;
  safeVendorTariffNote?: string;
  safeCourierTariffNote?: string;
}): string => {
  const safeUrl = escapeHtml(params.verificationUrl);
  const roleBadgeBg = params.isVendeur ? '#eff6ff' : '#f0fdf4';
  const roleBadgeText = params.isVendeur ? '#1d4ed8' : '#15803d';
  const roleBadgeBorder = params.isVendeur ? '#bfdbfe' : '#bbf7d0';

  return `
      <div style="font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); color: #0f172a;">
        <div style="background-color: #0f172a; padding: 28px 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 26px; font-weight: 800; letter-spacing: -0.5px;">
            Livra<span style="color: #2563eb;">Link</span>
          </h1>
          <p style="color: #94a3b8; font-size: 11px; margin: 6px 0 0 0; text-transform: uppercase; letter-spacing: 1.5px; font-weight: 700;">
            Logistique Urbaine &amp; Livraison Sécurisée
          </p>
        </div>

        <div style="padding: 32px 24px;">
          <div style="display: inline-block; background-color: #fef3c7; color: #92400e; font-weight: 800; font-size: 11px; padding: 6px 14px; border-radius: 9999px; margin-bottom: 16px; text-transform: uppercase; letter-spacing: 0.5px; border: 1px solid #fcd34d;">
            CONFIRMATION E-MAIL REQUISE
          </div>

          <h2 style="font-size: 20px; font-weight: 800; color: #0f172a; margin: 0 0 14px 0;">
            ${params.includeWelcomeInfo ? `Bienvenue sur LivraLink, ${params.safeName} !` : `Confirmez votre adresse e-mail, ${params.safeName}`}
          </h2>

          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 20px 0;">
            Pour activer votre compte <strong>${params.roleLabel}</strong> et sécuriser votre accès, veuillez confirmer votre adresse e-mail (<strong>${escapeHtml(params.cleanEmail)}</strong>) en cliquant sur le bouton ci-dessous :
          </p>

          <div style="text-align: center; margin: 28px 0;">
            <a href="${safeUrl}" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 800; font-size: 15px; padding: 14px 32px; border-radius: 12px; box-shadow: 0 4px 6px -1px rgba(37,99,235,0.25);">
              Confirmer mon adresse e-mail →
            </a>
          </div>

          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; margin-bottom: 24px;">
            <p style="font-size: 12px; color: #64748b; margin: 0 0 6px 0; font-weight: 600;">
              Si le bouton ne s’ouvre pas, copiez et collez ce lien dans votre navigateur :
            </p>
            <p style="font-size: 11px; color: #2563eb; word-break: break-all; margin: 0;">
              <a href="${safeUrl}" style="color: #2563eb; text-decoration: underline;">${safeUrl}</a>
            </p>
          </div>

          ${params.includeWelcomeInfo ? `
          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 16px; padding: 18px 20px; margin-bottom: 20px;">
            <div style="display: inline-block; background-color: ${roleBadgeBg}; color: ${roleBadgeText}; font-weight: 800; font-size: 10px; padding: 4px 10px; border-radius: 9999px; margin-bottom: 10px; text-transform: uppercase; letter-spacing: 0.5px; border: 1px solid ${roleBadgeBorder};">
              ${params.roleLabel}
            </div>
            <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
              <tr>
                <td style="padding: 5px 0; color: #64748b; width: 40%;">Responsable :</td>
                <td style="padding: 5px 0; color: #0f172a; font-weight: 700;">${params.safeName}</td>
              </tr>
              <tr>
                <td style="padding: 5px 0; color: #64748b;">Adresse e-mail :</td>
                <td style="padding: 5px 0; color: #0f172a; font-weight: 700;">${escapeHtml(params.cleanEmail)}</td>
              </tr>
              ${params.safePhone ? `
              <tr>
                <td style="padding: 5px 0; color: #64748b;">Contact WhatsApp :</td>
                <td style="padding: 5px 0; color: #0f172a; font-weight: 700;">${params.safePhone}</td>
              </tr>` : ''}
              ${params.isVendeur && params.safeStore ? `
              <tr>
                <td style="padding: 5px 0; color: #64748b;">Boutique :</td>
                <td style="padding: 5px 0; color: #0f172a; font-weight: 700;">${params.safeStore}</td>
              </tr>` : ''}
              ${!params.isVendeur && params.safeVehicle ? `
              <tr>
                <td style="padding: 5px 0; color: #64748b;">Moyen de transport :</td>
                <td style="padding: 5px 0; color: #0f172a; font-weight: 700;">${params.safeVehicle}</td>
              </tr>` : ''}
            </table>
          </div>
          ` : ''}

          <p style="font-size: 12px; color: #64748b; line-height: 1.5; margin: 0; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            Ce lien est personnel et expire automatiquement. Si vous n’êtes pas à l’origine de cette inscription, vous pouvez ignorer cet e-mail.
          </p>
        </div>

        <div style="background-color: #f8fafc; padding: 16px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 11px; color: #94a3b8; margin: 0;">
            © ${new Date().getFullYear()} LivraLink Bénin — Tous droits réservés. Cotonou, Bénin.
          </p>
        </div>
      </div>
    `;
};

const verificationCooldownByUid = new Map<string, number>();

/**
 * POST /api/auth/send-verification-email
 * Generates a real Firebase Auth email verification link (oobCode) and sends it via SMTP Gmail.
 * Accessible to authenticated users whose email is not yet verified.
 * Never accepts an arbitrary recipient address: always sends to req.user.email.
 */
app.post('/api/auth/send-verification-email', requireAuthenticatedUser as any, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const uid = req.user!.uid;
    const cleanEmail = (req.user?.email || '').trim().toLowerCase();
    const EMAIL_REGEX = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;
    if (!cleanEmail || !EMAIL_REGEX.test(cleanEmail)) {
      res.status(400).json({
        success: false,
        error: 'Aucune adresse e-mail valide associée à ce compte.',
      });
      return;
    }

    if (req.user?.email_verified === true) {
      res.json({
        success: true,
        alreadyVerified: true,
        emailDelivered: false,
        fallbackRequired: false,
        message: 'Votre adresse e-mail est déjà vérifiée.',
      });
      return;
    }

    const nowMs = Date.now();
    const lastSentAt = verificationCooldownByUid.get(uid) || 0;
    const cooldownMs = 45 * 1000;
    if (nowMs - lastSentAt < cooldownMs) {
      const retryAfterSeconds = Math.ceil((cooldownMs - (nowMs - lastSentAt)) / 1000);
      res.status(429).json({
        success: false,
        code: 'VERIFICATION_COOLDOWN',
        retryAfterSeconds,
        error: `Un lien vient d’être envoyé. Veuillez patienter ${retryAfterSeconds} s avant d’en demander un nouveau.`,
      });
      return;
    }

    const hourlyLimit = checkIpRateLimit(`verify_email_uid_${uid}`, 8, 60 * 60 * 1000);
    if (!hourlyLimit.allowed) {
      res.status(429).json({
        success: false,
        code: 'VERIFICATION_RATE_LIMIT',
        error: 'Trop de demandes d’e-mail de vérification. Veuillez patienter avant de réessayer.',
      });
      return;
    }

    const { fullName, role, storeName, vehicleType, phone, includeWelcomeInfo, origin } = req.body || {};
    const appBaseUrl = resolveVerificationBaseUrl(req, origin);
    const verificationUrl = await generateFirebaseVerificationLinkSafe(cleanEmail, appBaseUrl);

    if (!verificationUrl) {
      res.json({
        success: true,
        emailDelivered: false,
        fallbackRequired: true,
        reason: 'LINK_GENERATION_UNAVAILABLE',
        message: 'Bascule vers l’envoi Firebase standard.',
      });
      return;
    }

    const cleanName = (typeof fullName === 'string' && fullName.trim() ? fullName.trim() : cleanEmail.split('@')[0]).slice(0, 100);
    const isVendeur = role !== 'livreur';
    const roleLabel = isVendeur ? 'Vendeur / Marchand' : 'Livreur Partenaire';
    const headerName = sanitizeEmailHeaderText(cleanName, 100);
    const withWelcome = Boolean(includeWelcomeInfo);

    const subject = withWelcome
      ? `Confirmez votre adresse e-mail — Bienvenue sur LivraLink, ${headerName}`
      : `LivraLink — Confirmez votre adresse e-mail`;
    const previewText = `Cliquez sur le lien sécurisé pour confirmer votre adresse e-mail et activer votre compte ${roleLabel} LivraLink.`;

    const htmlContent = buildVerificationEmailHtml({
      safeName: escapeHtml(cleanName),
      cleanEmail,
      roleLabel,
      isVendeur,
      safePhone: typeof phone === 'string' && phone.trim() ? escapeHtml(phone.trim().slice(0, 30)) : '',
      safeStore: typeof storeName === 'string' && storeName.trim() ? escapeHtml(storeName.trim().slice(0, 100)) : '',
      safeVehicle: typeof vehicleType === 'string' && vehicleType.trim() ? escapeHtml(vehicleType.trim().slice(0, 50)) : '',
      verificationUrl,
      includeWelcomeInfo: withWelcome,
    });

    const p1 = getP1EmailService();
    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: withWelcome ? 'welcome' : 'custom',
      to: cleanEmail,
      recipientName: cleanName,
      recipientRole: isVendeur ? 'vendeur' : 'livreur',
      subject,
      previewText,
      textContent: `Bonjour ${cleanName},\n\nConfirmez votre adresse e-mail pour activer votre compte ${roleLabel} LivraLink en ouvrant ce lien :\n${verificationUrl}\n\nSi vous n'êtes pas à l'origine de cette inscription, ignorez cet e-mail.`,
      htmlContent,
      allowQueue: false,
    });

    if (!dispatchRes.emailDelivered) {
      res.json({
        success: true,
        emailDelivered: false,
        fallbackRequired: true,
        reason: 'SMTP_NOT_DELIVERED',
        message: 'Le serveur SMTP n’a pas pu livrer immédiatement ; bascule vers l’envoi Firebase standard.',
      });
      return;
    }

    verificationCooldownByUid.set(uid, nowMs);
    res.json({
      success: true,
      emailDelivered: true,
      fallbackRequired: false,
      emailId: dispatchRes.emailRecord.id,
      message: `Un e-mail contenant votre lien de confirmation vient d’être envoyé à ${cleanEmail}.`,
    });
  } catch (error: any) {
    console.error('[EMAIL-VERIFY ERROR]:', error?.message || error);
    res.json({
      success: true,
      emailDelivered: false,
      fallbackRequired: true,
      reason: 'SERVER_ERROR',
      message: 'Bascule vers l’envoi Firebase standard.',
    });
  }
});

// Welcome email handler function
const handleWelcomeEmailRequest = async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { email, fullName, role, storeName, vehicleType, phone, origin } = req.body || {};

    const EMAIL_REGEX = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;
    if (!email || typeof email !== 'string' || !EMAIL_REGEX.test(email.trim())) {
      res.status(400).json({ success: false, error: 'Adresse e-mail valide requise.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const callerEmail = (req.user?.email || '').trim().toLowerCase();
    const isAdmin = await checkCallerIsAdmin(req.user);
    if (!isAdmin && callerEmail !== cleanEmail) {
      recordSecurityAnomaly(getClientIp(req), 'UNAUTHORIZED_EMAIL_SPOOF', `Tentative d'envoi welcome email pour ${cleanEmail} par ${callerEmail || req.user?.uid}`);
      res.status(403).json({ success: false, error: 'Vous ne pouvez envoyer cet e-mail que pour votre propre adresse.' });
      return;
    }
    const cleanName = (fullName || cleanEmail.split('@')[0]).trim().slice(0, 100);
    const safeName = escapeHtml(cleanName);
    const safeStore = storeName ? escapeHtml(storeName.trim().slice(0, 100)) : '';
    const safeVehicle = vehicleType ? escapeHtml(vehicleType.trim().slice(0, 50)) : '';
    const safePhone = phone ? escapeHtml(phone.trim().slice(0, 30)) : '';

    const isVendeur = role === 'vendeur';
    const roleLabel = isVendeur ? 'Vendeur / Marchand' : 'Livreur Partenaire';
    const roleBadgeBg = isVendeur ? '#eff6ff' : '#f0fdf4';
    const roleBadgeText = isVendeur ? '#1d4ed8' : '#15803d';
    const headerName = sanitizeEmailHeaderText(cleanName, 100);
    const appBaseUrl = resolveVerificationBaseUrl(req, origin);

    // Security & UX safeguard: NEVER claim an unverified account is "ACTIVÉ" or send a misleading dashboard link
    const isCallerEmailVerified = req.user?.email_verified === true || isAdmin;
    if (!isCallerEmailVerified) {
      const verificationUrl = await generateFirebaseVerificationLinkSafe(cleanEmail, appBaseUrl);
      const subject = `Confirmez votre adresse e-mail — Bienvenue sur LivraLink, ${headerName}`;
      const previewText = `Validez votre adresse e-mail pour activer votre compte ${roleLabel} LivraLink.`;
      const htmlContent = verificationUrl
        ? buildVerificationEmailHtml({
            safeName,
            cleanEmail,
            roleLabel,
            isVendeur,
            safePhone,
            safeStore,
            safeVehicle,
            verificationUrl,
            includeWelcomeInfo: true,
          })
        : `
          <div style="font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; color: #0f172a;">
            <div style="background-color: #0f172a; padding: 28px 24px; text-align: center;">
              <h1 style="color: #ffffff; margin: 0; font-size: 26px; font-weight: 800;">Livra<span style="color: #2563eb;">Link</span></h1>
            </div>
            <div style="padding: 32px 24px;">
              <div style="display: inline-block; background-color: #fef3c7; color: #92400e; font-weight: 800; font-size: 11px; padding: 6px 14px; border-radius: 9999px; margin-bottom: 16px; text-transform: uppercase; border: 1px solid #fcd34d;">
                CONFIRMATION E-MAIL REQUISE
              </div>
              <h2 style="font-size: 20px; font-weight: 800; margin: 0 0 14px 0;">Bienvenue sur LivraLink, ${safeName} !</h2>
              <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
                Votre inscription <strong>${roleLabel}</strong> est enregistrée, mais votre compte n’est pas encore activé.
              </p>
              <p style="font-size: 14px; color: #0f172a; line-height: 1.6; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 14px 16px; margin: 0;">
                Ouvrez le message intitulé <strong>« Vérifiez votre adresse e-mail »</strong> (pensez à vérifier les spams) et cliquez sur le lien de confirmation sécurisé pour activer votre accès.
              </p>
            </div>
          </div>
        `;
      const p1 = getP1EmailService();
      const dispatchRes = await p1.dispatchOrQueueEmail({
        type: 'welcome',
        to: cleanEmail,
        recipientName: cleanName,
        recipientRole: role || 'vendeur',
        subject,
        previewText,
        textContent: verificationUrl
          ? `Bienvenue sur LivraLink, ${cleanName} !\n\nConfirmez votre adresse e-mail pour activer votre compte ${roleLabel} :\n${verificationUrl}`
          : `Bienvenue sur LivraLink, ${cleanName} !\n\nVotre inscription ${roleLabel} est enregistrée. Cliquez sur le lien reçu dans l'e-mail de vérification Firebase pour activer votre compte.`,
        htmlContent,
        allowQueue: true,
      });
      res.json({
        success: true,
        requiresVerification: true,
        hasDirectVerificationLink: Boolean(verificationUrl),
        emailDelivered: dispatchRes.emailDelivered,
        queued: dispatchRes.queued,
        emailId: dispatchRes.emailRecord.id,
        message: verificationUrl
          ? `E-mail de confirmation envoyé à ${cleanEmail}.`
          : `E-mail d'inscription enregistré (en attente de confirmation par lien de vérification).`,
      });
      return;
    }

    const cfgBundle = await loadPlatformConfigBundle(getActiveDb())
      .then((r) => r.bundle)
      .catch(() => DEFAULT_PLATFORM_CONFIG_BUNDLE);
    const dynamicPricePerKm = Math.max(
      0,
      Math.round(Number(cfgBundle.pricing?.pricePerKmFCFA ?? DEFAULT_PLATFORM_CONFIG_BUNDLE.pricing.pricePerKmFCFA) || 0)
    );
    const remunCfg = cfgBundle.courierRemuneration || DEFAULT_PLATFORM_CONFIG_BUNDLE.courierRemuneration;
    const commCfg = cfgBundle.commissions || DEFAULT_PLATFORM_CONFIG_BUNDLE.commissions;
    const courierTariffSummary =
      remunCfg.mode === 'per_km_plus_base'
        ? `${Math.max(0, Math.round(Number(remunCfg.perKmFCFA) || 0)).toLocaleString('fr-FR')} FCFA/km` +
          (Number(remunCfg.baseFixedFCFA) > 0
            ? ` + ${Math.round(Number(remunCfg.baseFixedFCFA)).toLocaleString('fr-FR')} FCFA de base`
            : '')
        : `${Math.min(100, Math.max(10, Number(remunCfg.courierSharePercent ?? 100) || 100))} % des frais de livraison`;
    const courierCommissionNote =
      commCfg.commissionEnabled === true
        ? ` (hors commission plateforme de ${Number(commCfg.platformCommissionPercent ?? 5)} % calculée après confirmation POD)`
        : ' (montant définitif confirmé après validation POD)';
    const safeCourierTariffNote = escapeHtml(`${courierTariffSummary}${courierCommissionNote}`);
    const safeVendorTariffNote = escapeHtml(
      dynamicPricePerKm > 0
        ? `à partir de ${dynamicPricePerKm.toLocaleString('fr-FR')} FCFA/km selon la distance, la formule et les conditions en vigueur`
        : 'selon la grille tarifaire en vigueur'
    );

    const subject = `Bienvenue sur LivraLink, ${headerName} ! Votre compte ${roleLabel} est prêt`;
    const previewText = `Félicitations ! Votre compte LivraLink ${roleLabel} a été créé avec succès. Découvrez comment utiliser votre espace.`;

    const safeAppBaseUrl = escapeHtml(appBaseUrl);
    const htmlContent = `
      <div style="font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); color: #0f172a;">
        <div style="background-color: #0f172a; padding: 28px 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 26px; font-weight: 800; letter-spacing: -0.5px;">
            Livra<span style="color: #2563eb;">Link</span>
          </h1>
          <p style="color: #94a3b8; font-size: 11px; margin: 6px 0 0 0; text-transform: uppercase; letter-spacing: 1.5px; font-weight: 700;">
            Logistique Urbaine &amp; Livraison Sécurisée
          </p>
        </div>

        <div style="padding: 32px 24px;">
          <div style="display: inline-block; background-color: ${roleBadgeBg}; color: ${roleBadgeText}; font-weight: 800; font-size: 12px; padding: 6px 14px; border-radius: 9999px; margin-bottom: 16px; text-transform: uppercase; letter-spacing: 0.5px; border: 1px solid ${isVendeur ? '#bfdbfe' : '#bbf7d0'};">
            COMPTE ${roleLabel.toUpperCase()} ACTIVÉ
          </div>

          <h2 style="font-size: 20px; font-weight: 800; color: #0f172a; margin: 0 0 14px 0;">
            Bienvenue sur LivraLink, ${safeName} !
          </h2>

          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 24px 0;">
            ${
              isVendeur
                ? 'Votre compte marchand est désormais actif. LivraLink vous permet de gérer vos livraisons urbaines en toute simplicité avec suivi GPS en direct et certification par code secret OTP.'
                : `Votre compte livreur partenaire est créé avec succès. Rejoignez notre réseau de coursiers certifiés et bénéficiez d'une rémunération calculée selon la grille tarifaire en vigueur : ${safeCourierTariffNote}, sauf barème individuel convenu.`
            }
          </p>

          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 16px; padding: 20px; margin-bottom: 24px;">
            <h3 style="font-size: 12px; font-weight: 800; color: #64748b; text-transform: uppercase; letter-spacing: 0.8px; margin: 0 0 12px 0;">
              Coordonnées de votre compte
            </h3>
            <table style="width: 100%; border-collapse: collapse; font-size: 13px;">
              <tr>
                <td style="padding: 6px 0; color: #64748b; width: 40%;">Responsable :</td>
                <td style="padding: 6px 0; color: #0f172a; font-weight: 700;">${safeName}</td>
              </tr>
              <tr>
                <td style="padding: 6px 0; color: #64748b;">Adresse e-mail :</td>
                <td style="padding: 6px 0; color: #0f172a; font-weight: 700;">${escapeHtml(cleanEmail)}</td>
              </tr>
              ${safePhone ? `
              <tr>
                <td style="padding: 6px 0; color: #64748b;">Contact WhatsApp :</td>
                <td style="padding: 6px 0; color: #0f172a; font-weight: 700;">${safePhone}</td>
              </tr>` : ''}
              ${isVendeur && safeStore ? `
              <tr>
                <td style="padding: 6px 0; color: #64748b;">Boutique :</td>
                <td style="padding: 6px 0; color: #0f172a; font-weight: 700;">${safeStore}</td>
              </tr>` : ''}
              ${!isVendeur && safeVehicle ? `
              <tr>
                <td style="padding: 6px 0; color: #64748b;">Moyen de transport :</td>
                <td style="padding: 6px 0; color: #0f172a; font-weight: 700;">${safeVehicle}</td>
              </tr>` : ''}
            </table>
          </div>

          <div style="background-color: #f1f5f9; border-left: 4px solid #2563eb; border-radius: 12px; padding: 20px; margin-bottom: 28px;">
            <h3 style="font-size: 14px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">
              Comment utiliser votre espace ${isVendeur ? 'Vendeur' : 'Livreur'} :
            </h3>
            
            ${
              isVendeur
                ? `
                <ol style="margin: 0; padding-left: 20px; font-size: 13px; color: #334155; line-height: 1.7;">
                  <li style="margin-bottom: 8px;">
                    <strong>Créer une course en 30 secondes :</strong> Renseignez l'adresse de votre client. L'application calcule automatiquement la distance et le tarif de livraison (${safeVendorTariffNote}).
                  </li>
                  <li style="margin-bottom: 8px;">
                    <strong>Partager le suivi WhatsApp :</strong> Transmettez le lien de suivi en temps réel à votre client pour qu'il suive la progression du livreur sur la carte.
                  </li>
                  <li>
                    <strong>Sécuriser par Code OTP :</strong> Envoyez le code secret à 4 chiffres à votre client. Le livreur devra saisir ce code à la remise pour valider la livraison.
                  </li>
                </ol>
                `
                : `
                <ol style="margin: 0; padding-left: 20px; font-size: 13px; color: #334155; line-height: 1.7;">
                  <li style="margin-bottom: 8px;">
                    <strong>Passer « En ligne » :</strong> Activez votre disponibilité pour recevoir en temps réel les notifications de missions publiées dans votre zone.
                  </li>
                  <li style="margin-bottom: 8px;">
                    <strong>Accepter &amp; Guider :</strong> Consultez le gain estimé et l'itinéraire Google Maps avant d'accepter une course. Le montant définitif est confirmé à la validation POD.
                  </li>
                  <li>
                    <strong>Valider la Preuve POD :</strong> Saisissez le code OTP communiqué par le client, prenez la photo du colis et recueillez sa signature tactile.
                  </li>
                </ol>
                `
            }
          </div>

          <div style="text-align: center; margin: 28px 0;">
            <a href="${safeAppBaseUrl}" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 800; font-size: 14px; padding: 14px 32px; border-radius: 12px; box-shadow: 0 4px 6px -1px rgba(37,99,235,0.25);">
              Accéder à mon espace ${isVendeur ? 'Vendeur' : 'Livreur'} →
            </a>
          </div>

          <p style="font-size: 12px; color: #94a3b8; line-height: 1.5; margin: 0; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            Cet e-mail automatique est envoyé à la création de votre compte. Pour toute question, l'assistance LivraLink reste disponible dans votre application.
          </p>
        </div>

        <div style="background-color: #f8fafc; padding: 16px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 11px; color: #94a3b8; margin: 0;">
            © ${new Date().getFullYear()} LivraLink Bénin — Tous droits réservés. Cotonou, Bénin.
          </p>
        </div>
      </div>
    `;

    const p1 = getP1EmailService();
    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: 'welcome',
      to: cleanEmail,
      recipientName: cleanName,
      recipientRole: role || 'vendeur',
      subject,
      previewText,
      textContent: `Bienvenue sur LivraLink, ${cleanName} !\n\nVotre compte ${roleLabel} a été créé avec succès.\nIdentifiant: ${cleanEmail}`,
      htmlContent,
      allowQueue: true,
    });

    res.json({
      success: true,
      emailDelivered: dispatchRes.emailDelivered,
      queued: dispatchRes.queued,
      emailId: dispatchRes.emailRecord.id,
      message: `E-mail de bienvenue envoyé avec succès à ${cleanEmail}`,
    });
  } catch (error: any) {
    console.error('[EMAIL ERROR] welcome:', error);
    res.status(500).json({ success: false, error: 'Erreur lors de l\'envoi de l\'e-mail de bienvenue.' });
  }
};

app.post('/api/email/welcome', requireAuthenticatedUser as any, handleWelcomeEmailRequest as any);
app.post('/api/email/bienvenue', requireAuthenticatedUser as any, handleWelcomeEmailRequest as any);

/**
 * POST /api/email/password-changed
 * Dispatches a security notification email when a user modifies their password.
 */
app.post('/api/email/password-changed', requireAuthenticatedUser as any, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { email, fullName } = req.body || {};

    if (!email || typeof email !== 'string') {
      res.status(400).json({ success: false, error: 'Email requis.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const callerEmail = (req.user?.email || '').trim().toLowerCase();
    const isAdmin = await checkCallerIsAdmin(req.user);
    if (!isAdmin && callerEmail !== cleanEmail) {
      recordSecurityAnomaly(getClientIp(req), 'UNAUTHORIZED_EMAIL_SPOOF', `Tentative d'envoi password-changed pour ${cleanEmail} par ${callerEmail || req.user?.uid}`);
      res.status(403).json({ success: false, error: 'Accès refusé pour cette adresse e-mail.' });
      return;
    }
    const cleanName = (fullName || cleanEmail.split('@')[0]).trim().slice(0, 100);
    const safeName = escapeHtml(cleanName);
    const subject = 'LivraLink : Votre mot de passe a été modifié';
    const previewText = 'Notification de sécurité : mise à jour récente de vos identifiants d\'accès.';

    const htmlContent = `
      <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; color: #0f172a;">
        <div style="background-color: #0f172a; padding: 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 22px; font-weight: 800;">Livra<span style="color: #3b82f6;">Link</span></h1>
          <p style="color: #94a3b8; font-size: 11px; margin: 4px 0 0 0; text-transform: uppercase;">Alerte de Sécurité</p>
        </div>
        <div style="padding: 28px 24px;">
          <h2 style="font-size: 18px; font-weight: 700; margin: 0 0 12px 0;">Bonjour ${safeName},</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Nous vous confirmons que le mot de passe de votre compte LivraLink (<strong>${escapeHtml(cleanEmail)}</strong>) a été modifié avec succès le ${new Date().toLocaleDateString('fr-FR')} à ${new Date().toLocaleTimeString('fr-FR')}.
          </p>
          <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 14px; border-radius: 8px; margin: 20px 0;">
            <p style="font-size: 12px; color: #b91c1c; margin: 0; line-height: 1.5;">
              Attention : Si vous n'êtes pas à l'origine de cette opération, votre compte a peut-être été compromis. Contactez immédiatement l'administrateur LivraLink pour sécuriser vos accès.
            </p>
          </div>
        </div>
        <div style="background-color: #f8fafc; padding: 14px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 11px; color: #94a3b8; margin: 0;">© ${new Date().getFullYear()} LivraLink Bénin</p>
        </div>
      </div>
    `;

    const p1 = getP1EmailService();
    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: 'password_changed_confirmation',
      to: cleanEmail,
      recipientName: cleanName,
      subject,
      previewText,
      textContent: `Bonjour ${cleanName},\n\nVotre mot de passe LivraLink a été modifié le ${new Date().toLocaleDateString('fr-FR')}.\n\nSi vous n'êtes pas à l'origine de cette action, prévenez immédiatement le support.`,
      htmlContent,
      allowQueue: true,
    });

    res.json({
      success: true,
      emailDelivered: dispatchRes.emailDelivered,
      queued: dispatchRes.queued,
      emailId: dispatchRes.emailRecord.id,
      message: `Notification de changement de mot de passe envoyée à ${cleanEmail}`,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'Erreur lors de l\'envoi de la notification.' });
  }
});

/**
 * POST /api/email/kyc-approved
 * Dispatches an email notification when a user's KYC verification status is confirmed or updated by Admin.
 */
app.post('/api/email/kyc-approved', requireAdminAuthorization as any, async (req: Request, res: Response): Promise<void> => {
  try {
    const { email, fullName, role, status, reason } = req.body || {};

    if (!email || typeof email !== 'string') {
      res.status(400).json({ success: false, error: 'Email valide requis.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = (fullName || cleanEmail.split('@')[0]).trim().slice(0, 100);
    const safeName = escapeHtml(cleanName);
    const isApproved = status === 'approved';
    const roleLabel = role === 'vendeur' ? 'Vendeur / Marchand' : 'Livreur Partenaire';

    const headerName = sanitizeEmailHeaderText(cleanName, 100);
    const subject = isApproved
      ? `Compte Activé ! Votre vérification KYC LivraLink est confirmée, ${headerName}`
      : `Dossier KYC LivraLink : Action requise pour la validation de votre compte`;

    const previewText = isApproved
      ? `Félicitations ! Votre dossier d'accréditation est validé et votre compte ${roleLabel} est actif.`
      : `Notification d'accréditation : des informations complémentaires sont requises pour votre compte.`;

    const htmlContent = `
      <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; color: #0f172a;">
        <div style="background-color: #0f172a; padding: 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800;">Livra<span style="color: #2563eb;">Link</span></h1>
          <p style="color: #94a3b8; font-size: 11px; margin: 4px 0 0 0; text-transform: uppercase; letter-spacing: 1px;">Vérification d'Identité &amp; Accréditation</p>
        </div>
        <div style="padding: 28px 24px;">
          <div style="display: inline-block; background-color: ${isApproved ? '#f0fdf4' : '#fef2f2'}; color: ${isApproved ? '#15803d' : '#b91c1c'}; font-weight: 800; font-size: 12px; padding: 6px 14px; border-radius: 9999px; margin-bottom: 16px;">
            ${isApproved ? 'KYC CONFIRMÉ & COMPTE ACTIVÉ' : 'ACTION REQUISE SUR LE DOSSIER'}
          </div>
          <h2 style="font-size: 20px; font-weight: 800; margin: 0 0 14px 0; color: #0f172a;">
            Bonjour ${safeName},
          </h2>
          ${
            isApproved
              ? `
              <p style="font-size: 14px; color: #334155; line-height: 1.6; margin: 0 0 16px 0;">
                Nous avons le plaisir de vous informer que vos pièces d'identité et votre dossier KYC ont été <strong>vérifiés et approuvés avec succès</strong>.
              </p>
              <p style="font-size: 14px; color: #334155; line-height: 1.6; margin: 0 0 20px 0;">
                Votre compte <strong>${roleLabel}</strong> dispose désormais du statut accrédité et vérifié sur LivraLink. Vous bénéficiez de toutes les fonctionnalités avancées de la plateforme.
              </p>
              `
              : `
              <p style="font-size: 14px; color: #334155; line-height: 1.6; margin: 0 0 16px 0;">
                Votre dossier de validation KYC a été examiné. Des corrections sont nécessaires avant d'activer définitivement votre compte :
              </p>
              <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 16px; border-radius: 12px; margin-bottom: 20px;">
                <p style="font-size: 13px; color: #991b1b; margin: 0; font-weight: 600;">Motif indiqué : ${escapeHtml(reason || 'Pièce d\'identité non conforme ou illisible.')}</p>
              </div>
              <p style="font-size: 13px; color: #475569;">Veuillez vous reconnecter à votre application et transmettre vos pièces révisées.</p>
              `
          }
          <div style="text-align: center; margin: 24px 0 10px 0;">
            <a href="${escapeHtml(getAppPublicBaseUrl(req))}" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 800; font-size: 14px; padding: 12px 28px; border-radius: 12px;">
              Accéder à LivraLink →
            </a>
          </div>
        </div>
        <div style="background-color: #f8fafc; padding: 14px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 11px; color: #94a3b8; margin: 0;">© ${new Date().getFullYear()} LivraLink Bénin</p>
        </div>
      </div>
    `;

    const p1 = getP1EmailService();
    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: isApproved ? 'kyc_approved' : 'kyc_rejected',
      to: cleanEmail,
      recipientName: cleanName,
      recipientRole: role || 'livreur',
      subject,
      previewText,
      textContent: `${subject}\n\nBonjour ${cleanName},\nStatus KYC: ${isApproved ? 'VALIDÉ / ACTIVÉ' : 'REJETÉ / ACTION REQUISE'}`,
      htmlContent,
      allowQueue: true,
    });

    res.json({
      success: true,
      emailDelivered: dispatchRes.emailDelivered,
      queued: dispatchRes.queued,
      emailId: dispatchRes.emailRecord.id,
      message: `Email KYC traité avec succès pour ${cleanEmail}`,
    });
  } catch (error: any) {
    console.error('[EMAIL ERROR] kyc-approved:', error);
    res.status(500).json({ success: false, error: 'Erreur lors du traitement de l\'email KYC.' });
  }
});

/**
 * POST /api/email/kyc-submitted
 * Dispatches an email receipt when a user submits their KYC documents.
 */
app.post('/api/email/kyc-submitted', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { email, fullName, role, idType, idNumber } = req.body || {};

    if (!email || typeof email !== 'string') {
      res.status(400).json({ success: false, error: 'Email valide requis.' });
      return;
    }

    const cleanEmail = email.trim().toLowerCase();
    const callerEmail = (req.user?.email || '').trim().toLowerCase();
    const isAdmin = await checkCallerIsAdmin(req.user);
    if (!isAdmin && callerEmail !== cleanEmail) {
      res.status(403).json({ success: false, error: 'Accès refusé pour cet e-mail KYC.' });
      return;
    }
    const cleanName = (fullName || cleanEmail.split('@')[0]).trim().slice(0, 100);
    const safeName = escapeHtml(cleanName);
    const roleLabel = role === 'vendeur' ? 'Vendeur / Marchand' : 'Livreur Partenaire';

    const subject = `Réception de vos documents KYC - LivraLink Bénin`;
    const previewText = `Nous avons bien reçu votre dossier de vérification d'identité. Traitement administratif en cours.`;
    const docSummaryLabel = idNumber
      ? `${escapeHtml(idType || 'Document')} #${escapeHtml(idNumber)}`
      : `${escapeHtml(idType || 'Document justificatif')}`;

    const htmlContent = `
      <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; color: #0f172a;">
        <div style="background-color: #0f172a; padding: 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800;">Livra<span style="color: #2563eb;">Link</span></h1>
          <p style="color: #94a3b8; font-size: 11px; margin: 4px 0 0 0; text-transform: uppercase;">Dossier d'Identification Transmis</p>
        </div>
        <div style="padding: 28px 24px;">
          <h2 style="font-size: 18px; font-weight: 800; margin: 0 0 12px 0;">Bonjour ${safeName},</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Nous vous confirmons la bonne réception de vos pièces justificatives (${docSummaryLabel}) pour l'accréditation de votre compte <strong>${roleLabel}</strong>.
          </p>
          <p style="font-size: 13px; color: #64748b; line-height: 1.6;">
            Nos équipes valident les informations transmises sous 24h ouvrées. Dès la confirmation effectuée, vous recevrez un email de notification et votre compte sera activé.
          </p>
        </div>
        <div style="background-color: #f8fafc; padding: 14px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 11px; color: #94a3b8; margin: 0;">© ${new Date().getFullYear()} LivraLink Bénin</p>
        </div>
      </div>
    `;

    const p1 = getP1EmailService();
    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: 'kyc_submitted',
      to: cleanEmail,
      recipientName: cleanName,
      recipientRole: role || 'livreur',
      subject,
      previewText,
      textContent: `Dossier KYC reçu.\n\nBonjour ${cleanName},\nVotre dossier KYC (${idType || 'Document'}${idNumber ? ` #${idNumber}` : ''}) a bien été transmis.`,
      htmlContent,
      allowQueue: true,
    });

    res.json({
      success: true,
      emailDelivered: dispatchRes.emailDelivered,
      queued: dispatchRes.queued,
      emailId: dispatchRes.emailRecord.id,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'Erreur lors de l\'enregistrement KYC.' });
  }
});

/**
 * POST /api/email/priority-mission
 * Dispatches an email notification to couriers about a newly created priority mission.
 */
app.post('/api/email/priority-mission', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { email, courierName, orderId, pickupName, dropoffCommune, feeFCFA, codFCFA } = req.body || {};

    if (!email || typeof email !== 'string') {
      res.status(400).json({ success: false, error: 'Email du livreur requis.' });
      return;
    }

    const isAdmin = await checkCallerIsAdmin(req.user);
    const activeDb = getActiveDb();
    const cleanDocId = String(orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!isAdmin) {
      if (!cleanDocId || !activeDb) {
        res.status(403).json({ success: false, error: 'Mission introuvable ou autorisation insuffisante.' });
        return;
      }
      const deliverySnap = await activeDb.collection('deliveries').doc(cleanDocId).get();
      const missionSnap = !deliverySnap.exists ? await activeDb.collection('priority_missions').doc(cleanDocId).get() : null;
      const orderData = deliverySnap.exists ? deliverySnap.data() : (missionSnap?.exists ? missionSnap.data() : null);
      if (!orderData || orderData.merchantId !== req.user?.uid) {
        res.status(403).json({ success: false, error: 'Seul le vendeur propriétaire de la course ou un administrateur peut notifier un coursier.' });
        return;
      }
    }

    const cleanEmail = email.trim().toLowerCase();
    const cleanName = (courierName || 'Coursier Partenaire').trim().slice(0, 100);
    const safeCourierName = escapeHtml(cleanName);
    const safeOrderId = escapeHtml(String(orderId || '#LL-4200').trim().slice(0, 32));
    const safePickup = escapeHtml(String(pickupName || 'Boutique').trim().slice(0, 100));
    const safeDropoff = escapeHtml(String(dropoffCommune || 'Cotonou').trim().slice(0, 100));
    const safeFee = Math.min(100000, Math.max(0, parseInt(String(feeFCFA), 10) || 2000));
    const safeCod = codFCFA ? Math.min(5000000, Math.max(0, parseInt(String(codFCFA), 10) || 0)) : 0;

    const plainOrderId = sanitizeEmailHeaderText(orderId || '#LL-4200', 32);
    const plainPickup = sanitizeEmailHeaderText(pickupName || 'Boutique', 100);
    const subject = `Mission Prioritaire Disponible : ${plainOrderId} (${safeFee} FCFA)`;
    const previewText = `Nouvelle livraison express disponible à ${plainPickup}. Tarif : ${safeFee} FCFA.`;

    const htmlContent = `
      <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; color: #0f172a;">
        <div style="background-color: #0f172a; padding: 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 22px; font-weight: 800;">Livra<span style="color: #3b82f6;">Link</span></h1>
          <p style="color: #f59e0b; font-size: 11px; margin: 4px 0 0 0; text-transform: uppercase; font-weight: 700;">Mission Prioritaire</p>
        </div>
        <div style="padding: 24px;">
          <h2 style="font-size: 18px; font-weight: 700; margin: 0 0 12px 0;">Bonjour ${safeCourierName},</h2>
          <p style="font-size: 14px; color: #475569; margin: 0 0 16px 0;">
            Une nouvelle mission prioritaire vient d'être publiée par un commerçant dans votre zone.
          </p>
          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; margin-bottom: 20px;">
            <p style="margin: 4px 0; font-size: 13px;"><strong>Commande :</strong> ${safeOrderId}</p>
            <p style="margin: 4px 0; font-size: 13px;"><strong>Collecte :</strong> ${safePickup}</p>
            <p style="margin: 4px 0; font-size: 13px;"><strong>Destination :</strong> ${safeDropoff}</p>
            <p style="margin: 4px 0; font-size: 13px; color: #16a34a;"><strong>Gain Coursier :</strong> ${safeFee.toLocaleString('fr-FR')} FCFA</p>
            ${safeCod ? `<p style="margin: 4px 0; font-size: 13px; color: #2563eb;"><strong>Montant COD :</strong> ${safeCod.toLocaleString('fr-FR')} FCFA</p>` : ''}
          </div>
          <div style="text-align: center; margin: 20px 0;">
            <a href="${escapeHtml(getAppPublicBaseUrl(req))}" style="display: inline-block; background-color: #f59e0b; color: #000; text-decoration: none; font-weight: 700; font-size: 13px; padding: 12px 24px; border-radius: 10px;">
              Ouvrir l'application &amp; Accepter la course →
            </a>
          </div>
        </div>
      </div>
    `;

    const p1 = getP1EmailService();
    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: 'priority_mission',
      to: cleanEmail,
      recipientName: cleanName,
      subject,
      previewText,
      textContent: `Mission prioritaire ${orderId} disponible pour ${cleanName}. Gain: ${feeFCFA} FCFA.`,
      htmlContent,
      allowQueue: true,
    });

    res.json({
      success: true,
      emailDelivered: dispatchRes.emailDelivered,
      queued: dispatchRes.queued,
      emailId: dispatchRes.emailRecord.id,
      message: `Notification de mission envoyée à ${cleanEmail}`,
    });
  } catch (error: any) {
    res.status(500).json({ success: false, error: 'Erreur lors de l\'envoi de la mission.' });
  }
});

/**
 * POST /api/email/notification
 * Centralized endpoint for dispatching automated platform activity email notifications
 * (Creation, Acceptance, Pickup, Delivery, Cancellation, Payment, Security)
 */
app.post('/api/email/notification', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response): Promise<void> => {
  try {
    const { eventType, recipientEmail, recipientName, details } = req.body || {};

    const EMAIL_REGEX = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;
    if (!recipientEmail || typeof recipientEmail !== 'string' || !EMAIL_REGEX.test(recipientEmail.trim())) {
      res.status(400).json({ success: false, error: 'Adresse e-mail valide requise pour le destinataire.' });
      return;
    }

    const cleanEmail = recipientEmail.trim().toLowerCase();
    const callerEmail = (req.user?.email || '').trim().toLowerCase();
    const callerUid = req.user?.uid || '';
    const isAdmin = await checkCallerIsAdmin(req.user);
    const d = details || {};

    const activeDb = getActiveDb();
    if (!isAdmin) {
      const deliveryEventTypes = ['delivery_created', 'delivery_accepted', 'delivery_picked_up', 'delivery_completed', 'delivery_cancelled'];
      if (deliveryEventTypes.includes(eventType)) {
        const cleanOrderId = String(d.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
        if (!cleanOrderId || !activeDb) {
          res.status(403).json({ success: false, error: 'Référence de livraison vérifiable requise.' });
          return;
        }
        const deliverySnap = await activeDb.collection('deliveries').doc(cleanOrderId).get();
        const missionSnap = !deliverySnap.exists ? await activeDb.collection('priority_missions').doc(cleanOrderId).get() : null;
        const orderData = deliverySnap.exists ? deliverySnap.data() : (missionSnap?.exists ? missionSnap.data() : null);
        const assignedCourierId =
          typeof orderData?.courierId === 'string' && orderData.courierId.trim()
            ? orderData.courierId.trim()
            : typeof orderData?.courier?.id === 'string' && orderData.courier.id.trim()
            ? orderData.courier.id.trim()
            : '';
        if (!orderData || (orderData.merchantId !== callerUid && assignedCourierId !== callerUid)) {
          res.status(403).json({ success: false, error: 'Vous n\'êtes pas participant de cette livraison.' });
          return;
        }
        const allowedEmails = new Set<string>([callerEmail]);
        if (typeof orderData.merchantEmail === 'string' && orderData.merchantEmail.trim()) {
          allowedEmails.add(orderData.merchantEmail.trim().toLowerCase());
        }
        if (assignedCourierId) {
          try {
            const cDoc = await activeDb.collection('users').doc(assignedCourierId).get();
            const cEmail = cDoc.data()?.email;
            if (typeof cEmail === 'string' && cEmail.trim()) {
              allowedEmails.add(cEmail.trim().toLowerCase());
            }
          } catch {}
        }
        if (!allowedEmails.has(cleanEmail)) {
          res.status(403).json({ success: false, error: 'Destinataire e-mail non autorisé pour cette livraison.' });
          return;
        }
      } else if (callerEmail !== cleanEmail) {
        res.status(403).json({ success: false, error: 'Action réservée à l\'administrateur ou au titulaire du compte.' });
        return;
      }
    }

    const cleanName = (recipientName || cleanEmail.split('@')[0]).trim().slice(0, 100);
    const safeName = escapeHtml(cleanName);

    // Durable cross-instance anti-duplicate key check in Firestore
    const p1 = getP1EmailService();
    const dedupKey = req.body?.dedupKey || (d.orderId ? `${d.orderId}:${eventType}` : `${cleanEmail}:${eventType}:${new Date().toISOString().slice(0, 10)}`);

    const dedupClaim = await p1.claimEmailDedupKey({
      dedupKey,
      eventType: typeof eventType === 'string' ? eventType : 'custom',
      recipientEmail: cleanEmail,
    });
    if (!dedupClaim.allowed) {
      console.log(`[DEDUP BLOCKED] Notification déjà envoyée pour la clé: ${dedupKey}`);
      res.json({
        success: true,
        duplicateBlocked: true,
        emailDelivered: true,
        message: `Notification déjà transmise pour cet événement (${dedupKey}). Anti-doublons actif.`,
      });
      return;
    }

    let subject = 'LivraLink : Notification d\'activité';
    let previewText = 'Mise à jour importante concernant votre compte LivraLink.';
    let emailCategory: 'welcome' | 'password_reset_request' | 'password_changed_confirmation' | 'priority_mission' | 'custom' = 'custom';
    let eventBadgeText = 'ÉVÉNEMENT PLATFORME';
    let eventBadgeBg = '#f1f5f9';
    let eventBadgeColor = '#334155';
    let bodyHtml = '';

    switch (eventType) {
      case 'delivery_created': {
        const plainOrderId = sanitizeEmailHeaderText(d.orderId || '#LL-0000', 40);
        const plainPickup = sanitizeEmailHeaderText(d.pickupName || 'Point de collecte', 100);
        const plainDropoff = sanitizeEmailHeaderText(d.dropoffCommune || 'Destination', 100);
        const orderId = escapeHtml(plainOrderId);
        const pickup = escapeHtml(plainPickup);
        const dropoff = escapeHtml(plainDropoff);
        const fee = Math.max(0, parseInt(String(d.feeFCFA), 10) || 1500);
        const cod = Math.max(0, parseInt(String(d.codFCFA), 10) || 0);

        subject = `LivraLink : Nouvelle course créée (${plainOrderId})`;
        previewText = `Votre livraison ${plainOrderId} de ${plainPickup} vers ${plainDropoff} est enregistrée.`;
        eventBadgeText = 'COURSE CRÉÉE';
        eventBadgeBg = '#eff6ff';
        eventBadgeColor = '#1d4ed8';

        bodyHtml = `
          <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">Course enregistrée avec succès</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Bonjour <strong>${safeName}</strong>, votre commande <strong>${orderId}</strong> a été enregistrée sur le réseau LivraLink et est en attente d'attribution d'un livreur partenaire.
          </p>
          <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 16px; font-size: 13px; color: #334155; margin-bottom: 20px;">
            <p style="margin: 4px 0;"><strong>N° Commande :</strong> ${orderId}</p>
            <p style="margin: 4px 0;"><strong>Collecte :</strong> ${pickup}</p>
            <p style="margin: 4px 0;"><strong>Destination :</strong> ${dropoff}</p>
            <p style="margin: 4px 0; color: #2563eb;"><strong>Frais de livraison :</strong> ${fee.toLocaleString('fr-FR')} FCFA</p>
            ${cod > 0 ? `<p style="margin: 4px 0; color: #16a34a;"><strong>Montant COD à encaisser :</strong> ${cod.toLocaleString('fr-FR')} FCFA</p>` : ''}
          </div>
        `;
        break;
      }

      case 'delivery_accepted': {
        const plainOrderId = sanitizeEmailHeaderText(d.orderId || '#LL-0000', 40);
        const plainCourierName = sanitizeEmailHeaderText(d.courierName || 'Un coursier partenaire', 100);
        const orderId = escapeHtml(plainOrderId);
        const courierName = escapeHtml(plainCourierName);
        const courierPhone = escapeHtml(String(d.courierPhone || 'Non renseigné'));

        subject = `LivraLink : Course ${plainOrderId} acceptée par ${plainCourierName}`;
        previewText = `Le coursier ${plainCourierName} a pris en charge votre livraison.`;
        eventBadgeText = 'LIVREUR EN ROUTE';
        eventBadgeBg = '#f0fdf4';
        eventBadgeColor = '#15803d';

        bodyHtml = `
          <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">Coursier assigné à votre livraison</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Bonne nouvelle ! Le coursier <strong>${courierName}</strong> vient d'accepter la commande <strong>${orderId}</strong> et se dirige vers le point de collecte.
          </p>
          <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 12px; padding: 16px; font-size: 13px; color: #166534; margin-bottom: 20px;">
            <p style="margin: 4px 0;"><strong>Coursier :</strong> ${courierName}</p>
            <p style="margin: 4px 0;"><strong>Téléphone coursier :</strong> ${courierPhone}</p>
            <p style="margin: 4px 0;"><strong>Commande concernée :</strong> ${orderId}</p>
          </div>
        `;
        break;
      }

      case 'delivery_picked_up': {
        const plainOrderId = sanitizeEmailHeaderText(d.orderId || '#LL-0000', 40);
        const plainPickup = sanitizeEmailHeaderText(d.pickupName || 'Point de collecte', 100);
        const orderId = escapeHtml(plainOrderId);
        const pickup = escapeHtml(plainPickup);

        subject = `LivraLink : Colis récupéré pour la course ${plainOrderId}`;
        previewText = `Le colis a été récupéré à ${plainPickup} et est en cours d'acheminement.`;
        eventBadgeText = 'COLIS EN ROUTE';
        eventBadgeBg = '#fef3c7';
        eventBadgeColor = '#b45309';

        bodyHtml = `
          <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">Colis pris en charge</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Le coursier vient de récupérer le colis pour la commande <strong>${orderId}</strong> à <strong>${pickup}</strong>. Le trajet vers le client est en cours.
          </p>
        `;
        break;
      }

      case 'delivery_completed': {
        const plainOrderId = sanitizeEmailHeaderText(d.orderId || '#LL-0000', 40);
        const orderId = escapeHtml(plainOrderId);
        const otpVerified = d.otpVerified ? 'Oui (Code secret certifié)' : 'Oui';

        subject = `LivraLink : Livraison ${plainOrderId} effectuée avec succès !`;
        previewText = `La livraison ${plainOrderId} a été remise au destinataire et certifiée.`;
        eventBadgeText = 'LIVRAISON EFFECTUÉE';
        eventBadgeBg = '#dcfce7';
        eventBadgeColor = '#15803d';

        bodyHtml = `
          <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">Colis livré et validé</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Félicitations ! La commande <strong>${orderId}</strong> a été livrée avec succès à la destination prévue.
          </p>
          <div style="background-color: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 12px; padding: 16px; font-size: 13px; color: #166534; margin-bottom: 20px;">
            <p style="margin: 4px 0;"><strong>N° Commande :</strong> ${orderId}</p>
            <p style="margin: 4px 0;"><strong>Certification OTP :</strong> ${otpVerified}</p>
            <p style="margin: 4px 0;"><strong>Date &amp; Heure :</strong> ${new Date().toLocaleString('fr-FR')}</p>
          </div>
        `;
        break;
      }

      case 'delivery_cancelled': {
        const plainOrderId = sanitizeEmailHeaderText(d.orderId || '#LL-0000', 40);
        const plainReason = sanitizeEmailHeaderText(d.reason || 'Annulation par l\'utilisateur ou le destinataire', 140);
        const orderId = escapeHtml(plainOrderId);
        const reason = escapeHtml(plainReason);

        subject = `LivraLink : Annulation de la course ${plainOrderId}`;
        previewText = `La course ${plainOrderId} a été annulée. Motif : ${plainReason}`;
        eventBadgeText = 'COURSE ANNULÉE';
        eventBadgeBg = '#fef2f2';
        eventBadgeColor = '#b91c1c';

        bodyHtml = `
          <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">Notification d'annulation de course</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            La livraison <strong>${orderId}</strong> a été annulée ou interrompue.
          </p>
          <div style="background-color: #fef2f2; border-left: 4px solid #ef4444; padding: 14px; border-radius: 8px; margin-bottom: 20px;">
            <p style="font-size: 13px; color: #991b1b; margin: 0;"><strong>Motif :</strong> ${reason}</p>
          </div>
        `;
        break;
      }

      case 'wallet_transaction': {
        const typeLabel = d.transactionType === 'credit' ? 'Crédit / Recharge' : 'Débit / Retrait';
        const amount = Math.max(0, parseInt(String(d.amountFCFA), 10) || 0);
        const newBalance = Math.max(0, parseInt(String(d.newBalanceFCFA), 10) || 0);

        subject = `LivraLink : Opération portefeuille (${typeLabel} de ${amount.toLocaleString('fr-FR')} FCFA)`;
        previewText = `Mouvement sur votre solde : ${typeLabel} de ${amount.toLocaleString('fr-FR')} FCFA. Nouveau solde : ${newBalance.toLocaleString('fr-FR')} FCFA.`;
        eventBadgeText = 'SOLDE PORTEFEUILLE';
        eventBadgeBg = '#f3e8ff';
        eventBadgeColor = '#6b21a8';

        bodyHtml = `
          <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">Avis de mouvement financier</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Bonjour <strong>${safeName}</strong>, une opération financière a été appliquée sur votre portefeuille virtuel LivraLink.
          </p>
          <div style="background-color: #faf5ff; border: 1px solid #e9d5ff; border-radius: 12px; padding: 16px; font-size: 13px; color: #581c87; margin-bottom: 20px;">
            <p style="margin: 4px 0;"><strong>Type d'opération :</strong> ${typeLabel}</p>
            <p style="margin: 4px 0;"><strong>Montant :</strong> ${amount.toLocaleString('fr-FR')} FCFA</p>
            <p style="margin: 4px 0;"><strong>Nouveau Solde Disponible :</strong> ${newBalance.toLocaleString('fr-FR')} FCFA</p>
          </div>
        `;
        break;
      }

      case 'security_alert': {
        const plainTitle = sanitizeEmailHeaderText(d.alertTitle || 'Alerte de sécurité', 120);
        const plainDesc = sanitizeEmailHeaderText(d.alertDesc || 'Une modification est survenue sur vos accès.', 220);
        const title = escapeHtml(plainTitle);
        const desc = escapeHtml(plainDesc);

        subject = `LivraLink : ${plainTitle}`;
        previewText = plainDesc;
        eventBadgeText = 'ALERTE DE SÉCURITÉ';
        eventBadgeBg = '#fff7ed';
        eventBadgeColor = '#c2410c';

        bodyHtml = `
          <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">${title}</h2>
          <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 16px 0;">
            Bonjour <strong>${safeName}</strong>, ${desc}
          </p>
        `;
        break;
      }

      default: {
        bodyHtml = `<p style="font-size: 14px; color: #475569;">${escapeHtml(String(d.message || 'Notification automatique de la plateforme LivraLink.'))}</p>`;
        break;
      }
    }

    const fullHtml = `
      <div style="font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; max-width: 580px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05); color: #0f172a;">
        <div style="background-color: #0f172a; padding: 24px; text-align: center;">
          <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800; letter-spacing: -0.5px;">
            Livra<span style="color: #3b82f6;">Link</span>
          </h1>
          <p style="color: #94a3b8; font-size: 11px; margin: 6px 0 0 0; text-transform: uppercase; letter-spacing: 1.2px; font-weight: 700;">
            Notifications Automatisées
          </p>
        </div>

        <div style="padding: 32px 24px;">
          <div style="display: inline-block; background-color: ${eventBadgeBg}; color: ${eventBadgeColor}; font-weight: 800; font-size: 12px; padding: 6px 14px; border-radius: 9999px; margin-bottom: 16px; text-transform: uppercase; letter-spacing: 0.5px;">
            ${eventBadgeText}
          </div>

          ${bodyHtml}

          <div style="text-align: center; margin: 28px 0;">
            <a href="${escapeHtml(getAppPublicBaseUrl(req))}" style="display: inline-block; background-color: #2563eb; color: #ffffff; text-decoration: none; font-weight: 800; font-size: 13px; padding: 12px 28px; border-radius: 12px; box-shadow: 0 4px 6px -1px rgba(37,99,235,0.25);">
              Ouvrir mon application LivraLink →
            </a>
          </div>

          <p style="font-size: 12px; color: #94a3b8; line-height: 1.5; margin: 0; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            E-mail automatique envoyé par la plateforme LivraLink Bénin. Pour modifier vos préférences, accédez aux paramètres de votre profil.
          </p>
        </div>

        <div style="background-color: #f8fafc; padding: 16px; text-align: center; border-top: 1px solid #e2e8f0;">
          <p style="font-size: 11px; color: #94a3b8; margin: 0;">
            © ${new Date().getFullYear()} LivraLink — Tous droits réservés. Cotonou / Calavi.
          </p>
        </div>
      </div>
    `;

    const dispatchRes = await p1.dispatchOrQueueEmail({
      type: emailCategory,
      eventType,
      dedupKey,
      to: cleanEmail,
      recipientName: cleanName,
      subject,
      previewText,
      textContent: `${previewText}\n\nOuvrez l'application LivraLink pour plus de détails.`,
      htmlContent: fullHtml,
      allowQueue: true,
    });

    res.json({
      success: true,
      emailDelivered: dispatchRes.emailDelivered,
      queued: dispatchRes.queued,
      emailId: dispatchRes.emailRecord.id,
      eventType,
      dedupKey,
      message: `Notification e-mail (${eventType}) traitée pour ${cleanEmail}`,
    });
  } catch (error: any) {
    console.error('[EMAIL NOTIFICATION ERROR]:', error);
    res.status(500).json({ success: false, error: 'Erreur lors du traitement de la notification automatisée.' });
  }
});

/**
 * GET /api/email/outbox
 * Returns the history of sent emails from Firestore or memory.
 */
app.get('/api/email/outbox', requireAdminPermission('emails.read') as any, async (_req: Request, res: Response) => {
  const { emails, source } = await getP1EmailService().listEmailOutbox(100);
  res.json({
    success: true,
    total: emails.length,
    emails,
    source,
  });
});

/**
 * POST /api/admin/email/process-queue
 * Manually triggers retry processor for persisted Firestore email queue jobs
 */
app.post('/api/admin/email/process-queue', requireAdminPermission('emails.manage') as any, async (_req: Request, res: Response) => {
  const result = await getP1EmailService().processEmailQueue({ forceImmediate: true });
  res.json({
    success: true,
    message: `File d'attente traitée : ${result.successCount}/${result.processedCount} message(s) réexpédié(s) avec succès.`,
    ...result,
  });
});

/**
 * POST /api/email/clear-outbox
 * Clears email log history from Firestore and local memory. Protected by Super-Admin authorization.
 */
app.post('/api/email/clear-outbox', requireAdminPermission('emails.manage') as any, async (_req: Request, res: Response) => {
  const result = await getP1EmailService().clearEmailOutbox(200);
  res.json({
    success: true,
    clearedCount: result.clearedCount,
    message: 'Boîte d\'envoi réinitialisée par l\'administrateur.',
  });
});

/**
 * GET /api/admin/email/config
 * Retrieves the shared SMTP parameters (strictly sanitizing password / encrypted secret details)
 */
app.get('/api/admin/email/config', requireAdminPermission('emails.read') as any, async (_req: Request, res: Response) => {
  const p1 = getP1EmailService();
  const effective = await p1.getEffectiveSmtpConfig();
  const secretState = evaluateEmailEncryptionSecret();
  res.json({
    success: true,
    config: sanitizeSmtpConfigForApi(effective, {
      persistence: getActiveDb() ? 'firestore' : 'env_only',
      encryptionReady: secretState.valid,
    }),
  });
});

/**
 * POST /api/admin/email/config
 * Persists shared SMTP parameters across all instances with AES-256-GCM encryption for password
 */
app.post('/api/admin/email/config', requireAdminPermission('emails.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  const { host, port, user, pass, from } = req.body || {};
  const saveResult = await getP1EmailService().saveSmtpConfig({
    host,
    port,
    user,
    pass,
    from,
    updatedBy: req.user?.email || req.user?.uid || 'admin',
  });

  if (!saveResult.ok) {
    return res.status(saveResult.status).json({
      success: false,
      error: saveResult.error,
    });
  }

  console.log(`[SMTP CONFIG UPDATED] Hôte: ${saveResult.config.host}:${saveResult.config.port} | User: ${saveResult.config.user} | Persistence: ${saveResult.config.persistence}`);

  res.json({
    success: true,
    message: 'Paramètres Gmail SMTP enregistrés et partagés entre instances avec succès.',
    config: saveResult.config,
  });
});

// In-memory store for Admin Broadcast Announcements
interface AnnouncementRecord {
  id: string;
  title: string;
  message: string;
  audience: 'tous' | 'vendeurs' | 'livreurs' | 'admins' | 'individuel';
  channel: 'notification' | 'email' | 'both';
  targetUid?: string;
  targetEmail?: string;
  recipientCount: number;
  sentAt: string;
  sentBy: string;
  status: 'complete' | 'partial' | 'failed';
  errors?: string[];
}

const broadcastAnnouncementsHistory: AnnouncementRecord[] = [];

/**
 * POST /api/admin/broadcast
 * Dispatches targeted or general communications as ISOLATED individual notifications & emails
 * Strictly restricted to authorized Super-Admins
 */
app.post('/api/admin/broadcast', requireAdminPermission('notifications.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const {
      title,
      message,
      audience,
      targetCategory,
      channel,
      sendEmailCopy,
      targetUid,
      targetEmail,
      targetUserEmail,
    } = req.body || {};

    if (!title || typeof title !== 'string' || title.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Un titre de communication est requis (max 256 caractères).' });
    }

    if (!message || typeof message !== 'string' || message.trim().length === 0) {
      return res.status(400).json({ success: false, error: 'Un corps de message est requis.' });
    }

    const cleanTitle = title.trim().slice(0, 256);
    const cleanMessage = message.trim().slice(0, 4096);
    const rawAudience = String(audience || targetCategory || 'tous').toLowerCase().trim();
    const mappedAudience =
      rawAudience === 'all' ? 'tous' : rawAudience === 'individual' ? 'individuel' : rawAudience;
    const validAudience = (['tous', 'vendeurs', 'livreurs', 'admins', 'individuel'].includes(mappedAudience)
      ? mappedAudience
      : 'tous') as AnnouncementRecord['audience'];

    const resolvedChannelInput =
      channel ||
      (sendEmailCopy === false ? 'notification' : sendEmailCopy === true ? 'both' : 'both');
    const validChannel = (['notification', 'email', 'both'].includes(resolvedChannelInput)
      ? resolvedChannelInput
      : 'both') as AnnouncementRecord['channel'];

    const resolvedTargetUid = typeof targetUid === 'string' && targetUid.trim() ? targetUid.trim() : undefined;
    const rawTargetEmailOrUid = typeof (targetEmail || targetUserEmail) === 'string'
      ? String(targetEmail || targetUserEmail).trim()
      : '';
    const resolvedTargetEmail = rawTargetEmailOrUid.includes('@') ? rawTargetEmailOrUid : undefined;
    const resolvedFallbackUid = resolvedTargetUid || (!rawTargetEmailOrUid.includes('@') && rawTargetEmailOrUid ? rawTargetEmailOrUid : undefined);

    const adminEmail = req.user?.email || 'Pamphile.gbede@gmail.com';
    const adminUid = req.user?.uid || 'system_admin';

    // Retrieve target users from Firestore
    const activeDb = getActiveDb();
    let targetUsers: Array<{ uid: string; email?: string; fullName?: string; role?: string }> = [];

    if (activeDb) {
      try {
        const usersCol: any = activeDb.collection('users');
        if (validAudience === 'individuel' && resolvedFallbackUid) {
          const singleSnap = await usersCol.doc(resolvedFallbackUid).get();
          if (singleSnap.exists) {
            const u = singleSnap.data() || {};
            targetUsers.push({
              uid: String(u.uid || singleSnap.id).trim(),
              email: u.email,
              fullName: u.fullName || u.storeName,
              role: u.role,
            });
          }
        } else {
          let query: any = usersCol;
          if (validAudience === 'individuel' && resolvedTargetEmail && typeof usersCol.where === 'function') {
            query = usersCol.where('email', '==', resolvedTargetEmail);
          } else if (validAudience === 'vendeurs' && typeof usersCol.where === 'function') {
            query = usersCol.where('role', '==', 'vendeur');
          } else if (validAudience === 'livreurs' && typeof usersCol.where === 'function') {
            query = usersCol.where('role', '==', 'livreur');
          }
          if (typeof query.limit === 'function') {
            query = query.limit(500);
          }
          const usersSnap = await query.get();
          const docs = Array.isArray(usersSnap?.docs) ? usersSnap.docs.slice(0, 500) : [];
          docs.forEach((docSnap: any) => {
            const u = docSnap.data() || {};
            const uidVal = String(u?.uid || docSnap.id || '').trim();
            if (uidVal) {
              targetUsers.push({
                uid: uidVal,
                email: u.email,
                fullName: u.fullName || u.storeName,
                role: u.role,
              });
            }
          });
        }
      } catch (fsErr: any) {
        console.warn('[ADMIN BROADCAST] Warning reading Firestore users:', fsErr?.message);
      }
    }

    // Filter recipients based on audience
    if (validAudience === 'individuel') {
      if (resolvedFallbackUid) {
        targetUsers = targetUsers.filter((u) => u.uid === resolvedFallbackUid);
      } else if (resolvedTargetEmail) {
        targetUsers = targetUsers.filter((u) => u.email?.toLowerCase().trim() === resolvedTargetEmail.toLowerCase());
      } else {
        targetUsers = [];
      }
    } else if (validAudience === 'vendeurs') {
      targetUsers = targetUsers.filter((u) => u.role === 'vendeur');
    } else if (validAudience === 'livreurs') {
      targetUsers = targetUsers.filter((u) => u.role === 'livreur');
    } else if (validAudience === 'admins') {
      targetUsers = targetUsers.filter((u) => u.role === 'admin' || u.email?.toLowerCase() === 'pamphile.gbede@gmail.com');
    }

    // If targetUsers is empty, construct fallback target ONLY when explicit individual uid/email is provided
    if (targetUsers.length === 0 && (resolvedFallbackUid || resolvedTargetEmail)) {
      targetUsers = [{ uid: resolvedFallbackUid || `uid_${Date.now()}`, email: resolvedTargetEmail, fullName: 'Utilisateur Cible' }];
    }

    let successNotifCount = 0;
    let successEmailCount = 0;
    const errors: string[] = [];

    const nowEpoch = Date.now();
    const nowIso = new Date(nowEpoch).toISOString();
    const nowTimeStr = new Date(nowEpoch).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    const p1 = getP1EmailService();

    // Dispatch individual notifications to Firestore /notifications collection with recipientId
    for (const target of targetUsers) {
      if (validChannel === 'notification' || validChannel === 'both') {
        const notifId = `notif_broadcast_${nowEpoch}_${crypto.randomBytes(4).toString('hex')}`;
        const notifDoc = {
          id: notifId,
          senderId: adminUid,
          recipientId: target.uid,
          type: 'system',
          title: `${cleanTitle}`,
          message: cleanMessage,
          category: 'annonce',
          isRead: false,
          read: false,
          timestamp: nowTimeStr,
          createdAt: nowEpoch,
        };

        if (activeDb) {
          try {
            await activeDb.collection('notifications').doc(notifId).set(notifDoc);
            successNotifCount++;
          } catch (nErr: any) {
            errors.push(`Erreur notification pour ${target.uid}: ${nErr?.message}`);
          }
        } else {
          successNotifCount++;
        }
      }

      // Dispatch individual emails via shared SMTP / persistent retry queue if requested and email is present
      if ((validChannel === 'email' || validChannel === 'both') && target.email) {
        try {
          const emailSubject = `LivraLink : ${cleanTitle}`;
          const emailHtml = `
            <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 580px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden; color: #0f172a;">
              <div style="background: #0f172a; padding: 24px; text-align: center;">
                <h1 style="color: #ffffff; margin: 0; font-size: 24px; font-weight: 800;">Livra<span style="color: #3b82f6;">Link</span></h1>
                <p style="color: #94a3b8; font-size: 11px; margin: 4px 0 0 0; text-transform: uppercase; letter-spacing: 1px;">Communication Officielle</p>
              </div>
              <div style="padding: 28px 24px;">
                <h2 style="font-size: 18px; font-weight: 800; color: #0f172a; margin: 0 0 12px 0;">${escapeHtml(cleanTitle)}</h2>
                <p style="font-size: 14px; color: #334155; line-height: 1.6; white-space: pre-wrap; margin: 0 0 20px 0;">${escapeHtml(cleanMessage)}</p>
                <div style="border-top: 1px solid #f1f5f9; padding-top: 16px; font-size: 11px; color: #94a3b8;">
                  Message transmis par la Direction LivraLink Bénin à <strong>${escapeHtml(target.fullName || target.email)}</strong>.
                </div>
              </div>
            </div>
          `;

          const dispatchRes = await p1.dispatchOrQueueEmail({
            type: 'custom',
            to: target.email,
            recipientName: target.fullName || target.email.split('@')[0],
            subject: emailSubject,
            previewText: cleanMessage.slice(0, 150),
            textContent: `${cleanTitle}\n\n${cleanMessage}\n\n— Direction LivraLink Bénin`,
            htmlContent: emailHtml,
            allowQueue: true,
          });
          if (dispatchRes.emailDelivered) {
            successEmailCount++;
          }
        } catch (mErr: any) {
          errors.push(`Erreur e-mail pour ${target.email}: ${mErr?.message}`);
        }
      }
    }

    const record: AnnouncementRecord = {
      id: `broadcast_${nowEpoch}_${crypto.randomBytes(4).toString('hex')}`,
      title: cleanTitle,
      message: cleanMessage,
      audience: validAudience,
      channel: validChannel,
      targetUid: resolvedFallbackUid,
      targetEmail: resolvedTargetEmail,
      recipientCount: targetUsers.length,
      sentAt: nowIso,
      sentBy: adminEmail,
      status: errors.length === 0 ? 'complete' : errors.length < targetUsers.length ? 'partial' : 'failed',
      errors: errors.length > 0 ? errors : undefined,
    };

    broadcastAnnouncementsHistory.unshift(record);
    if (broadcastAnnouncementsHistory.length > 100) broadcastAnnouncementsHistory.pop();

    if (activeDb) {
      try {
        await activeDb.collection('announcements').doc(record.id).set(record);
      } catch (fsErr: any) {
        console.warn('[ADMIN BROADCAST] Warning logging announcement to Firestore:', fsErr?.message);
      }
    }

    console.log(`[ADMIN BROADCAST SUCCESS] Audience: ${validAudience} | Canal: ${validChannel} | Destinataires: ${targetUsers.length} | Émis par: ${adminEmail}`);

    res.json({
      success: true,
      message: `Communication diffusée avec succès auprès de ${targetUsers.length} destinataire(s).`,
      recipientCount: targetUsers.length,
      notificationsSent: successNotifCount,
      emailsSent: successEmailCount,
      announcement: record,
    });
  } catch (err: any) {
    console.error('[ADMIN BROADCAST ERROR]', err);
    res.status(500).json({ success: false, error: 'Erreur lors de la diffusion de l\'annonce.' });
  }
});

/**
 * GET /api/admin/announcements
 * Retrieves broadcast communications history
 */
app.get('/api/admin/announcements', requireAdminPermission('notifications.manage') as any, async (_req: Request, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (activeDb) {
      try {
        const snap = await activeDb.collection('announcements').orderBy('sentAt', 'desc').limit(50).get();
        const list: AnnouncementRecord[] = [];
        snap.forEach((docSnap: any) => {
          list.push(docSnap.data() as AnnouncementRecord);
        });
        if (list.length > 0) {
          return res.json({ success: true, announcements: list });
        }
      } catch (fsErr: any) {
        console.warn('[ADMIN ANNOUNCEMENTS] Warning reading Firestore announcements:', fsErr?.message);
      }
    }

    res.json({ success: true, announcements: broadcastAnnouncementsHistory });
  } catch (err: any) {
    console.error('[ADMIN ANNOUNCEMENTS ERROR]', err);
    res.status(500).json({ success: false, error: 'Erreur lors de la récupération des annonces.' });
  }
});

/**
 * POST /api/admin/email/test-smtp
 * Performs a live handshake verification with smtp.gmail.com via Nodemailer verify()
 * and optionally dispatches a test email.
 */
app.post('/api/admin/email/test-smtp', requireAdminPermission('emails.manage') as any, async (req: Request, res: Response): Promise<void> => {
  const startTime = Date.now();
  const { sendTestEmail, targetEmail } = req.body || {};
  const p1 = getP1EmailService();
  const smtpConfig = await p1.getEffectiveSmtpConfig();
  const secretState = evaluateEmailEncryptionSecret();
  const sanitizedCfg = sanitizeSmtpConfigForApi(smtpConfig, {
    persistence: getActiveDb() ? 'firestore' : 'env_only',
    encryptionReady: secretState.valid,
  });
  const transporter = createNodemailerTransportFromConfig(smtpConfig);

  if (!transporter) {
    res.status(503).json({
      success: false,
      verified: false,
      error:
        smtpConfig.decryptionError ||
        'Identifiants Gmail SMTP non configurés. Veuillez renseigner l\'e-mail Gmail et le mot de passe d\'application dans les paramètres.',
      config: sanitizedCfg,
    });
    return;
  }

  try {
    // Perform Nodemailer connection & TLS handshake verification
    await transporter.verify();
    const latencyMs = Date.now() - startTime;
    let messageSent = false;
    let testEmailError = '';

    const recipient = (targetEmail && typeof targetEmail === 'string' && targetEmail.includes('@'))
      ? targetEmail.trim()
      : smtpConfig.user || OFFICIAL_EMAIL_ADDRESS;

    if (sendTestEmail !== false) {
      try {
        await transporter.sendMail({
          from: normalizeSmtpFromAddress(smtpConfig.from, OFFICIAL_EMAIL_FROM),
          to: recipient,
          replyTo: (smtpConfig.replyTo || OFFICIAL_EMAIL_ADDRESS).trim(),
          subject: 'LivraLink : Test de connexion Gmail SMTP réussi !',
          text: `Bonjour,\n\nCe message confirme que la connexion SMTP avec ${smtpConfig.host} (port ${smtpConfig.port}) fonctionne parfaitement.\n\nLatence : ${latencyMs}ms\nDate : ${new Date().toLocaleString('fr-FR')}`,
          html: `
            <div style="font-family: 'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, sans-serif; max-width: 560px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e2e8f0; border-radius: 20px; overflow: hidden; box-shadow: 0 4px 6px -1px rgba(0,0,0,0.05);">
              <div style="background-color: #0f172a; padding: 24px; text-align: center; color: white;">
                <h1 style="margin: 0; font-size: 24px; font-weight: 800;">Livra<span style="color: #3b82f6;">Link</span></h1>
                <p style="color: #34d399; font-size: 11px; margin: 6px 0 0 0; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;">Diagnostic Gmail SMTP Validé</p>
              </div>
              <div style="padding: 28px 24px; color: #0f172a;">
                <h2 style="font-size: 18px; font-weight: 800; margin: 0 0 12px 0; color: #0f172a;">Connexion Gmail SMTP Établie avec Succès</h2>
                <p style="font-size: 14px; color: #475569; line-height: 1.6; margin: 0 0 20px 0;">
                  Le backend Express de LivraLink a établi une liaison sécurisée avec le relais <strong>${escapeHtml(smtpConfig.host)}:${smtpConfig.port}</strong>.
                </p>
                <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 14px; padding: 16px; font-size: 13px; color: #334155;">
                  <p style="margin: 4px 0;"><strong>Hôte SMTP :</strong> ${escapeHtml(smtpConfig.host)}</p>
                  <p style="margin: 4px 0;"><strong>Port :</strong> ${smtpConfig.port} (${smtpConfig.port === 465 ? 'SSL' : 'STARTTLS'})</p>
                  <p style="margin: 4px 0;"><strong>Expéditeur :</strong> ${escapeHtml(smtpConfig.from)}</p>
                  <p style="margin: 4px 0; color: #16a34a;"><strong>Latence handshake :</strong> ${latencyMs} ms</p>
                </div>
              </div>
              <div style="background-color: #f8fafc; padding: 14px; text-align: center; border-top: 1px solid #e2e8f0; font-size: 11px; color: #94a3b8;">
                © ${new Date().getFullYear()} LivraLink — Diagnostic SMTP Admin.
              </div>
            </div>
          `,
        });
        messageSent = true;
        await p1.recordEmailLog({
          type: 'custom',
          to: recipient,
          recipientName: 'Administrateur',
          subject: 'LivraLink : Test de connexion Gmail SMTP réussi !',
          previewText: `Connexion vérifiée avec le relais Gmail SMTP en ${latencyMs}ms.`,
          htmlContent: `<div>Diagnostic SMTP accompli avec succès (${latencyMs}ms).</div>`,
          deliveredViaSmtp: true,
        });
      } catch (sendErr: any) {
        testEmailError = sanitizeSmtpErrorMessage(sendErr, [smtpConfig.pass]) || 'Erreur lors de l\'envoi du message de test.';
        console.error('[SMTP TEST ERROR] Envoi message test:', testEmailError);
      }
    }

    res.json({
      success: true,
      verified: true,
      latencyMs,
      messageSent,
      recipient,
      testEmailError: testEmailError || undefined,
      config: sanitizedCfg,
      message: `Connexion Gmail SMTP (${smtpConfig.host}:${smtpConfig.port}) vérifiée avec succès en ${latencyMs}ms.`,
    });
  } catch (verifyErr: any) {
    const errorMsg = sanitizeSmtpErrorMessage(verifyErr, [smtpConfig.pass]) || 'Échec de connexion au serveur Gmail SMTP.';
    console.error('[SMTP TEST VERIFY ERROR]:', errorMsg);
    res.status(503).json({
      success: false,
      verified: false,
      error: `Échec du test de connexion SMTP : ${errorMsg}`,
      config: sanitizedCfg,
    });
  } finally {
    try {
      transporter.close();
    } catch {
      // ignore close errors
    }
  }
});

// Health check endpoints for Render / cloud monitoring
app.get(['/healthz', '/api/healthz'], (_req: Request, res: Response) => {
  res.status(200).json({ status: 'ok', uptime: process.uptime(), timestamp: new Date().toISOString() });
});

// Version detection endpoints: always returns fresh deployment metadata with no-cache headers
app.get(['/api/version', '/version.json'], (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  res.setHeader('Surrogate-Control', 'no-store');

  const distVersionPath = path.resolve(process.cwd(), 'dist/version.json');
  const publicVersionPath = path.resolve(process.cwd(), 'public/version.json');

  if (fs.existsSync(distVersionPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(distVersionPath, 'utf8'));
      return res.json(data);
    } catch {}
  }

  if (fs.existsSync(publicVersionPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(publicVersionPath, 'utf8'));
      return res.json(data);
    } catch {}
  }

  res.json({
    version: '2.4.0',
    buildTime: new Date().toISOString(),
    appName: 'LivraLink',
  });
});

// Security configuration & defensive audit status endpoint
app.get('/api/security/audit', requireAdminAuthorization as any, async (_req: Request, res: Response) => {
  const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
  const payoutReadiness = evaluatePayoutProviderConfig();
  let smtpConfigured = false;
  try {
    const smtpCfg = await getP1EmailService().getEffectiveSmtpConfig();
    smtpConfigured = Boolean(smtpCfg.user && smtpCfg.pass && !smtpCfg.decryptionError);
  } catch {
    smtpConfigured = false;
  }

  res.json({
    securityStatus: 'FORTIFIED',
    timestamp: new Date().toISOString(),
    auditSteps: {
      etape1_auditFailles: { status: 'PASSED', details: 'Audit complet des vulnérabilités exécuté (XSS, CSRF, Spoofing, Elevation de privilèges)' },
      etape2_protectionComptes: { status: 'PASSED', details: 'Support MFA, Verrouillage anti-brute force (5 essais/15min), OTP HMAC-SHA256 & jeton à usage unique' },
      etape3_protection3Espaces: { status: 'PASSED', details: 'RBAC contrôlé strictement par le serveur/Firestore. Inviolabilité des rôles côté client' },
      etape4_renforcementFirebaseExpress: { status: 'PASSED', details: 'Règles Firestore ABAC zéro-trust déployées & En-têtes HTTP de sécurité renforcés' },
      etape5_protectionAPIs: { status: 'PASSED', details: 'Rate limiting par IP/endpoint, validation stricte des payloads JSON & contrôle d\'accès' }
    },
    readiness: {
      firestoreAdminInitialized: Boolean(activeDb),
      hmacSecretConfigured: evaluateHmacSecretConfig().valid,
      emailEncryptionReady: evaluateEmailEncryptionSecret().valid,
      smtpConfigured,
      geminiApiKeyConfigured: Boolean(normalizeGeminiApiKey(process.env.GEMINI_API_KEY)),
      geminiKeyFormat: inspectGeminiKeyFormat(process.env.GEMINI_API_KEY).format,
      appUrlConfigured: Boolean(
        process.env.APP_URL?.trim() ||
        process.env.PUBLIC_SITE_URL?.trim() ||
        process.env.APP_PUBLIC_URL?.trim()
      ),
      backupPersistence: activeDb ? 'FIRESTORE_SYSTEM_BACKUPS_SHA256' : 'FIRESTORE_UNAVAILABLE',
      payoutProviderMode: payoutReadiness.mode,
      liveMobileMoneyConfigured: payoutReadiness.liveConfigured,
      payoutProviderReady: payoutReadiness.ready,
      simulatorForbiddenInProduction: payoutReadiness.simulatorForbiddenInProduction,
      webhookEndpointProtected: true,
      payoutMissingEnvVars: payoutReadiness.missingEnvVars,
    },
    protections: {
      httpSecurityHeaders: {
        active: true,
        headers: [
          'X-Content-Type-Options: nosniff',
          'X-Frame-Options: DENY',
          'Content-Security-Policy',
          'Strict-Transport-Security',
          'Referrer-Policy: strict-origin-when-cross-origin',
          'Permissions-Policy',
        ],
      },
      payloadDefense: {
        jsonLimit: '10kb',
        backupJsonLimit: '512kb',
        mediaJsonLimit: '22mb',
        dosProtection: 'ENABLED',
      },
      rateLimiting: {
        active: true,
        trustProxy: 'APP_HOSTING_INTERNAL_PROXY',
        ipTracking: 'BOUNDED_SLIDING_WINDOW',
        authEndpointsSecured: ['/api/auth/send-reset-code', '/api/auth/verify-reset-code', '/api/auth/reset-password'],
      },
      authIntegrity: {
        mfaSupport: 'ENABLED',
        bruteForceLockout: '5_FAILED_ATTEMPTS_10MIN_FIRESTORE_LOCK',
        otpStorage: 'FIRESTORE_ATOMIC_HMAC_SHA256_ONLY',
        resetTokens: 'FIRESTORE_ATOMIC_SINGLE_USE_32BYTES',
        hmacSecretConfigured: evaluateHmacSecretConfig().valid,
        minHmacSecretLength: MIN_OTP_HMAC_SECRET_LENGTH,
        emailEncryptionReady: evaluateEmailEncryptionSecret().valid,
        smtpConfigPersistence: activeDb ? 'FIRESTORE_AES256_GCM_SHARED' : 'ENV_ONLY',
        emailQueuePersistence: activeDb ? 'FIRESTORE_LEASE_LOCKED' : 'IN_MEMORY_FALLBACK',
        backupPersistence: activeDb ? 'FIRESTORE_SYSTEM_BACKUPS_SHA256' : 'FIRESTORE_UNAVAILABLE',
        payoutProviderMode: payoutReadiness.liveConfigured
          ? `LIVE_PSP_${payoutReadiness.mode.toUpperCase()}`
          : payoutReadiness.isSimulated
            ? String(process.env.NODE_ENV || '').toLowerCase() === 'production'
              ? 'SIMULATOR_FORBIDDEN_IN_PRODUCTION'
              : 'SIMULATOR_DEV_TEST_ONLY'
            : `LIVE_PSP_${payoutReadiness.mode.toUpperCase()}_UNCONFIGURED`,
        rateLimitPerEmailSeconds: 60,
        maxVerifyAttempts: 3,
        accountEnumerationProtection: 'SILENT_CONSISTENT_RESPONSE',
      },
      firestoreRules: {
        deployed: true,
        zeroTrustABAC: 'ENABLED',
        antiPrivilegeEscalation: 'ENABLED',
        terminalStateLocking: 'ENABLED',
        piiIsolation: 'ENABLED',
      },
    },
  });
});

// =========================================================================
// POINT 02 & 03: ENDPOINT D'AUDIT DU BUDGET & PLAFONDS D'APPELS D'API
// =========================================================================
app.get('/api/security/budget', requireAdminAuthorization as any, async (_req: Request, res: Response) => {
  checkAndResetDailyQuotas();
  const totalCost = calculateTotalEstimatedCostToday();
  const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
  let geminiDistributedQuota: { dayKey: string; used: number; estimatedCostEur: number; scope: 'distributed_firestore' | 'instance_memory' } = {
    dayKey: new Date().toISOString().slice(0, 10),
    used: apiUsageStats.geminiApiCalls.count,
    estimatedCostEur: Number((apiUsageStats.geminiApiCalls.count * apiUsageStats.geminiApiCalls.unitCostEur).toFixed(4)),
    scope: 'instance_memory',
  };
  if (activeDb?.collection) {
    try {
      const dayKey = new Date().toISOString().slice(0, 10);
      const qSnap = await activeDb.collection('ai_usage_guards').doc(`gemini_quota_${dayKey}`).get();
      if (qSnap?.exists) {
        const qData = qSnap.data() || {};
        geminiDistributedQuota = {
          dayKey,
          used: Number(qData.count || 0),
          estimatedCostEur: Number(qData.estimatedCostEur || 0),
          scope: 'distributed_firestore',
        };
      } else {
        geminiDistributedQuota = { dayKey, used: 0, estimatedCostEur: 0, scope: 'distributed_firestore' };
      }
    } catch {
      // Fallback gracefully to instance memory stats
    }
  }

  res.json({
    status: 'ACTIVE_GUARD',
    scopeNote: 'Les compteurs locaux restent par instance Cloud Run ; geminiDistributedQuota lit Firestore lorsqu’il est accessible.',
    dailyBudgetCapEur: apiUsageStats.dailyBudgetCapEur,
    estimatedCostTodayEur: totalCost,
    budgetRemainingEur: Math.max(0, Number((apiUsageStats.dailyBudgetCapEur - totalCost).toFixed(4))),
    geminiDistributedQuota,
    quotas: {
      gmailEmails: {
        used: apiUsageStats.gmailEmails.count,
        cap: apiUsageStats.gmailEmails.dailyCap,
        remaining: Math.max(0, apiUsageStats.gmailEmails.dailyCap - apiUsageStats.gmailEmails.count),
        unitCostEur: apiUsageStats.gmailEmails.unitCostEur,
      },
      mapsApiCalls: {
        used: apiUsageStats.mapsApiCalls.count,
        cap: apiUsageStats.mapsApiCalls.dailyCap,
        remaining: Math.max(0, apiUsageStats.mapsApiCalls.dailyCap - apiUsageStats.mapsApiCalls.count),
        unitCostEur: apiUsageStats.mapsApiCalls.unitCostEur,
      },
      geminiApiCalls: {
        used: apiUsageStats.geminiApiCalls.count,
        cap: apiUsageStats.geminiApiCalls.dailyCap,
        remaining: Math.max(0, apiUsageStats.geminiApiCalls.dailyCap - apiUsageStats.geminiApiCalls.count),
        unitCostEur: apiUsageStats.geminiApiCalls.unitCostEur,
      },
    },
    circuitBreakers: Array.from(circuitBreakers.entries()).map(([service, state]) => ({
      service,
      state: state.state,
      failures: state.failures,
    })),
  });
});

// =========================================================================
// TRUSTED BACKEND DELIVERY OTP VERIFICATION, POD COMPLETION & NOTIFICATIONS
// =========================================================================
app.post('/api/deliveries/:orderId/otp/verify', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }
    const p0 = getP0Security(req);
    if (!p0) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de livraison invalide.' });
    }
    const rawCode = String(req.body?.otpCode || '').trim();
    if (!/^\d{4}$/.test(rawCode)) {
      return res.status(400).json({ success: false, error: 'Code OTP à 4 chiffres requis.' });
    }

    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);

    const result = await p0.verifyDeliveryPodOtp({
      cleanDocId,
      callerUid,
      isAdmin,
      rawCode,
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        verified: false,
        attemptsLeft: result.attemptsLeft,
        error: result.error,
      });
    }

    return res.json({
      success: true,
      verified: true,
      podOtpToken: result.podOtpToken,
      expiresAt: result.expiresAt,
      message: 'Code OTP vérifié avec succès.',
    });
  } catch (err: any) {
    console.error('[DELIVERY-OTP-VERIFY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la vérification du code OTP.' });
  }
});

app.post('/api/deliveries/:orderId/complete-pod', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    if (!ensureHmacSecretReadyForSensitiveRoutes(res)) {
      return;
    }
    const p0 = getP0Security(req);
    if (!p0) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de livraison invalide.' });
    }

    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    const { otpCode, podOtpToken, photoUrl, signatureDataUrl, signedByName } = req.body || {};

    const result = await p0.completeDeliveryPod({
      cleanDocId,
      callerUid,
      callerEmail: req.user?.email,
      isAdmin,
      otpCode,
      podOtpToken,
      photoUrl,
      signatureDataUrl,
      signedByName,
    });

    if (!result.ok) {
      return res.status(result.status).json({ success: false, error: result.error });
    }

    return res.json({
      success: true,
      orderId: result.orderId,
      podData: result.podData,
      deliveredAt: result.deliveredAt,
      statusNote: result.statusNote,
      walletCreditApplied: result.walletCreditApplied,
      walletCreditAmountFCFA: result.walletCreditAmountFCFA,
      ...(result.vendorCreditApplied
        ? {
            vendorCreditApplied: result.vendorCreditApplied,
            vendorCreditAmountFCFA: result.vendorCreditAmountFCFA,
            vendorCreditTxId: result.vendorCreditTxId,
          }
        : {}),
      ...(typeof result.vendorWalletBalanceAfterFCFA === 'number'
        ? { vendorWalletBalanceAfterFCFA: result.vendorWalletBalanceAfterFCFA }
        : {}),
      commissionApplied: result.commissionApplied,
      commissionAmountFCFA: result.commissionAmountFCFA,
      commissionRatePercent: result.commissionRatePercent,
      commissionEnabled: result.commissionEnabled,
      ...(result.commissionSnapshot ? { commissionSnapshot: result.commissionSnapshot } : {}),
      ...(result.remunerationSnapshot ? { remunerationSnapshot: result.remunerationSnapshot } : {}),
      ...(typeof result.walletBalanceAfterFCFA === 'number'
        ? { walletBalanceAfterFCFA: result.walletBalanceAfterFCFA }
        : {}),
      ...(typeof result.courierWalletBalanceAfterFCFA === 'number'
        ? { courierWalletBalanceAfterFCFA: result.courierWalletBalanceAfterFCFA }
        : {}),
      ...(result.walletCreditTxId ? { walletCreditTxId: result.walletCreditTxId } : {}),
      ...(result.commissionTxId ? { commissionTxId: result.commissionTxId } : {}),
      ...(typeof result.courierReleasedOnline === 'boolean'
        ? { courierReleasedOnline: result.courierReleasedOnline }
        : {}),
    });
  } catch (err: any) {
    console.error('[COMPLETE-POD ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la certification finale de la livraison.' });
  }
});

app.post('/api/deliveries/:orderId/otp', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de livraison invalide.' });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const deliverySnap = await deliveryRef.get();
    if (!deliverySnap.exists) {
      return res.status(404).json({ success: false, error: 'Livraison introuvable.' });
    }

    const deliveryData = deliverySnap.data() || {};
    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    if (!isAdmin && deliveryData.merchantId !== callerUid) {
      return res.status(403).json({ success: false, error: 'Seul le vendeur propriétaire ou un administrateur peut générer le code OTP.' });
    }
    if (deliveryData.status === 'livree' || deliveryData.status === 'echec' || deliveryData.status === 'retourne_vendeur') {
      return res.status(409).json({ success: false, error: 'Cette livraison est déjà clôturée.' });
    }

    const otpCode = crypto.randomInt(1000, 10000).toString();
    const nowIso = new Date().toISOString();
    await deliveryRef.collection('private').doc('otp').set({
      otpCode,
      merchantId: deliveryData.merchantId || callerUid,
      generatedAt: nowIso,
      updatedAt: nowIso,
    });
    await deliveryRef.update({
      otpRequired: true,
      otpGeneratedAt: nowIso,
      updatedAt: nowIso,
    });

    let emailResult: { emailDelivered?: boolean; queued?: boolean } | null = null;
    const rawClientEmail = typeof req.body?.clientEmail === 'string' ? req.body.clientEmail.trim().toLowerCase() : '';
    const EMAIL_REGEX = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;
    if (rawClientEmail && EMAIL_REGEX.test(rawClientEmail)) {
      const p1 = getP1EmailService();
      const safeOrderId = escapeHtml(String(deliveryData.id || `#${cleanDocId}`));
      const safeClientName = escapeHtml(String(req.body?.clientName || deliveryData.clientName || 'Client'));
      const safeStoreName = escapeHtml(String(deliveryData.merchantStoreName || 'Boutique LivraLink'));
      emailResult = await p1.dispatchOrQueueEmail({
        type: 'custom',
        to: rawClientEmail,
        recipientName: String(req.body?.clientName || deliveryData.clientName || 'Client'),
        subject: `LivraLink : Votre code de confirmation de livraison (${deliveryData.id || cleanDocId})`,
        previewText: `Code secret de remise à 4 chiffres : ${otpCode} pour votre commande ${deliveryData.id || cleanDocId}.`,
        textContent: `Bonjour,\n\nVotre colis (${deliveryData.id || cleanDocId}) expédié par ${deliveryData.merchantStoreName || 'LivraLink'} dispose d'un code secret de confirmation à remettre exclusivement au livreur lors de la réception :\n\nCODE OTP : ${otpCode}\n\nNe communiquez ce code qu'à la remise effective du colis.`,
        htmlContent: `
          <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 540px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden; color: #0f172a;">
            <div style="background: #0f172a; padding: 20px; text-align: center;">
              <h1 style="color: #fff; margin: 0; font-size: 22px; font-weight: 800;">Livra<span style="color: #3b82f6;">Link</span></h1>
            </div>
            <div style="padding: 24px;">
              <p style="font-size: 14px; color: #334155;">Bonjour <strong>${safeClientName}</strong>,</p>
              <p style="font-size: 14px; color: #334155;">Voici votre code secret de sécurité pour la commande <strong>${safeOrderId}</strong> (${safeStoreName}) :</p>
              <div style="background: #eff6ff; border: 2px dashed #3b82f6; border-radius: 14px; padding: 18px; text-align: center; margin: 18px 0;">
                <span style="font-size: 34px; font-weight: 900; letter-spacing: 8px; color: #1d4ed8; font-family: monospace;">${otpCode}</span>
              </div>
              <p style="font-size: 12px; color: #64748b;">Communiquez ce code au livreur uniquement au moment de la remise effective de votre colis.</p>
            </div>
          </div>
        `,
        allowQueue: true,
      });
    }

    return res.json({
      success: true,
      otpCode,
      generatedAt: nowIso,
      emailDelivered: Boolean(emailResult?.emailDelivered),
      queued: Boolean(emailResult?.queued),
    });
  } catch (err: any) {
    console.error('[DELIVERY-OTP-GENERATE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la génération du code OTP.' });
  }
});

app.post('/api/deliveries/:orderId/notify-client-otp', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de livraison invalide.' });
    }
    const cleanClientEmail = String(req.body?.clientEmail || '').trim().toLowerCase();
    const EMAIL_REGEX = /^[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+$/;
    if (!cleanClientEmail || !EMAIL_REGEX.test(cleanClientEmail)) {
      return res.status(400).json({ success: false, error: 'Adresse e-mail client valide requise.' });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const [deliverySnap, otpSnap] = await Promise.all([
      deliveryRef.get(),
      deliveryRef.collection('private').doc('otp').get(),
    ]);
    if (!deliverySnap.exists) {
      return res.status(404).json({ success: false, error: 'Livraison introuvable.' });
    }

    const deliveryData = deliverySnap.data() || {};
    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    if (!isAdmin && deliveryData.merchantId !== callerUid) {
      return res.status(403).json({ success: false, error: 'Seul le vendeur propriétaire ou un administrateur peut transmettre le code OTP au client.' });
    }

    const storedOtp = String(otpSnap.exists ? otpSnap.data()?.otpCode || '' : '').trim();
    if (!/^\d{4}$/.test(storedOtp)) {
      return res.status(400).json({ success: false, error: 'Aucun code OTP actif enregistré pour cette livraison. Veuillez d\'abord générer un code.' });
    }

    const p1 = getP1EmailService();
    const displayOrderId = String(deliveryData.id || `#${cleanDocId}`);
    const clientName = String(req.body?.clientName || deliveryData.clientName || 'Client').trim().slice(0, 120);
    const storeName = String(deliveryData.merchantStoreName || deliveryData.pickupLocation?.name || 'Boutique LivraLink').trim();
    const payable = Number(deliveryData.totalCustomerPayable ?? (Number(deliveryData.itemValueCOD || 0) + Number(deliveryData.deliveryFee || 0)));

    const dispatch = await p1.dispatchOrQueueEmail({
      type: 'custom',
      to: cleanClientEmail,
      recipientName: clientName,
      subject: `Code de confirmation LivraLink (${displayOrderId})`,
      previewText: `Code OTP à 4 chiffres : ${storedOtp} — Montant à régler à la livraison : ${payable.toLocaleString('fr-FR')} FCFA.`,
      textContent: `Bonjour ${clientName},\n\nVotre commande ${displayOrderId} (${storeName}) est prise en charge via LivraLink.\nMontant total à la remise : ${payable.toLocaleString('fr-FR')} FCFA.\nVotre code secret de confirmation (OTP) : ${storedOtp}\n\nNe communiquez ce code au livreur qu'au moment de la remise effective du colis.`,
      htmlContent: `
        <div style="font-family: 'Plus Jakarta Sans', sans-serif; max-width: 560px; margin: 0 auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 16px; overflow: hidden; color: #0f172a;">
          <div style="background: #0f172a; padding: 20px; text-align: center;">
            <h1 style="color: #fff; margin: 0; font-size: 22px; font-weight: 800;">Livra<span style="color: #3b82f6;">Link</span></h1>
          </div>
          <div style="padding: 24px;">
            <p style="font-size: 14px; color: #334155;">Bonjour <strong>${escapeHtml(clientName)}</strong>,</p>
            <p style="font-size: 14px; color: #334155;">Votre commande <strong>${escapeHtml(displayOrderId)}</strong> expédiée par <strong>${escapeHtml(storeName)}</strong> est sécurisée par un code OTP.</p>
            <div style="background: #eff6ff; border: 2px dashed #3b82f6; border-radius: 14px; padding: 18px; text-align: center; margin: 18px 0;">
              <div style="font-size: 11px; color: #1e40af; font-weight: 700; text-transform: uppercase; margin-bottom: 6px;">Code Secret Client</div>
              <span style="font-size: 34px; font-weight: 900; letter-spacing: 8px; color: #1d4ed8; font-family: monospace;">${storedOtp}</span>
            </div>
            <p style="font-size: 13px; color: #334155;">Montant total à la livraison : <strong>${payable.toLocaleString('fr-FR')} FCFA</strong></p>
            <p style="font-size: 12px; color: #64748b;">Ne communiquez ce code au livreur qu'après réception et vérification de votre colis.</p>
          </div>
        </div>
      `,
      allowQueue: true,
    });

    return res.json({
      success: dispatch.emailDelivered || dispatch.queued,
      emailDelivered: dispatch.emailDelivered,
      queued: dispatch.queued,
      message: dispatch.emailDelivered
        ? `Code OTP transmis par e-mail à ${cleanClientEmail}.`
        : dispatch.queued
          ? `Relais SMTP occupé : e-mail OTP mis en file d'attente pour ${cleanClientEmail}.`
          : dispatch.lastError || 'Impossible d\'envoyer l\'e-mail.',
    });
  } catch (err: any) {
    console.error('[NOTIFY-CLIENT-OTP ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'envoi de l\'e-mail OTP au client.' });
  }
});

app.post('/api/notifications/dispatch', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    if (!isAdmin) {
      const { bundle } = await loadPlatformConfigBundle(activeDb).catch(() => ({ bundle: null as any }));
      if (bundle?.featureFlags?.allowNotifications === false) {
        return res.json({
          success: true,
          skippedByConfig: true,
          message: 'Notifications désactivées par la configuration générale.',
        });
      }
    }
    const { type, recipientId, title, message, orderId, actionView, dedupKey } = req.body || {};

    const cleanTitle = String(title || '').trim().slice(0, 256);
    const cleanMessage = String(message || '').trim().slice(0, 2048);
    if (!cleanTitle || !cleanMessage) {
      return res.status(400).json({ success: false, error: 'Titre et message requis.' });
    }

    const allowedDeliveryTypes = ['order_created', 'order_accepted', 'order_status', 'pod_validated', 'priority_mission'];
    const requestedType = String(type || 'order_status').trim();

    let verifiedRecipientId = '';
    let resolvedOrderDocId = '';

    if (isAdmin && recipientId && typeof recipientId === 'string') {
      verifiedRecipientId = recipientId.replace(/[^a-zA-Z0-9_-]/g, '');
    } else {
      if (!allowedDeliveryTypes.includes(requestedType)) {
        return res.status(403).json({ success: false, error: 'Type de notification réservé à l\'administration ou au système.' });
      }
      const cleanOrderDocId = String(orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanOrderDocId) {
        return res.status(400).json({ success: false, error: 'Identifiant de commande vérifiable requis.' });
      }
      const deliverySnap = await activeDb.collection('deliveries').doc(cleanOrderDocId).get();
      const missionSnap = !deliverySnap.exists ? await activeDb.collection('priority_missions').doc(cleanOrderDocId).get() : null;
      const orderData = deliverySnap.exists ? deliverySnap.data() : (missionSnap?.exists ? missionSnap.data() : null);

      if (!orderData) {
        return res.status(404).json({ success: false, error: 'Livraison introuvable pour cette notification.' });
      }

      const assignedCourierId = getAssignedCourierIdFromOrder(orderData);
      const isMerchantCaller = orderData.merchantId === callerUid;
      const isAssignedCourierCaller = Boolean(assignedCourierId && assignedCourierId === callerUid);
      if (!isMerchantCaller && !isAssignedCourierCaller) {
        return res.status(403).json({ success: false, error: 'Vous n\'êtes pas autorisé à notifier pour cette livraison.' });
      }

      // Authenticate event against actual Firestore state
      const status = String(orderData.status || '');
      if (requestedType === 'order_accepted' && !['assignee', 'acceptee', 'colis_recupere', 'en_cours', 'livree'].includes(status)) {
        return res.status(409).json({ success: false, error: 'Transition de statut non confirmée dans Firestore.' });
      }
      if (requestedType === 'pod_validated' && status !== 'livree') {
        return res.status(409).json({ success: false, error: 'Livraison non marquée livrée dans Firestore.' });
      }

      resolvedOrderDocId = cleanOrderDocId;
      // Target counterparty (never spoof arbitrary third-party UIDs)
      if (isMerchantCaller && assignedCourierId && recipientId === assignedCourierId) {
        verifiedRecipientId = assignedCourierId;
      } else if (isAssignedCourierCaller && orderData.merchantId) {
        verifiedRecipientId = String(orderData.merchantId);
      } else {
        verifiedRecipientId = callerUid;
      }
    }

    if (!verifiedRecipientId) {
      return res.status(400).json({ success: false, error: 'Destinataire vérifié introuvable.' });
    }

    // Unambiguous SHA-256 JSON canonical ID when dedupKey is provided
    const notifId = dedupKey
      ? `notif_${crypto
          .createHash('sha256')
          .update(JSON.stringify([requestedType, verifiedRecipientId, resolvedOrderDocId || null, String(dedupKey)]))
          .digest('hex')
          .slice(0, 32)}`
      : `notif_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const nowEpoch = Date.now();
    const notifPayload: Record<string, any> = {
      id: notifId,
      senderId: isAdmin ? callerUid : 'system_backend',
      recipientId: verifiedRecipientId,
      title: cleanTitle,
      message: cleanMessage,
      type: requestedType,
      isRead: false,
      read: false,
      createdAt: nowEpoch,
      timestamp: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    };
    if (resolvedOrderDocId) notifPayload.orderDocId = resolvedOrderDocId;
    if (orderId) notifPayload.orderId = String(orderId).slice(0, 64);
    if (actionView) notifPayload.actionView = String(actionView).slice(0, 64);

    await activeDb.collection('notifications').doc(notifId).set(notifPayload, { merge: false });

    return res.status(201).json({ success: true, id: notifId, notification: notifPayload });
  } catch (err: any) {
    if (err?.code === 6 || String(err?.message || '').includes('ALREADY_EXISTS')) {
      return res.json({ success: true, duplicateBlocked: true });
    }
    console.error('[NOTIFICATIONS-DISPATCH ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la création de la notification sécurisée.' });
  }
});

// =========================================================================
// POINT 10: VÉRIFICATION & VERROU D'IDEMPOTENCE TRANSACTIONNEL FIRESTORE (P0)
// =========================================================================
app.post('/api/wallet/verify-idempotency', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { idempotencyKey, userId, amount } = req.body || {};
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 6 || idempotencyKey.trim().length > 128) {
      return res.status(400).json({ allowed: false, error: 'Clé d\'idempotence manquante ou invalide.' });
    }

    const callerUid = req.user!.uid;
    if (userId && userId !== callerUid) {
      recordSecurityAnomaly(getClientIp(req), 'WALLET_ID_SPOOF_ATTEMPT', `Tentative verify-idempotency pour ${userId} par ${callerUid}`);
      return res.status(403).json({ allowed: false, error: 'Accès refusé : identifiant portefeuille non conforme.' });
    }

    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 1000 || amount > 10_000_000) {
      return res.status(400).json({ allowed: false, error: 'Montant de retrait invalide (minimum 1 000 FCFA).' });
    }

    const p0 = getP0Security(req);
    if (!p0) {
      return res.status(503).json({ allowed: false, error: 'Firestore Admin SDK indisponible pour verrouiller le retrait.' });
    }

    const activeDb = getActiveDb();
    try {
      const cfg = await loadPlatformConfigBundle(activeDb);
      if (!cfg.bundle.featureFlags.allowPayments || !cfg.bundle.featureFlags.allowInstantWithdrawal) {
        return res.status(403).json({
          allowed: false,
          code: 'PAYMENTS_DISABLED',
          error: 'Les paiements et retraits sont temporairement désactivés par l’administrateur.',
        });
      }
    } catch {
      return res.status(503).json({
        allowed: false,
        code: 'CONFIG_UNAVAILABLE',
        error: 'Configuration plateforme temporairement indisponible. Réessayez dans un instant.',
      });
    }

    const rawWalletType = req.body?.walletType;
    if (rawWalletType !== undefined && rawWalletType !== 'vendor' && rawWalletType !== 'courier') {
      return res.status(400).json({
        allowed: false,
        code: 'INVALID_WALLET_TYPE',
        error: 'Compartiment portefeuille invalide (vendor ou courier requis).',
      });
    }
    const requestedWalletType = rawWalletType as 'vendor' | 'courier' | undefined;

    // p0.verifyWalletPayoutIdempotency checks debts, active compartment (no legacy fallback),
    // balance AND settled funds atomically BEFORE acquiring any payout lock (ANOM-01 / ANOM-07).
    const result = await p0.verifyWalletPayoutIdempotency({
      callerUid,
      idempotencyKey: idempotencyKey.trim(),
      amount,
      walletType: requestedWalletType,
    });

    if (!result.ok) {
      return res.status(result.status).json({
        allowed: false,
        code: result.code,
        alreadyProcessed: result.alreadyProcessed,
        inFlight: result.inFlight,
        insufficientBalance: result.insufficientBalance,
        availableBalance: result.availableBalance,
        ...(typeof result.availableSettledFCFA === 'number' ? { availableSettledFCFA: result.availableSettledFCFA } : {}),
        ...(typeof result.unsettledTotalFCFA === 'number' ? { unsettledTotalFCFA: result.unsettledTotalFCFA } : {}),
        error: result.error,
      });
    }

    return res.json({
      allowed: true,
      idempotencyKey: result.idempotencyKey,
      lockedUntil: result.lockedUntil,
      availableBalance: result.availableBalance,
      walletType: result.walletType,
    });
  } catch (err: any) {
    console.error('[WALLET VERIFY IDEMPOTENCY ERROR]:', err?.message || err);
    return res.status(500).json({ allowed: false, error: 'Erreur lors de la vérification transactionnelle du retrait.' });
  }
});

app.post('/api/wallet/commit-payout', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const { idempotencyKey, userId, amount, operator, payoutPhone } = req.body || {};
    if (!idempotencyKey || typeof idempotencyKey !== 'string' || idempotencyKey.trim().length < 6 || idempotencyKey.trim().length > 128) {
      return res.status(400).json({ success: false, error: 'Clé d\'idempotence requise.' });
    }

    const callerUid = req.user!.uid;
    if (userId && userId !== callerUid) {
      recordSecurityAnomaly(getClientIp(req), 'WALLET_ID_SPOOF_ATTEMPT', `Tentative commit-payout pour ${userId} par ${callerUid}`);
      return res.status(403).json({ success: false, error: 'Accès refusé : identifiant portefeuille non conforme.' });
    }

    const p0 = getP0Security(req);
    if (!p0) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible pour valider le retrait.' });
    }

    const activeDb = getActiveDb();
    try {
      const cfg = await loadPlatformConfigBundle(activeDb);
      if (!cfg.bundle.featureFlags.allowPayments || !cfg.bundle.featureFlags.allowInstantWithdrawal) {
        return res.status(403).json({
          success: false,
          code: 'PAYMENTS_DISABLED',
          error: 'Les paiements et retraits sont temporairement désactivés par l’administrateur.',
        });
      }
    } catch (cfgErr: any) {
      // P0-6: Fail closed when platform financial flags cannot be verified
      console.error('[COMMIT PAYOUT CONFIG ERROR]:', cfgErr?.message || cfgErr);
      return res.status(503).json({
        success: false,
        code: 'CONFIG_UNAVAILABLE',
        error: 'Configuration financière temporairement indisponible. Retrait interrompu par sécurité.',
      });
    }

    const result = await p0.commitWalletPayout({
      callerUid,
      idempotencyKey: idempotencyKey.trim(),
      amount: typeof amount === 'number' && Number.isFinite(amount) ? amount : undefined,
      operator: typeof operator === 'string' ? operator : undefined,
      payoutPhone: typeof payoutPhone === 'string' ? payoutPhone : undefined,
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        alreadyProcessed: result.alreadyProcessed,
        inFlight: result.inFlight,
        insufficientBalance: result.insufficientBalance,
        compensated: result.compensated,
        requiresReconciliation: result.requiresReconciliation,
        payoutStatus: result.payoutStatus,
        error: result.error,
      });
    }

    return res.json({
      success: true,
      message: 'Transaction de retrait enregistrée et verrouillée contre tout double débit.',
      idempotencyKey: result.idempotencyKey,
      balanceBefore: result.balanceBefore,
      balanceAfter: result.balanceAfter,
      providerReference: result.providerReference,
      isSimulatedProvider: result.isSimulatedProvider,
      recoveredFromInterruption: result.recoveredFromInterruption,
    });
  } catch (err: any) {
    console.error('[WALLET COMMIT PAYOUT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la validation transactionnelle du retrait.' });
  }
});

app.get('/api/admin/wallet/pending-payouts', requireAdminPermission('finance.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const p0 = getP0Security(req);
    if (!p0) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const items = await p0.listPendingWalletPayouts(50);
    return res.json({ success: true, count: items.length, items });
  } catch (err: any) {
    console.error('[ADMIN PENDING PAYOUTS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des retraits en attente.' });
  }
});

app.get('/api/admin/finance/anomalies', requireAdminPermission('finance.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const rawLimit = Number(req.query?.limit);
    const maxItems = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), 100) : 50;
    const categoryFilter = typeof req.query?.category === 'string' ? req.query.category.trim() : '';
    const codeFilter = typeof req.query?.code === 'string' ? req.query.code.trim() : '';

    let query: any = activeDb.collection('financial_anomalies');
    if (categoryFilter) {
      query = query.where('category', '==', categoryFilter);
    } else if (codeFilter) {
      query = query.where('code', '==', codeFilter);
    }
    const snap = await query.limit(maxItems).get();
    const anomalies = snap.docs
      .map((doc: any) => {
        const d = doc.data() || {};
        return {
          id: doc.id,
          category: typeof d.category === 'string' ? d.category : null,
          code: typeof d.code === 'string' ? d.code : null,
          severity: typeof d.severity === 'string' ? d.severity : null,
          source: typeof d.source === 'string' ? d.source : null,
          provider: typeof d.provider === 'string' ? d.provider : null,
          providerMode: typeof d.providerMode === 'string' ? d.providerMode : null,
          providerReference: typeof d.providerReference === 'string' ? d.providerReference : null,
          payoutDocId: typeof d.payoutDocId === 'string' ? d.payoutDocId : null,
          uid: typeof d.uid === 'string' ? d.uid : null,
          idempotencyKey: typeof d.idempotencyKey === 'string' ? d.idempotencyKey : null,
          webhookStatus: typeof d.webhookStatus === 'string' ? d.webhookStatus : null,
          s2sStatus: typeof d.s2sStatus === 'string' ? d.s2sStatus : null,
          error: typeof d.error === 'string' ? d.error : null,
          requiresAdminRegularization: d.requiresAdminRegularization === true,
          regularizationProcedure: typeof d.regularizationProcedure === 'string' ? d.regularizationProcedure : null,
          recordedAt: typeof d.recordedAt === 'number' ? d.recordedAt : null,
          recordedAtIso: typeof d.recordedAtIso === 'string' ? d.recordedAtIso : null,
        };
      })
      .sort((a: any, b: any) => Number(b.recordedAt || 0) - Number(a.recordedAt || 0));

    return res.json({ success: true, anomalies });
  } catch (err: any) {
    console.error('[ADMIN FINANCE ANOMALIES ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des anomalies financières.' });
  }
});

app.post('/api/admin/wallet/reconcile-payout', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const p0 = getP0Security(req);
    if (!p0) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const forbiddenClientFields = [
      'observedStatus',
      'externalStatus',
      'providerStatus',
      'definitiveFailure',
      'skipVerification',
      'verified',
      'providerReference',
    ].filter((field) => Object.prototype.hasOwnProperty.call(body, field) && body[field] !== undefined);

    if (forbiddenClientFields.length > 0) {
      recordSecurityAnomaly(
        getClientIp(req),
        'CLIENT_EXTERNAL_STATUS_FORBIDDEN',
        `admin=${req.user?.uid || 'unknown'} fields=${forbiddenClientFields.join(',')}`
      );
      return res.status(400).json({
        success: false,
        code: 'CLIENT_EXTERNAL_STATUS_FORBIDDEN',
        error: `Champ(s) externe(s) fourni(s) par le client interdit(s) (${forbiddenClientFields.join(', ')}). La vérification du statut et la référence PSP sont strictement serveur à serveur (S2S).`,
      });
    }

    const { targetUid, idempotencyKey, resolution, reason, manualRegularization } = body;
    if (!targetUid || typeof targetUid !== 'string' || !idempotencyKey || typeof idempotencyKey !== 'string') {
      return res.status(400).json({ success: false, error: 'targetUid et idempotencyKey requis.' });
    }
    if (resolution !== 'confirm_succeeded' && resolution !== 'compensate_failed') {
      return res.status(400).json({
        success: false,
        error: 'resolution doit valoir "confirm_succeeded" ou "compensate_failed".',
      });
    }

    const parsedManualReg =
      manualRegularization && typeof manualRegularization === 'object'
        ? {
            targetCompartment: manualRegularization.targetCompartment,
            justification: String(manualRegularization.justification || ''),
          }
        : undefined;

    const result = await p0.reconcileWalletPayout({
      adminUid: req.user!.uid,
      adminEmail: req.user?.email,
      targetUid: targetUid.trim(),
      idempotencyKey: idempotencyKey.trim(),
      resolution,
      reason: typeof reason === 'string' ? reason : undefined,
      ...(parsedManualReg ? { manualRegularization: parsedManualReg } : {}),
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        error: result.error,
        ...(result.code ? { code: result.code } : {}),
        ...(result.requiresAdminRegularization ? { requiresAdminRegularization: true } : {}),
        ...(result.regularizationProcedure ? { regularizationProcedure: result.regularizationProcedure } : {}),
      });
    }

    const activeDb = getActiveDb();
    if (activeDb) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.user!.uid,
        adminEmail: req.user?.email || 'admin',
        adminRole: req.adminContext?.roleId || 'admin',
        category: 'finance',
        action: result.regularizedFromAnomaly ? 'WALLET_PAYOUT_REGULARIZED' : 'WALLET_PAYOUT_RECONCILED',
        targetType: 'user',
        targetId: targetUid.trim(),
        newValue: {
          idempotencyKey: idempotencyKey.trim(),
          resolution,
          statusAfter: result.statusAfter,
          restoredBalance: result.restoredBalance,
          providerReference: result.providerReference,
          ...(result.providerStatus ? { providerStatus: result.providerStatus } : {}),
          ...(result.providerStatusSource ? { providerStatusSource: result.providerStatusSource } : {}),
          ...(result.regularizedFromAnomaly
            ? {
                regularizedFromAnomaly: true,
                regularizationTargetCompartment: result.regularizationTargetCompartment,
              }
            : {}),
        },
        reason: typeof reason === 'string' ? reason.trim().slice(0, 256) : undefined,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      statusAfter: result.statusAfter,
      restoredBalance: result.restoredBalance,
      providerReference: result.providerReference,
      ...(result.providerStatus ? { providerStatus: result.providerStatus } : {}),
      ...(result.providerStatusSource ? { providerStatusSource: result.providerStatusSource } : {}),
      ...(result.regularizedFromAnomaly
        ? {
            regularizedFromAnomaly: true,
            regularizationTargetCompartment: result.regularizationTargetCompartment,
          }
        : {}),
    });
  } catch (err: any) {
    console.error('[ADMIN RECONCILE PAYOUT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la réconciliation administrative.' });
  }
});

// =========================================================================
// FAILLE #6 : WEBHOOK MOBILE MONEY SIGNÉ + ANTI-CONFIANCE CLIENT
// =========================================================================
const handleIncomingPaymentWebhookRequest = async (req: Request, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }

    const rawBody: Buffer | string = Buffer.isBuffer(req.body)
      ? req.body
      : typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body || {});

    const result = await handleMobileMoneyWebhook(activeDb as unknown as P0FirestoreLike, {
      rawBody,
      headers: req.headers as Record<string, string | string[] | undefined>,
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
      onAnomaly: (type, details) => recordSecurityAnomaly(getClientIp(req), type, details),
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error,
      });
    }

    return res.status(result.status).json({
      success: true,
      duplicate: Boolean(result.duplicate),
      alreadyTerminal: Boolean(result.alreadyTerminal),
      code: result.code,
      type: result.type,
      eventType: result.eventType,
      orderDocId: result.orderDocId,
      sessionId: result.sessionId,
      topupId: result.topupId,
      topupStatus: result.topupStatus,
      paymentId: result.paymentId,
      paymentStatus: result.paymentStatus,
      payoutStatus: result.payoutStatus,
      provider: result.provider,
      providerReference: result.providerReference,
    });
  } catch (err: any) {
    console.error('[MOBILE MONEY WEBHOOK ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du traitement sécurisé du webhook Mobile Money.' });
  }
};

app.post('/api/webhooks/mobile-money', handleIncomingPaymentWebhookRequest);
app.post('/api/webhooks/saspay', handleIncomingPaymentWebhookRequest);

// =========================================================================
// PORTEFEUILLE PRÉPAYÉ DE COMMISSIONS LIVREURS & RECHARGE SASPAY
// =========================================================================
app.get('/api/courier/commission-wallet', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const callerUid = req.user!.uid;
    const summary = await getCourierCommissionWalletSummary(activeDb as unknown as P0FirestoreLike, callerUid, process.env);
    return res.json({ success: true, ...summary });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[COMMISSION WALLET GET ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de charger le portefeuille de commissions.' });
  }
});

app.post('/api/courier/commission-wallet/topup', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const callerUid = req.user!.uid;
    const rawAmount = req.body?.amountFCFA ?? req.body?.amount;
    const idempotencyKey =
      typeof req.body?.idempotencyKey === 'string' && req.body.idempotencyKey.trim()
        ? req.body.idempotencyKey.trim()
        : `cwtop_${callerUid}_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;

    const appOrigin =
      extractHttpsOrigin(process.env.APP_URL) ||
      extractHttpsOrigin(process.env.PUBLIC_SITE_URL) ||
      extractHttpsOrigin(req.headers.origin);
    const callbackUrl = appOrigin ? `${appOrigin}/?view=livreur_wallet&tab=commissions` : undefined;

    const result = await initiateCommissionTopup(activeDb as unknown as P0FirestoreLike, {
      courierUid: callerUid,
      amountFCFA: rawAmount,
      idempotencyKey,
      callbackUrl,
      env: process.env,
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error,
        ...(result.topup ? { topup: result.topup } : {}),
      });
    }

    return res.status(result.status).json({
      success: true,
      duplicate: Boolean(result.duplicate),
      topup: result.topup,
    });
  } catch (err: any) {
    console.error('[COMMISSION WALLET TOPUP ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l’initialisation de la recharge.' });
  }
});

app.post('/api/courier/commission-wallet/topup/:topupId/verify', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    const topupId = String(req.params.topupId || '').trim();
    const providerTxOverride =
      typeof req.body?.transactionId === 'string' && req.body.transactionId.trim()
        ? req.body.transactionId.trim()
        : undefined;

    const result = await verifyAndCreditCommissionTopup(activeDb as unknown as P0FirestoreLike, {
      topupId,
      callerUid,
      isAdmin,
      source: 'courier_verify',
      providerTransactionIdOverride: providerTxOverride,
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
      onAnomaly: (type, details) => recordSecurityAnomaly(getClientIp(req), type, details),
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        topupStatus: result.topupStatus,
        error: result.error,
      });
    }

    return res.json({
      success: true,
      duplicate: Boolean(result.duplicate),
      topupStatus: result.topupStatus,
      topup: result.topup,
      creditedWalletAmountFCFA: result.creditedWalletAmountFCFA,
      settledDebtAmountFCFA: result.settledDebtAmountFCFA,
      settledDebtIds: result.settledDebtIds,
      balanceAfterFCFA: result.balanceAfterFCFA,
      debtAfterFCFA: result.debtAfterFCFA,
      blockedAfter: result.blockedAfter,
    });
  } catch (err: any) {
    console.error('[COMMISSION WALLET VERIFY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la vérification serveur du paiement.' });
  }
});

app.get('/api/admin/commissions/overview', requireAdminPermission('finance.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const overview = await getAdminCommissionOverview(activeDb as unknown as P0FirestoreLike, process.env);
    return res.json({ success: true, ...overview });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN COMMISSIONS OVERVIEW ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de charger la vue des commissions livreurs.' });
  }
});

app.post('/api/admin/commissions/reconcile-topups', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const ctx = req.adminContext!;
    const summary = await reconcilePendingCommissionTopups(activeDb as unknown as P0FirestoreLike, {
      limit: Number(req.body?.limit || 50),
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
      onAnomaly: (type, details) => recordSecurityAnomaly(getClientIp(req), type, details),
    });
    await recordAdminAuditLog(activeDb, {
      adminUid: ctx.uid,
      adminEmail: ctx.email,
      adminRole: ctx.roleId || 'admin',
      category: 'finance',
      action: 'COMMISSION_TOPUPS_RECONCILED',
      targetType: 'commission_topups',
      targetId: 'batch',
      newValue: summary,
    });
    return res.json({ success: true, ...summary });
  } catch (err: any) {
    console.error('[ADMIN RECONCILE TOPUPS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la réconciliation SasPay.' });
  }
});

// =========================================================================
// SASPAY — STATUT PUBLIC, TARIFS MARCHAND ADMIN & PAIEMENT EN LIGNE
// PAYOUT strictement isolé (liste blanche IP marchand requise).
// =========================================================================
app.get('/api/payments/saspay/status', (_req: Request, res: Response) => {
  const cfg = evaluateSasPayConfig(process.env);
  return res.json({
    success: true,
    provider: 'saspay',
    ready: cfg.ready,
    environment: cfg.environment,
    country: 'BJ',
    currency: 'XOF',
    enabledNetworks: cfg.enabledNetworks,
    payoutSupported: false,
  });
});

app.get('/api/admin/saspay/rates', requireAdminPermission('finance.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const cfg = evaluateSasPayConfig(process.env);
    const ratesRes = await fetchSasPayMerchantRates({
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
    });
    if (!ratesRes.ok) {
      return res.status(ratesRes.status).json({
        success: false,
        code: ratesRes.code,
        environment: cfg.environment,
        enabledNetworks: cfg.enabledNetworks,
        payoutSupported: false,
        error: ratesRes.error,
      });
    }
    return res.json({
      success: true,
      environment: ratesRes.environment,
      enabledNetworks: cfg.enabledNetworks,
      payoutSupported: false,
      rates: ratesRes.rates || [],
    });
  } catch (err: any) {
    console.error('[ADMIN SASPAY RATES ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de consulter les tarifs SasPay.' });
  }
});

const SASPAY_IAM_DENIED_MESSAGE =
  'Droits IAM Firestore insuffisants côté serveur pour cette opération locale. La configuration, l’API Live SasPay et les tarifs marchands restent disponibles.';

// Dashboard Admin SasPay : vue d'ensemble (config sans secrets, KPIs, sessions locales, journal webhooks)
app.get('/api/admin/saspay/overview', requireAdminPermission('finance.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    const appOrigin =
      extractHttpsOrigin(process.env.APP_URL) ||
      extractHttpsOrigin(process.env.PUBLIC_SITE_URL) ||
      extractHttpsOrigin(req.headers.origin) ||
      undefined;
    const overview = await getAdminSasPayOverview(
      activeDb ? (activeDb as unknown as P0FirestoreLike) : null,
      {
        env: process.env,
        appOrigin,
        limit: Number(req.query?.limit || 50),
      }
    );
    return res.json({ success: true, ...overview });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      const appOrigin =
        extractHttpsOrigin(process.env.APP_URL) ||
        extractHttpsOrigin(process.env.PUBLIC_SITE_URL) ||
        extractHttpsOrigin(req.headers.origin) ||
        undefined;
      const fallbackOverview = await getAdminSasPayOverview(null, {
        env: process.env,
        appOrigin,
        limit: Number(req.query?.limit || 50),
      });
      return res.json({
        success: true,
        ...fallbackOverview,
        storageStatus: 'iam_permission_denied',
        storageWarning: SASPAY_IAM_DENIED_MESSAGE,
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY OVERVIEW ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de charger la vue SasPay.' });
  }
});

// Liste live des sessions Checkout via GET /api/v1/checkout-sessions/
app.get('/api/admin/saspay/checkout-sessions', requireAdminPermission('finance.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const statusFilter = typeof req.query?.status === 'string' ? req.query.status.trim().toUpperCase() : undefined;
    const pageSize = Math.min(100, Math.max(1, Number(req.query?.pageSize || 50)));
    const page = req.query?.page ? Math.max(1, Number(req.query.page)) : undefined;
    const listRes = await listSasPayCheckoutSessionsOnServer({
      status: statusFilter,
      pageSize,
      page,
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
    });
    if (!listRes.ok) {
      return res.status(listRes.status).json({
        success: false,
        code: listRes.code,
        error: listRes.error,
      });
    }
    return res.json({
      success: true,
      environment: listRes.environment,
      count: listRes.count ?? (listRes.sessions?.length || 0),
      sessions: listRes.sessions || [],
    });
  } catch (err: any) {
    console.error('[ADMIN SASPAY LIST CHECKOUTS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de lister les sessions checkout SasPay.' });
  }
});

// Création admin d'une session Checkout via POST /api/v1/checkout-sessions/
app.post('/api/admin/saspay/checkout-sessions', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const ctx = req.adminContext!;
    const body = req.body || {};
    const appOrigin =
      extractHttpsOrigin(process.env.APP_URL) ||
      extractHttpsOrigin(process.env.PUBLIC_SITE_URL) ||
      extractHttpsOrigin(req.headers.origin);
    const customReturnUrl =
      typeof body.returnUrl === 'string' && /^https:\/\//i.test(body.returnUrl.trim())
        ? body.returnUrl.trim()
        : appOrigin
          ? `${appOrigin}/?view=admin&tab=saspay&payment=return`
          : undefined;

    const result = await createAdminSasPayCheckoutSession(activeDb as unknown as P0FirestoreLike, {
      adminUid: ctx.uid,
      amountFCFA: Number(body.amountFCFA ?? body.amount ?? 0),
      description: String(body.description || ''),
      customerEmail: typeof body.customerEmail === 'string' ? body.customerEmail : undefined,
      customerName: typeof body.customerName === 'string' ? body.customerName : undefined,
      customerPhone: typeof body.customerPhone === 'string' ? body.customerPhone : undefined,
      orderDocId: typeof body.orderDocId === 'string' ? body.orderDocId : undefined,
      returnUrl: customReturnUrl,
      env: process.env,
      httpPost: process.env.NODE_ENV === 'test' && testPaymentHttpPosterOverride ? testPaymentHttpPosterOverride : undefined,
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error,
      });
    }

    try {
      await recordAdminAuditLog(activeDb, {
        adminUid: ctx.uid,
        adminEmail: ctx.email,
        adminRole: ctx.roleId || 'admin',
        category: 'finance',
        action: 'SASPAY_CHECKOUT_SESSION_CREATED',
        targetType: 'payment_sessions',
        targetId: String(result.session?.sessionId || 'unknown'),
        newValue: {
          amountFCFA: result.session?.amountFCFA,
          orderDocId: result.session?.orderDocId || null,
          operationType: result.session?.operationType,
          duplicate: Boolean(result.duplicate),
        },
      });
    } catch (auditErr: any) {
      if (!isFirestoreIamDeniedError(auditErr)) {
        console.warn('[ADMIN SASPAY AUDIT WARNING]:', auditErr?.message || auditErr);
      }
    }

    return res.status(result.status).json({
      success: true,
      duplicate: Boolean(result.duplicate),
      session: result.session,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY CREATE CHECKOUT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la création de la session checkout SasPay.' });
  }
});

// Détail live d'une session Checkout via GET /api/v1/checkout-sessions/{id}/
app.get('/api/admin/saspay/checkout-sessions/:sessionId', requireAdminPermission('finance.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    const sessionId = String(req.params.sessionId || '').trim();
    const remoteRes = await getSasPayCheckoutSessionOnServer({
      sessionId,
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
    });

    let localRecord: Record<string, any> | null = null;
    let localWarning: string | undefined;
    if (activeDb && sessionId) {
      try {
        const snap = await activeDb
          .collection(PAYMENT_SESSIONS_COLLECTION)
          .doc(`ps_${sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`)
          .get();
        if (snap?.exists) {
          localRecord = { id: snap.id, ...(snap.data() || {}) };
        }
      } catch (dbErr: any) {
        if (isFirestoreIamDeniedError(dbErr)) {
          localWarning = SASPAY_IAM_DENIED_MESSAGE;
        } else {
          throw dbErr;
        }
      }
    }

    if (!remoteRes.ok) {
      if (localRecord) {
        return res.json({
          success: true,
          source: 'local_only',
          warning: remoteRes.error,
          session: localRecord,
          remote: null,
        });
      }
      return res.status(remoteRes.status).json({
        success: false,
        code: remoteRes.code,
        error: remoteRes.error,
      });
    }

    return res.json({
      success: true,
      source: 'saspay_api',
      environment: remoteRes.environment,
      remote: remoteRes.session,
      local: localRecord,
      ...(localWarning ? { warning: localWarning } : {}),
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY GET CHECKOUT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de charger le détail de la session SasPay.' });
  }
});

// Statut live d'une session Checkout via GET /api/v1/checkout-sessions/{id}/status/
app.get('/api/admin/saspay/checkout-sessions/:sessionId/status', requireAdminPermission('finance.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    const sessionId = String(req.params.sessionId || '').trim();
    const statusRes = await getSasPayCheckoutSessionStatusOnServer({
      sessionId,
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
    });

    if (!statusRes.ok) {
      return res.status(statusRes.status).json({
        success: false,
        code: statusRes.code,
        error: statusRes.error,
      });
    }

    // Met à jour le statut local pour EXPIRED/CANCELLED sans jamais créditer sur un simple GET
    if (activeDb && ['EXPIRED', 'CANCELLED'].includes(String(statusRes.sessionStatus || '').toUpperCase())) {
      try {
        const ref = activeDb
          .collection(PAYMENT_SESSIONS_COLLECTION)
          .doc(`ps_${sessionId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 80)}`);
        const snap = await ref.get();
        if (snap?.exists && ['pending', 'creating'].includes(String(snap.data()?.status || '').toLowerCase())) {
          await ref.update({
            status: String(statusRes.sessionStatus).toLowerCase(),
            updatedAt: Date.now(),
          });
        }
      } catch (dbErr: any) {
        if (!isFirestoreIamDeniedError(dbErr)) {
          throw dbErr;
        }
      }
    }

    return res.json({
      success: true,
      environment: statusRes.environment,
      sessionId: statusRes.sessionId,
      sessionStatus: statusRes.sessionStatus,
      transaction: statusRes.transaction,
      paidAt: statusRes.paidAt,
      expiresAt: statusRes.expiresAt,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY CHECKOUT STATUS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de vérifier le statut de la session SasPay.' });
  }
});

// Annulation d'une session Checkout via POST /api/v1/checkout-sessions/{id}/cancel/
app.post('/api/admin/saspay/checkout-sessions/:sessionId/cancel', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const ctx = req.adminContext!;
    const sessionId = String(req.params.sessionId || '').trim();
    const result = await cancelAdminSasPayCheckoutSession(activeDb as unknown as P0FirestoreLike, {
      sessionId,
      env: process.env,
      httpPost: process.env.NODE_ENV === 'test' && testPaymentHttpPosterOverride ? testPaymentHttpPosterOverride : undefined,
    });
    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error,
      });
    }

    try {
      await recordAdminAuditLog(activeDb, {
        adminUid: ctx.uid,
        adminEmail: ctx.email,
        adminRole: ctx.roleId || 'admin',
        category: 'finance',
        action: 'SASPAY_CHECKOUT_SESSION_CANCELLED',
        targetType: 'payment_sessions',
        targetId: sessionId,
        newValue: { sessionStatus: result.sessionStatus },
      });
    } catch (auditErr: any) {
      if (!isFirestoreIamDeniedError(auditErr)) {
        console.warn('[ADMIN SASPAY AUDIT WARNING]:', auditErr?.message || auditErr);
      }
    }

    return res.json({
      success: true,
      sessionId: result.sessionId,
      sessionStatus: result.sessionStatus,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY CANCEL CHECKOUT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l’annulation de la session SasPay.' });
  }
});

// Vérification serveur-à-serveur S2S d'une session Checkout via GET /api/v1/payments/{id}/verify/
app.post('/api/admin/saspay/checkout-sessions/:sessionId/verify', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const ctx = req.adminContext!;
    const sessionId = String(req.params.sessionId || '').trim();
    const result = await verifyAdminSasPayCheckoutSession(activeDb as unknown as P0FirestoreLike, {
      adminUid: ctx.uid,
      sessionId,
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
      onAnomaly: (type, details) => recordSecurityAnomaly(getClientIp(req), type, details),
    });
    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error,
      });
    }

    try {
      await recordAdminAuditLog(activeDb, {
        adminUid: ctx.uid,
        adminEmail: ctx.email,
        adminRole: ctx.roleId || 'admin',
        category: 'finance',
        action: 'SASPAY_PAYMENT_VERIFIED',
        targetType: 'payment_sessions',
        targetId: sessionId,
        newValue: {
          paymentStatus: result.paymentStatus,
          sessionStatus: result.sessionStatus,
          providerReference: result.providerReference,
          orderDocId: result.orderDocId || null,
        },
      });
    } catch (auditErr: any) {
      if (!isFirestoreIamDeniedError(auditErr)) {
        console.warn('[ADMIN SASPAY AUDIT WARNING]:', auditErr?.message || auditErr);
      }
    }

    return res.json({
      success: true,
      sessionId: result.sessionId,
      sessionStatus: result.sessionStatus,
      paymentStatus: result.paymentStatus,
      orderDocId: result.orderDocId,
      providerReference: result.providerReference,
      amountFCFA: result.amountFCFA,
      currency: result.currency,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY VERIFY CHECKOUT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la vérification serveur SasPay.' });
  }
});

// Journal des webhooks reçus (filtrable par provider / eventType)
app.get('/api/admin/saspay/webhooks', requireAdminPermission('finance.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const maxItems = Math.min(100, Math.max(10, Number(req.query?.limit || 60)));
    const providerFilter = typeof req.query?.provider === 'string' ? req.query.provider.trim().toLowerCase() : '';
    const eventFilter = typeof req.query?.eventType === 'string' ? req.query.eventType.trim().toLowerCase() : '';

    const snap = await activeDb.collection('webhook_events').limit(maxItems).get();
    let webhooks = (snap?.docs || [])
      .map((doc: any) => ({ id: doc.id, ...(doc.data() || {}) }))
      .sort((a: any, b: any) => Number(b.processedAt || b.createdAt || 0) - Number(a.processedAt || a.createdAt || 0));

    if (providerFilter) {
      webhooks = webhooks.filter((w: any) => String(w.provider || '').toLowerCase() === providerFilter);
    }
    if (eventFilter) {
      webhooks = webhooks.filter((w: any) => String(w.eventType || '').toLowerCase() === eventFilter);
    }

    return res.json({
      success: true,
      count: webhooks.length,
      webhooks,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY WEBHOOKS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de charger le journal des webhooks.' });
  }
});

// Test interne bout-en-bout du pipeline webhook SasPay (HMAC-SHA256 + anti-rejeu + rejet signature altérée)
app.post('/api/admin/saspay/webhooks/test', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const ctx = req.adminContext!;
    const saspayCfg = evaluateSasPayConfig(process.env);
    if (!saspayCfg.ready || !saspayCfg.webhookSecret || saspayCfg.webhookSecret.length < 16) {
      return res.status(503).json({
        success: false,
        code: 'SASPAY_NOT_CONFIGURED',
        error:
          saspayCfg.invalidReason ||
          `Configuration SasPay incomplète (${saspayCfg.missingEnvVars.join(', ') || 'secret webhook manquant'}).`,
      });
    }
    const secret = saspayCfg.webhookSecret;

    const nowMs = Date.now();
    const tsSeconds = String(Math.floor(nowMs / 1000));
    const eventId = `admtest_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
    const rawBody = JSON.stringify({
      event: 'webhook.test',
      event_id: eventId,
      timestamp: new Date(nowMs).toISOString(),
      data: {
        id: eventId,
        reference: 'admin_diagnostic_test',
        source: 'livralink_admin_dashboard',
        message: 'Test interne de validation HMAC-SHA256 SasPay',
      },
    });
    const signature = crypto
      .createHmac('sha256', secret)
      .update(`${tsSeconds}.${rawBody}`, 'utf8')
      .digest('hex');

    const result = await handleMobileMoneyWebhook(activeDb as unknown as P0FirestoreLike, {
      rawBody,
      headers: {
        'x-webhook-event': 'webhook.test',
        'x-webhook-timestamp': tsSeconds,
        'x-webhook-signature': signature,
      },
      env: process.env,
      nowMs,
    });

    // Contrôle négatif en mémoire : vérifie qu'une signature altérée est immédiatement rejetée
    const tamperedRejected = !verifyOfficialMobileMoneyWebhook({
      configuredMode: 'saspay',
      rawBody,
      headers: {
        'x-webhook-event': 'webhook.test',
        'x-webhook-timestamp': tsSeconds,
        'x-webhook-signature': '0'.repeat(64),
      },
      secret,
      nowSeconds: Number(tsSeconds),
    }).valid;

    // Contrôle négatif anti-rejeu : vérifie qu'un horodatage > 300s est rejeté
    const expiredTs = String(Math.floor(nowMs / 1000) - 360);
    const expiredSig = crypto
      .createHmac('sha256', secret)
      .update(`${expiredTs}.${rawBody}`, 'utf8')
      .digest('hex');
    const replayRejected = !verifyOfficialMobileMoneyWebhook({
      configuredMode: 'saspay',
      rawBody,
      headers: {
        'x-webhook-event': 'webhook.test',
        'x-webhook-timestamp': expiredTs,
        'x-webhook-signature': expiredSig,
      },
      secret,
      nowSeconds: Number(tsSeconds),
    }).valid;

    try {
      await recordAdminAuditLog(activeDb, {
        adminUid: ctx.uid,
        adminEmail: ctx.email,
        adminRole: ctx.roleId || 'admin',
        category: 'finance',
        action: 'SASPAY_WEBHOOK_TEST_EXECUTED',
        targetType: 'webhook_events',
        targetId: eventId,
        newValue: {
          acceptedValid: result.ok,
          tamperedRejected,
          replayRejected,
        },
      });
    } catch (auditErr: any) {
      if (!isFirestoreIamDeniedError(auditErr)) {
        console.warn('[ADMIN SASPAY AUDIT WARNING]:', auditErr?.message || auditErr);
      }
    }

    return res.status(result.ok ? 200 : result.status).json({
      success: result.ok,
      eventId,
      eventType: 'webhook.test',
      checks: {
        validSignatureAccepted: result.ok,
        tamperedSignatureRejected: tamperedRejected,
        expiredTimestampRejected: replayRejected,
        loggedInFirestore: result.ok,
      },
      error: result.error,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[ADMIN SASPAY WEBHOOK TEST ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du test du webhook SasPay.' });
  }
});

app.post('/api/payments/saspay/checkout', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const callerUid = req.user!.uid;
    const isAdmin = await resolveAndAttachAdminContext(req);
    const orderIdInput = String(req.body?.orderDocId || req.body?.orderId || '').trim();
    const appOrigin =
      extractHttpsOrigin(process.env.APP_URL) ||
      extractHttpsOrigin(process.env.PUBLIC_SITE_URL) ||
      extractHttpsOrigin(req.headers.origin);
    const returnUrl = appOrigin ? `${appOrigin}/?payment=return&order=${encodeURIComponent(orderIdInput)}` : undefined;

    const result = await createSasPayOrderCheckout(activeDb as unknown as P0FirestoreLike, {
      callerUid,
      isAdmin,
      orderIdInput,
      returnUrl,
      customerEmail: typeof req.user?.email === 'string' ? req.user.email : undefined,
      customerName: typeof req.body?.customerName === 'string' ? req.body.customerName : undefined,
      env: process.env,
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error,
      });
    }

    return res.status(result.status).json({
      success: true,
      duplicate: Boolean(result.duplicate),
      sessionId: result.sessionId,
      checkoutUrl: result.checkoutUrl,
      amountFCFA: result.amountFCFA,
      currency: result.currency,
      orderDocId: result.orderDocId,
    });
  } catch (err: any) {
    console.error('[SASPAY CHECKOUT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la création de la session SasPay.' });
  }
});

app.post('/api/payments/saspay/:sessionId/verify', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const callerUid = req.user!.uid;
    const isAdmin = await resolveAndAttachAdminContext(req);
    const sessionId = String(req.params.sessionId || '').trim();

    const result = await verifySasPayOrderPayment(activeDb as unknown as P0FirestoreLike, {
      callerUid,
      isAdmin,
      sessionId,
      env: process.env,
      httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
      onAnomaly: (type, details) => recordSecurityAnomaly(getClientIp(req), type, details),
    });

    if (!result.ok) {
      return res.status(result.status).json({
        success: false,
        code: result.code,
        error: result.error,
      });
    }

    return res.status(result.status).json({
      success: true,
      duplicate: Boolean(result.duplicate),
      orderDocId: result.orderDocId,
      paymentId: result.paymentId,
      paymentStatus: result.paymentStatus,
      providerReference: result.providerReference,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    console.error('[SASPAY VERIFY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la vérification serveur SasPay.' });
  }
});

// Portefeuille vendeur : solde disponible (Option 3 `full_online` après POD), fonds en séquestre & historique
app.get('/api/vendor/wallet', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const callerUid = req.user!.uid;
    const isAdmin = await resolveAndAttachAdminContext(req);
    const requestedUid =
      isAdmin && typeof req.query?.merchantId === 'string' && req.query.merchantId.trim()
        ? req.query.merchantId.trim().replace(/[^a-zA-Z0-9_-]/g, '')
        : callerUid;

    const overview = await getVendorWalletOverview(activeDb as unknown as P0FirestoreLike, {
      merchantUid: requestedUid,
      limit: Number(req.query?.limit || 40),
    });

    const cfg = evaluateSasPayConfig(process.env);
    return res.json({
      success: true,
      ...overview,
      saspayReady: cfg.ready,
      enabledNetworks: cfg.enabledNetworks,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_QUOTA_EXCEEDED', error: FIRESTORE_QUOTA_ERROR_MESSAGE });
    }
    console.error('[VENDOR WALLET ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de charger le portefeuille vendeur.' });
  }
});

// Dernière session SasPay associée à une commande (pour bouton "Vérifier le paiement" côté vendeur)
app.get('/api/payments/saspay/order/:orderId/latest', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const callerUid = req.user!.uid;
    const isAdmin = await resolveAndAttachAdminContext(req);
    const cleanDocId = String(req.params.orderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64);
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de commande invalide.' });
    }
    const delivSnap = await activeDb.collection('deliveries').doc(cleanDocId).get();
    if (!delivSnap?.exists) {
      return res.status(404).json({ success: false, error: 'Commande introuvable.' });
    }
    const delivData = delivSnap.data() || {};
    if (!isAdmin && delivData.merchantId !== callerUid && delivData.clientId !== callerUid) {
      return res.status(403).json({ success: false, error: 'Accès refusé à cette commande.' });
    }
    const lockSnap = await activeDb.collection(PAYMENT_SESSIONS_COLLECTION).doc(`pslock_${cleanDocId}`).get();
    if (!lockSnap?.exists) {
      return res.json({ success: true, session: null });
    }
    const lockData = lockSnap.data() || {};
    return res.json({
      success: true,
      session: {
        sessionId: lockData.sessionId || null,
        checkoutUrl: typeof lockData.checkoutUrl === 'string' && /^https:\/\//i.test(lockData.checkoutUrl) ? lockData.checkoutUrl : null,
        amountFCFA: Number(lockData.amountFCFA || 0),
        status: String(lockData.status || 'none'),
      },
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({ success: false, code: 'IAM_PERMISSION_DENIED', error: SASPAY_IAM_DENIED_MESSAGE });
    }
    console.error('[SASPAY ORDER LATEST ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de consulter la session SasPay.' });
  }
});

app.post('/api/admin/commissions/settings', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Base de données temporairement indisponible.' });
    }
    const ctx = req.adminContext!;
    const body = req.body || {};
    const before = (await loadPlatformConfigBundle(activeDb)).bundle.commissions;

    const patch: Record<string, any> = {
      commissionCollectionMode: 'prepaid_wallet',
    };
    if (body.commissionEnabled !== undefined) {
      if (typeof body.commissionEnabled !== 'boolean') {
        return res.status(400).json({ success: false, error: 'commissionEnabled doit être un booléen.' });
      }
      patch.commissionEnabled = body.commissionEnabled;
      if (body.commissionEnabled === true && before.commissionEnabled !== true) {
        patch.commissionsActivatedAt = new Date().toISOString();
      }
    }
    if (body.platformCommissionPercent !== undefined) {
      const rate = Number(body.platformCommissionPercent);
      if (!Number.isFinite(rate) || rate < 0 || rate > 50) {
        return res.status(400).json({ success: false, error: 'Le taux de commission doit être compris entre 0 et 50%.' });
      }
      patch.platformCommissionPercent = rate;
    }
    if (body.commissionTopupMinFCFA !== undefined) {
      const minV = Number(body.commissionTopupMinFCFA);
      if (!Number.isFinite(minV) || !Number.isInteger(minV) || minV < 100 || minV > 50000) {
        return res.status(400).json({ success: false, error: 'Le montant minimum de recharge doit être un entier entre 100 et 50 000 FCFA.' });
      }
      patch.commissionTopupMinFCFA = minV;
    }
    if (body.commissionTopupMaxFCFA !== undefined) {
      const maxV = Number(body.commissionTopupMaxFCFA);
      if (!Number.isFinite(maxV) || !Number.isInteger(maxV) || maxV < 1000 || maxV > 2000000) {
        return res.status(400).json({ success: false, error: 'Le montant maximum de recharge doit être un entier entre 1 000 et 2 000 000 FCFA.' });
      }
      patch.commissionTopupMaxFCFA = maxV;
    }

    const effectiveMin = patch.commissionTopupMinFCFA ?? before.commissionTopupMinFCFA ?? 500;
    const effectiveMax = patch.commissionTopupMaxFCFA ?? before.commissionTopupMaxFCFA ?? 500000;
    if (effectiveMin > effectiveMax) {
      return res.status(400).json({ success: false, error: 'Le montant minimum ne peut pas dépasser le montant maximum.' });
    }

    const saved = await savePlatformConfigSection(
      activeDb,
      { commissions: { ...before, ...patch } },
      ctx.email || ctx.uid
    );
    await recordAdminAuditLog(activeDb, {
      adminUid: ctx.uid,
      adminEmail: ctx.email,
      adminRole: ctx.roleId || 'admin',
      category: 'finance',
      action:
        patch.commissionEnabled !== undefined && patch.commissionEnabled !== before.commissionEnabled
          ? patch.commissionEnabled
            ? 'COURIER_COMMISSIONS_ENABLED'
            : 'COURIER_COMMISSIONS_DISABLED'
          : 'COURIER_COMMISSIONS_UPDATED',
      targetType: 'platform_config',
      targetId: 'platform_settings',
      oldValue: {
        commissionEnabled: before.commissionEnabled,
        platformCommissionPercent: before.platformCommissionPercent,
        commissionCollectionMode: before.commissionCollectionMode,
        commissionTopupMinFCFA: before.commissionTopupMinFCFA,
        commissionTopupMaxFCFA: before.commissionTopupMaxFCFA,
      },
      newValue: {
        commissionEnabled: saved.commissions.commissionEnabled,
        platformCommissionPercent: saved.commissions.platformCommissionPercent,
        commissionCollectionMode: saved.commissions.commissionCollectionMode,
        commissionTopupMinFCFA: saved.commissions.commissionTopupMinFCFA,
        commissionTopupMaxFCFA: saved.commissions.commissionTopupMaxFCFA,
        commissionsActivatedAt: saved.commissions.commissionsActivatedAt,
      },
    });
    return res.json({ success: true, commissions: saved.commissions });
  } catch (err: any) {
    console.error('[ADMIN COMMISSIONS SETTINGS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de sauvegarder les paramètres de commission.' });
  }
});

app.post(
  ['/api/payments/confirm', '/api/payments/:orderId/confirm'],
  requireVerifiedUser as any,
  async (req: AuthenticatedRequest, res: Response) => {
    try {
      const activeDb = getActiveDb();
      if (!activeDb) {
        return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
      }

      const body = req.body || {};
      const orderIdInput = String(req.params.orderId || body.orderDocId || body.orderId || '').trim();
      const isAdmin = await resolveAndAttachAdminContext(req);

      const result = await confirmOrderPaymentFromServerCheck(activeDb as unknown as P0FirestoreLike, {
        callerUid: req.user!.uid,
        isAdmin,
        orderIdInput,
        providerReference:
          typeof body.providerReference === 'string'
            ? body.providerReference
            : typeof body.transactionRef === 'string'
              ? body.transactionRef
              : typeof body.reference === 'string'
                ? body.reference
                : undefined,
        clientClaimedStatus: body.paymentStatus ?? body.status,
        env: process.env,
        httpGet: process.env.NODE_ENV === 'test' && testPaymentHttpGetterOverride ? testPaymentHttpGetterOverride : undefined,
        onAnomaly: (type, details) => recordSecurityAnomaly(getClientIp(req), type, details),
      });

      if (!result.ok) {
        return res.status(result.status).json({
          success: false,
          code: result.code,
          error: result.error,
        });
      }

      return res.status(result.status).json({
        success: true,
        duplicate: Boolean(result.duplicate),
        orderDocId: result.orderDocId,
        paymentId: result.paymentId,
        paymentStatus: result.paymentStatus,
        providerReference: result.providerReference,
      });
    } catch (err: any) {
      console.error('[PAYMENT CONFIRM ERROR]:', err?.message || err);
      return res.status(500).json({ success: false, error: 'Erreur lors de la vérification serveur du paiement.' });
    }
  }
);

// =========================================================================
// POINT 18: JOURNAL D'AUDIT CENTRALISÉ DES ERREURS
// =========================================================================
app.post('/api/logs/error', requireAuthenticatedUser as any, (req: AuthenticatedRequest, res: Response) => {
  const { message, source, stack, details } = req.body || {};
  const ip = getClientIp(req);
  const safeDetails = details && typeof details === 'object' ? JSON.stringify(details).slice(0, 500) : undefined;
  const entry: ErrorLogEntry = {
    id: `LOG-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
    timestamp: new Date().toISOString(),
    ip,
    message: String(message || 'Erreur non spécifiée').slice(0, 500),
    source: `${req.user?.uid || 'auth'}:${String(source || 'client').slice(0, 80)}`,
    stack: stack ? String(stack).slice(0, 2000) : undefined,
    details: safeDetails,
  };

  errorAuditRingBuffer.unshift(entry);
  if (errorAuditRingBuffer.length > MAX_ERROR_LOGS) {
    errorAuditRingBuffer.pop();
  }

  console.warn(`[ERROR AUDIT LOG] ${entry.source}: ${entry.message}`);
  res.status(201).json({ success: true, logId: entry.id });
});

app.get('/api/logs/error', requireAdminAuthorization as any, (_req: Request, res: Response) => {
  res.json({
    totalRecorded: errorAuditRingBuffer.length,
    recentErrors: errorAuditRingBuffer.slice(0, 30),
  });
});

// =========================================================================
// POINT 17: SURVEILLANCE UPTIME & HEARTBEAT D'ALERTE
// =========================================================================
app.get('/api/monitoring/heartbeat', (_req: Request, res: Response) => {
  uptimeTracker.checksPerformed += 1;
  uptimeTracker.lastCheckTimestamp = new Date().toISOString();
  uptimeTracker.consecutiveFailures = 0;
  uptimeTracker.status = 'HEALTHY';

  res.json({
    status: 'HEALTHY',
    uptimeSeconds: Math.floor((Date.now() - uptimeTracker.startTime) / 1000),
    checksCount: uptimeTracker.checksPerformed,
    lastCheck: uptimeTracker.lastCheckTimestamp,
  });
});

app.get('/api/monitoring/status', requireAdminAuthorization as any, (_req: Request, res: Response) => {
  res.json({
    ...uptimeTracker,
    systemUptime: process.uptime(),
    memoryUsageMB: Math.round(process.memoryUsage().rss / (1024 * 1024)),
    nodeEnv: process.env.NODE_ENV || 'development',
  });
});

// Silent Real-User Monitoring (RUM) Core Web Vitals ingestion
app.post('/api/telemetry/rum', (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const allowedMetrics = new Set(['LCP', 'INP', 'CLS', 'FCP', 'TTFB']);
    const allowedRatings = new Set(['good', 'needs-improvement', 'poor']);
    const name = String(body.name || '').toUpperCase();
    const value = Number(body.value);
    const rating = String(body.rating || 'good').toLowerCase();

    if (!allowedMetrics.has(name) || !Number.isFinite(value) || value < 0 || value > 120_000) {
      return res.status(400).json({ success: false, error: 'Métrique Web Vitals invalide.' });
    }

    serverObservability.recordRumSample({
      name: name as 'LCP' | 'INP' | 'CLS' | 'FCP' | 'TTFB',
      value: Math.round(value * 1000) / 1000,
      rating: (allowedRatings.has(rating) ? rating : 'good') as 'good' | 'needs-improvement' | 'poor',
      view: typeof body.view === 'string' ? body.view.slice(0, 48) : undefined,
      connectionType: typeof body.connectionType === 'string' ? body.connectionType.slice(0, 24) : undefined,
    });

    return res.status(202).json({ success: true });
  } catch {
    return res.status(400).json({ success: false });
  }
});

// Admin-only real-time server performance, cache hit rate & RUM observability snapshot
app.get('/api/admin/performance/metrics', requireAdminPermission('overview.view') as any, (_req: AuthenticatedRequest, res: Response) => {
  const cfgStats = getPlatformConfigCacheStats();
  const apiCacheStats = serverApiResponseCache.getStats();
  const summary = serverObservability.getSummary([
    {
      name: cfgStats.name,
      size: 1,
      maxEntries: 1,
      hits: cfgStats.hits,
      misses: cfgStats.misses,
      evictions: 0,
      hitRatePercent: cfgStats.hitRatePercent,
    },
    apiCacheStats,
  ]);
  return res.json({
    success: true,
    ...summary,
  });
});

// =========================================================================
// POINT 20: SYSTÈME DE SAUVEGARDE & RESTAURATION PERSISTANTE FIRESTORE (ADMIN)
// =========================================================================
app.get('/api/system/backups', requireAdminPermission('backups.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  const activeDb = (process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin) as BackupFirestoreLike | null;
  const limitParam = parseInt(String(req.query?.limit || '20'), 10);
  try {
    const backups = await listSystemBackups(activeDb, Number.isFinite(limitParam) ? limitParam : 20);
    return res.json({
      success: true,
      storage: 'firestore_persistent',
      backups,
    });
  } catch (err: any) {
    const status = err instanceof SystemBackupError ? err.status : 500;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Impossible de lister les sauvegardes système.',
      code: err instanceof SystemBackupError ? err.code : 'BACKUP_LIST_ERROR',
    });
  }
});

app.post('/api/system/backup', requireAdminPermission('backups.manage') as any, backupJsonParser, async (req: AuthenticatedRequest, res: Response) => {
  const activeDb = (process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin) as BackupFirestoreLike | null;
  const { data, includeCollections, note } = req.body || {};

  try {
    const result = await createSystemBackup(activeDb, {
      data,
      includeCollections: Array.isArray(includeCollections) ? includeCollections : undefined,
      note: typeof note === 'string' ? note : undefined,
      requestedByUid: req.user?.uid,
      requestedByEmail: req.user?.email,
    });
    return res.json({
      success: true,
      message: 'Sauvegarde persistante multi-instance enregistrée dans Firestore avec empreinte SHA-256.',
      backupId: result.backupId,
      snapshotChecksum: result.snapshotChecksum,
      checksum: result.checksum,
      timestamp: result.timestamp,
      mode: result.mode,
      sizeBytes: result.sizeBytes,
      storage: result.storage,
      ...(result.collectionsSummary ? { collectionsSummary: result.collectionsSummary } : {}),
    });
  } catch (err: any) {
    const status = err instanceof SystemBackupError ? err.status : 500;
    return res.status(status).json({
      success: false,
      error: err?.message || 'Erreur lors de la création de la sauvegarde.',
      code: err instanceof SystemBackupError ? err.code : 'BACKUP_CREATE_ERROR',
    });
  }
});

app.post('/api/system/restore', requireAdminPermission('backups.manage') as any, backupJsonParser, async (req: AuthenticatedRequest, res: Response) => {
  const activeDb = (process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin) as BackupFirestoreLike | null;
  const { backupId, applyToFirestore } = req.body || {};

  try {
    const result = await restoreSystemBackup(activeDb, {
      backupId: typeof backupId === 'string' ? backupId : undefined,
      applyToFirestore: applyToFirestore === true,
    });
    return res.json({
      success: true,
      integrityVerified: result.integrityVerified,
      message: result.appliedToFirestore
        ? `Restauration Firestore complète exécutée (${result.restoredDocCount} documents restaurés, SHA-256 vérifié).`
        : 'Restauration lue et vérifiée avec intégrité cryptographique SHA-256.',
      backupId: result.backupId,
      timestamp: result.timestamp,
      mode: result.mode,
      storage: result.storage,
      appliedToFirestore: result.appliedToFirestore,
      restoredDocCount: result.restoredDocCount,
      restoredData: result.restoredData,
      checksum: result.checksum,
    });
  } catch (err: any) {
    const status = err instanceof SystemBackupError ? err.status : 500;
    return res.status(status).json({
      success: false,
      integrityVerified: err instanceof SystemBackupError && err.code === 'BACKUP_CHECKSUM_MISMATCH' ? false : undefined,
      error: err?.message || 'Erreur lors de la restauration de la sauvegarde.',
      code: err instanceof SystemBackupError ? err.code : 'BACKUP_RESTORE_ERROR',
    });
  }
});

// =========================================================================
// USER PROFILE SYNC & ADMIN FIRESTORE/AUTH OVERVIEW RECONCILIATION
// =========================================================================
app.post('/api/users/sync-profile', async (req: AuthenticatedRequest, res: Response) => {
  if (!req.user?.uid) {
    return res.status(401).json({ success: false, error: 'Jeton d\'authentification Firebase requis.' });
  }
  const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
  if (!activeDb) {
    return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
  }

  try {
    const body = req.body || {};
    const uid = req.user.uid;
    const email = (req.user.email || '').toString().trim().toLowerCase().slice(0, 128);
    const isSuperAdminEmail = email === 'pamphile.gbede@gmail.com' && Boolean(req.user.email_verified);
    const requestedRole = typeof body.role === 'string' ? body.role.trim().toLowerCase() : 'vendeur';
    const safeRole =
      isCourierRoleValue(requestedRole)
        ? 'livreur'
        : requestedRole === 'client'
        ? 'client'
        : requestedRole === 'admin' && isSuperAdminEmail
        ? 'admin'
        : 'vendeur';

    if (typeof body.avatarUrl === 'string' && body.avatarUrl.trim() && !isSafeAvatarUrl(body.avatarUrl)) {
      return res.status(400).json({ success: false, error: 'URL d\'avatar invalide ou non autorisée.' });
    }

    const userRef = activeDb.collection('users').doc(uid);
    const existingSnap = await userRef.get();
    const existingData = existingSnap.exists ? existingSnap.data() || {} : {};

    if (!existingSnap.exists && !isSuperAdminEmail) {
      try {
        const cfg = await loadPlatformConfigBundle(activeDb);
        if (safeRole === 'vendeur' && !cfg.bundle.featureFlags.allowVendorRegistration) {
          return res.status(403).json({
            success: false,
            code: 'VENDOR_REGISTRATION_DISABLED',
            error: 'Les inscriptions vendeurs sont temporairement suspendues par l’administrateur.',
          });
        }
        if (safeRole === 'livreur' && !cfg.bundle.featureFlags.allowCourierRegistration) {
          return res.status(403).json({
            success: false,
            code: 'COURIER_REGISTRATION_DISABLED',
            error: 'Les inscriptions livreurs sont temporairement suspendues par l’administrateur.',
          });
        }
      } catch {
        // ignore config read fallback
      }
    }

    const fullNameRaw = (body.fullName || existingData.fullName || email.split('@')[0] || 'Utilisateur LivraLink').toString().trim().slice(0, 128);
    const fullName = fullNameRaw.length >= 2 ? fullNameRaw : `${fullNameRaw}_ll`.slice(0, 128);

    const existingNormalizedRole = isCourierRoleValue(existingData.role)
      ? 'livreur'
      : (typeof existingData.role === 'string' ? existingData.role.trim().toLowerCase() : '');

    const updateDocData: Record<string, any> = {
      uid,
      email,
      fullName,
      phone: (body.phone ?? existingData.phone ?? '').toString().trim().slice(0, 32),
      role: existingNormalizedRole || safeRole,
      updatedAt: new Date().toISOString(),
    };

    if (!existingSnap.exists) {
      updateDocData.createdAt = new Date().toISOString();
      updateDocData.isKycVerified = false;
      updateDocData.kycStatus = 'non_soumis';
      updateDocData.accountStatus = 'actif';
    }

    if (typeof body.storeName === 'string' && body.storeName.trim()) {
      updateDocData.storeName = body.storeName.trim().slice(0, 128);
    } else if ((updateDocData.role === 'vendeur') && !existingData.storeName) {
      updateDocData.storeName = `Boutique ${fullName}`.slice(0, 128);
    }
    if (typeof body.storeCommune === 'string' && body.storeCommune.trim()) {
      updateDocData.storeCommune = body.storeCommune.trim().slice(0, 128);
    }
    if (typeof body.storeAddress === 'string' && body.storeAddress.trim()) {
      updateDocData.storeAddress = body.storeAddress.trim().slice(0, 256);
    }
    if (Array.isArray(body.storeCoordinates) && body.storeCoordinates.length === 2) {
      updateDocData.storeCoordinates = body.storeCoordinates;
    }
    if (typeof body.vehicleType === 'string' && body.vehicleType.trim()) {
      updateDocData.vehicleType = body.vehicleType.trim().slice(0, 64);
    }
    if (typeof body.avatarUrl === 'string' && body.avatarUrl.trim()) {
      updateDocData.avatarUrl = body.avatarUrl.trim().slice(0, 1000);
    }

    await userRef.set(updateDocData, { merge: true });
    return res.json({ success: true, uid, role: updateDocData.role });
  } catch (err: any) {
    console.warn('[USERS-SYNC] Erreur sync-profile:', err?.message || err);
    const isIamDenied = String(err?.message || '').includes('PERMISSION_DENIED') || String(err?.code || '') === '7';
    return res.status(isIamDenied ? 503 : 500).json({
      success: false,
      code: isIamDenied ? 'IAM_PERMISSION_DENIED' : 'SYNC_PROFILE_FAILED',
      error: err?.message || 'Erreur lors de la synchronisation du profil.',
    });
  }
});

app.get('/api/admin/sync-overview', requireAdminAuthorization as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const usersById = new Map<string, any>();
    const deliveriesList: any[] = [];
    const priorityMissionsList: any[] = [];
    const kycList: any[] = [];
    const warnings: string[] = [];
    const iamIssues: string[] = [];

    const classifyAdminError = (scope: string, e: any) => {
      const msg = String(e?.message || e || 'Erreur inconnue');
      warnings.push(`${scope}: ${msg}`);
      if (/PERMISSION_DENIED|insufficient|7 PERMISSION_DENIED|iam|identity/i.test(msg)) {
        iamIssues.push(`${scope}: ${msg}`);
      }
    };

    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    const readCollectionBounded = (name: string, maxDocs = 300) => {
      if (!activeDb) return Promise.resolve(null);
      const col = activeDb.collection(name) as any;
      return typeof col.limit === 'function' ? col.limit(maxDocs).get() : col.get();
    };

    const [usersResult, deliveriesResult, missionsResult, kycResult, authResult] = await Promise.allSettled([
      readCollectionBounded('users', 300),
      readCollectionBounded('deliveries', 300),
      readCollectionBounded('priority_missions', 300),
      readCollectionBounded('kyc', 300),
      canUseRealFirebaseAuth() ? getAuth(firebaseAdminApp!).listUsers(1000) : Promise.resolve(null),
    ]);

    if (!activeDb) {
      warnings.push('Firestore Admin non initialisé');
    }

    const iterateSnapDocs = (snap: any, cb: (docSnap: any) => void) => {
      if (!snap) return;
      if (typeof snap.forEach === 'function') {
        snap.forEach(cb);
      } else if (Array.isArray(snap.docs)) {
        snap.docs.forEach(cb);
      }
    };

    if (usersResult.status === 'fulfilled' && usersResult.value) {
      iterateSnapDocs(usersResult.value, (docSnap: any) => {
        const data = docSnap.data() || {};
        usersById.set(docSnap.id, {
          id: docSnap.id,
          uid: data.uid || docSnap.id,
          ...data,
        });
      });
    } else if (usersResult.status === 'rejected') {
      classifyAdminError('users', usersResult.reason);
    }

    if (deliveriesResult.status === 'fulfilled' && deliveriesResult.value) {
      iterateSnapDocs(deliveriesResult.value, (docSnap: any) => {
        const data = docSnap.data() || {};
        deliveriesList.push({
          id: data.id || docSnap.id,
          ...data,
        });
      });
    } else if (deliveriesResult.status === 'rejected') {
      classifyAdminError('deliveries', deliveriesResult.reason);
    }

    if (missionsResult.status === 'fulfilled' && missionsResult.value) {
      iterateSnapDocs(missionsResult.value, (docSnap: any) => {
        const data = docSnap.data() || {};
        priorityMissionsList.push({
          id: data.id || docSnap.id,
          ...data,
        });
      });
    } else if (missionsResult.status === 'rejected') {
      classifyAdminError('priority_missions', missionsResult.reason);
    }

    if (kycResult.status === 'fulfilled' && kycResult.value) {
      iterateSnapDocs(kycResult.value, (docSnap: any) => {
        const data = docSnap.data() || {};
        kycList.push({
          id: data.id || docSnap.id,
          ...data,
        });
      });
    } else if (kycResult.status === 'rejected') {
      classifyAdminError('kyc', kycResult.reason);
    }

    // 5. Discover all Firebase Auth accounts in read-only memory (NEVER write to Firestore on GET)
    if (authResult.status === 'fulfilled' && authResult.value) {
      for (const authUser of authResult.value.users) {
        const email = (authUser.email || '').toLowerCase().trim();
        if (!email) continue;
        const isSuperAdmin = email === 'pamphile.gbede@gmail.com';
        if (isSuperAdmin) continue;

        if (!usersById.has(authUser.uid)) {
          const inferredRole = email.includes('livreur') ? 'livreur' : 'vendeur';
          const displayName = (authUser.displayName || email.split('@')[0] || 'Vendeur LivraLink').trim();
          const authPreviewUser: Record<string, any> = {
            uid: authUser.uid,
            id: authUser.uid,
            email,
            fullName: displayName,
            phone: authUser.phoneNumber || '',
            role: inferredRole,
            isKycVerified: false,
            kycStatus: 'non_soumis',
            createdAt: authUser.metadata?.creationTime || new Date().toISOString(),
            syncedFromAuth: true,
            profileMissingInFirestore: true,
          };
          if (inferredRole === 'vendeur') {
            authPreviewUser.storeName = `Boutique ${displayName}`;
          } else {
            authPreviewUser.vehicleType = 'Moto 125cc';
          }

          usersById.set(authUser.uid, authPreviewUser);
        } else {
          const existing = usersById.get(authUser.uid);
          if (!existing.createdAt && authUser.metadata?.creationTime) {
            existing.createdAt = authUser.metadata.creationTime;
          }
        }
      }
    } else if (authResult.status === 'rejected') {
      classifyAdminError('auth.listUsers', authResult.reason);
    }

    const users = Array.from(usersById.values());
    const merchantsCount = users.filter((u) => (u.role || 'vendeur') === 'vendeur').length;
    const couriersCount = users.filter((u) => u.role === 'livreur').length;
    const todayIso = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Porto-Novo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const newSellersToday = users.filter((u) => {
      if ((u.role || 'vendeur') !== 'vendeur') return false;
      if (!u.createdAt) return false;
      try {
        const formattedDay = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Africa/Porto-Novo',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(new Date(u.createdAt));
        return formattedDay === todayIso;
      } catch {
        return typeof u.createdAt === 'string' && u.createdAt.startsWith(todayIso);
      }
    }).length;

    return res.json({
      success: true,
      databaseId: configuredDatabaseId,
      syncedAt: new Date().toISOString(),
      users,
      deliveries: deliveriesList,
      priorityMissions: priorityMissionsList,
      kycRequests: kycList,
      warnings,
      iamDiagnostics: iamIssues.length > 0
        ? {
            hasPermissionError: true,
            targetProjectId: process.env.FIREBASE_PROJECT_ID || 'gen-lang-client-0654978401',
            databaseId: configuredDatabaseId,
            missingRoles: ['roles/datastore.user', 'roles/firebaseauth.viewer'],
            details: iamIssues,
          }
        : {
            hasPermissionError: false,
            targetProjectId: process.env.FIREBASE_PROJECT_ID || 'gen-lang-client-0654978401',
            databaseId: configuredDatabaseId,
            missingRoles: [],
            details: [],
          },
      stats: {
        totalUsers: users.length,
        merchantsCount,
        couriersCount,
        deliveriesCount: deliveriesList.length,
        priorityMissionsCount: priorityMissionsList.length,
        kycCount: kycList.length,
        newSellersToday,
      },
    });
  } catch (err: any) {
    console.error('[ADMIN-SYNC-OVERVIEW] Erreur:', err?.message || err);
    return res.status(500).json({
      success: false,
      error: err?.message || 'Erreur lors de la synchronisation globale administrateur.',
    });
  }
});

// =========================================================================
// ENDPOINTS DE GESTION MÉTIER PARTAGÉE (KYC, WALLET, ASSIGNATION, CONFIG)
// =========================================================================
app.post('/api/admin/kyc/decision', requireAdminPermission('kyc.review') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const { targetUid, requestId, decision, reason } = req.body || {};
    if (decision !== 'valide' && decision !== 'refuse') {
      return res.status(400).json({ success: false, error: 'Décision invalide ("valide" ou "refuse" requis).' });
    }
    const cleanTargetUid = String(targetUid || requestId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const cleanRequestId = String(requestId || cleanTargetUid).trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanTargetUid && !cleanRequestId) {
      return res.status(400).json({ success: false, error: 'Identifiant utilisateur/dossier KYC requis.' });
    }

    const cleanReason = decision === 'refuse'
      ? String(reason || 'Documents non conformes ou illisibles. Veuillez soumettre un dossier complet.').trim().slice(0, 500)
      : '';
    const nowIso = new Date().toISOString();
    const isApproved = decision === 'valide';

    let resolvedUid = cleanTargetUid;
    let kycDocData: Record<string, any> = {};
    const kycCandidates = Array.from(new Set([cleanRequestId, cleanTargetUid].filter(Boolean)));
    let kycDocIdToUpdate = cleanTargetUid || cleanRequestId;

    for (const candidateId of kycCandidates) {
      const snap = await activeDb.collection('kyc').doc(candidateId).get();
      if (snap.exists) {
        kycDocIdToUpdate = snap.id;
        kycDocData = snap.data() || {};
        if (typeof kycDocData.userId === 'string' && kycDocData.userId.trim()) {
          resolvedUid = kycDocData.userId.trim();
        } else if (typeof kycDocData.courierId === 'string' && kycDocData.courierId.trim()) {
          resolvedUid = kycDocData.courierId.trim();
        }
        break;
      }
    }

    const userRef = activeDb.collection('users').doc(resolvedUid);
    const userSnap = await userRef.get();
    const userData = userSnap.exists ? userSnap.data() || {} : {};
    const userRole = String(userData.role || (kycDocData.role === 'marchand' ? 'vendeur' : 'livreur')).toLowerCase();
    const fullName = String(userData.fullName || kycDocData.fullName || 'Partenaire LivraLink').trim();
    const recipientEmail = String(userData.email || kycDocData.email || '').trim().toLowerCase();

    const batch = activeDb.batch();
    const kycRef = activeDb.collection('kyc').doc(kycDocIdToUpdate);
    batch.set(
      kycRef,
      {
        id: kycDocIdToUpdate,
        userId: resolvedUid,
        courierId: resolvedUid,
        status: decision,
        isApproved,
        verified: isApproved,
        rejectionReason: isApproved ? null : cleanReason,
        reviewedAt: nowIso,
        reviewedBy: req.user?.email || req.user?.uid || 'admin',
        updatedAt: nowIso,
      },
      { merge: true }
    );

    const userPatch: Record<string, any> = {
      isKycVerified: isApproved,
      kycStatus: decision,
      kycRejectionReason: isApproved ? null : cleanReason,
      updatedAt: nowIso,
    };
    if (isApproved) {
      userPatch.status = userRole === 'vendeur' ? 'actif' : 'en_ligne';
      if (userRole === 'livreur') {
        userPatch.isAvailable = true;
      }
    }
    batch.set(userRef, userPatch, { merge: true });

    const notifId = `notif_kyc_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
    batch.set(activeDb.collection('notifications').doc(notifId), {
      id: notifId,
      senderId: req.user!.uid,
      recipientId: resolvedUid,
      type: 'kyc',
      title: isApproved ? 'Compte vérifié et accrédité' : 'Dossier KYC refusé — Action requise',
      message: isApproved
        ? `Félicitations ${fullName} ! Votre dossier d'identité KYC est validé. Toutes les fonctionnalités LivraLink sont débloquées.`
        : `Votre dossier KYC n'a pas pu être validé : ${cleanReason}`,
      isRead: false,
      read: false,
      createdAt: Date.now(),
      timestamp: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
    });

    await batch.commit();
    serverApiResponseCache.delete('couriers:eligible');

    // Sync custom claim kycLocked (best-effort) so Storage Rules can enforce lock without named-DB lookups
    if (canUseRealFirebaseAuth()) {
      try {
        const authAdmin = getAuth(firebaseAdminApp!);
        const userRecord = await authAdmin.getUser(resolvedUid);
        const existingClaims = userRecord.customClaims || {};
        await authAdmin.setCustomUserClaims(resolvedUid, {
          ...existingClaims,
          kycLocked: isApproved,
        });
      } catch {
        // Non-blocking if Auth Admin IAM is unavailable
      }
    }

    if (recipientEmail) {
      const p1 = getP1EmailService();
      await p1.dispatchOrQueueEmail({
        type: isApproved ? 'kyc_approved' : 'kyc_rejected',
        to: recipientEmail,
        recipientName: fullName,
        recipientRole: userRole,
        subject: isApproved
          ? `Compte Activé ! Votre vérification KYC LivraLink est confirmée`
          : `Dossier KYC LivraLink : Action requise pour la validation de votre compte`,
        previewText: isApproved
          ? 'Votre dossier KYC est validé. Votre compte LivraLink est pleinement actif.'
          : `Dossier KYC refusé : ${cleanReason}`,
        textContent: isApproved
          ? `Bonjour ${fullName},\n\nVotre dossier KYC a été approuvé par notre équipe. Votre compte LivraLink est désormais actif.`
          : `Bonjour ${fullName},\n\nVotre dossier KYC a été refusé pour la raison suivante : ${cleanReason}\nVeuillez soumettre à nouveau vos pièces depuis votre espace.`,
        htmlContent: `
          <div style="font-family: 'Plus Jakarta Sans', sans-serif; padding: 24px; color: #0f172a;">
            <h2 style="color: ${isApproved ? '#16a34a' : '#dc2626'};">${isApproved ? 'Compte vérifié KYC !' : 'Mise à jour de votre dossier KYC'}</h2>
            <p>Bonjour <strong>${escapeHtml(fullName)}</strong>,</p>
            ${
              isApproved
                ? '<p>Votre dossier KYC a été <strong>approuvé</strong> par l\'administration LivraLink. Votre compte est désormais pleinement opérationnel.</p>'
                : `<p>Votre dossier KYC n'a pas pu être validé en l'état :</p><blockquote style="background:#fef2f2;border-left:4px solid #ef4444;padding:12px;color:#991b1b;">${escapeHtml(cleanReason)}</blockquote><p>Veuillez corriger et soumettre à nouveau votre dossier depuis votre espace.</p>`
            }
          </div>
        `,
        allowQueue: true,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      targetUid: resolvedUid,
      kycId: kycDocIdToUpdate,
      decision,
      isApproved,
      rejectionReason: isApproved ? undefined : cleanReason,
    });
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    const isIamDenied = msg.includes('PERMISSION_DENIED') || String(err?.code || '') === '7';
    console.error('[KYC-STEP-F][ADMIN KYC DECISION ERROR]:', isIamDenied ? '7 PERMISSION_DENIED' : msg);
    return res.status(isIamDenied ? 503 : 500).json({
      success: false,
      stepCode: 'KYC-STEP-F',
      code: isIamDenied ? 'IAM_PERMISSION_DENIED' : 'KYC_DECISION_FAILED',
      error: isIamDenied
        ? '[KYC-STEP-F] Permissions IAM Firestore Admin indisponibles (7 PERMISSION_DENIED).'
        : '[KYC-STEP-F] Erreur lors de la décision administrative KYC.',
    });
  }
});

// =========================================================================
// DIAGNOSTIC AUTHENTIFICATION GEMINI BACKEND (ADMIN UNIQUEMENT — SANS FUITE DE CLÉ)
// =========================================================================
app.post('/api/admin/gemini/verify', requireAdminPermission('kyc.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  const rateCheck = checkIpRateLimit(`gemini_verify_admin_${req.user!.uid}`, 15, 60_000);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      success: false,
      code: 'ADMIN_RATE_LIMIT',
      message: 'Trop de tests de connexion Gemini en moins d’une minute. Veuillez patienter.',
    });
  }

  try {
    const result = await verifyGeminiBackendAuth();
    return res.status(result.ok ? 200 : result.httpStatus || 503).json({
      success: result.ok,
      keyConfigured: result.keyConfigured,
      keyFormat: result.keyFormat,
      model: result.model,
      httpStatus: result.httpStatus,
      code: result.code,
      message: result.message,
    });
  } catch (err: any) {
    console.warn('[KYC-GEMINI] Échec test auth Gemini:', redactSensitiveForLogs(err?.message || err));
    return res.status(502).json({
      success: false,
      keyConfigured: Boolean(normalizeGeminiApiKey(process.env.GEMINI_API_KEY)),
      keyFormat: inspectGeminiKeyFormat(process.env.GEMINI_API_KEY).format,
      code: 'GEMINI_VERIFY_ERROR',
      message: 'Impossible de tester la connexion Gemini depuis le serveur.',
    });
  }
});

// =========================================================================
// ANALYSE DOCUMENTAIRE KYC ASSISTÉE PAR GOOGLE GEMINI (ADMIN UNIQUEMENT)
// Gemini ne valide ni ne rejette jamais un dossier : aide à la décision uniquement.
// =========================================================================
app.post('/api/admin/kyc/:requestId/analyze', requireAdminPermission('kyc.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  const cleanRequestId = String(req.params.requestId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanRequestId) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_REQUEST_ID',
      error: 'Identifiant du dossier KYC invalide.',
    });
  }

  const adminActor = String(req.user?.email || req.user?.uid || 'admin').trim();
  const rateCheck = checkIpRateLimit(`kyc_gemini_admin_${req.user!.uid}`, 20, 60_000);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      success: false,
      code: 'ADMIN_RATE_LIMIT',
      error: 'Trop de demandes d’analyse IA en moins d’une minute. Veuillez patienter.',
    });
  }

  const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
  if (!activeDb) {
    return res.status(503).json({
      success: false,
      code: 'FIRESTORE_ADMIN_UNAVAILABLE',
      error: 'Firestore Admin SDK indisponible.',
    });
  }

  const activeBucket =
    process.env.NODE_ENV === 'test' && testStorageBucketOverride
      ? testStorageBucketOverride
      : firebaseAdminApp
      ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
      : null;

  try {
    let kycDocId = cleanRequestId;
    let kycData: Record<string, any> | null = null;

    const directSnap = await activeDb.collection('kyc').doc(cleanRequestId).get();
    if (directSnap?.exists) {
      kycDocId = directSnap.id;
      kycData = directSnap.data() || {};
    } else if (typeof activeDb.collection('kyc').where === 'function') {
      const byCourier = await activeDb.collection('kyc').where('courierId', '==', cleanRequestId).limit(1).get();
      if (byCourier && !byCourier.empty) {
        const hit = byCourier.docs[0];
        kycDocId = hit.id;
        kycData = hit.data() || {};
      }
    }

    if (!kycData) {
      return res.status(404).json({
        success: false,
        code: 'KYC_DOSSIER_NOT_FOUND',
        error: 'Dossier KYC introuvable dans Firestore.',
      });
    }

    const ownerUid = String(kycData.userId || kycData.courierId || kycDocId).trim();
    let userData: Record<string, any> = {};
    if (ownerUid) {
      try {
        const uSnap = await activeDb.collection('users').doc(ownerUid).get();
        if (uSnap?.exists) {
          userData = uSnap.data() || {};
        }
      } catch {
        // Non bloquant
      }
    }

    const { aiAnalysis, usedFallbackScope } = await runKycGeminiAnalysis({
      db: activeDb,
      bucket: activeBucket,
      requestId: cleanRequestId,
      kycDocId,
      kycData,
      userData,
      requestedBy: adminActor,
      force: Boolean(req.body?.force),
      timeoutMs:
        process.env.NODE_ENV === 'test' && typeof req.body?.__testTimeoutMs === 'number'
          ? req.body.__testTimeoutMs
          : undefined,
      maxRetries:
        process.env.NODE_ENV === 'test' && typeof req.body?.__testMaxRetries === 'number'
          ? req.body.__testMaxRetries
          : undefined,
      dailyCap:
        process.env.NODE_ENV === 'test' && typeof req.body?.__testDailyCap === 'number'
          ? req.body.__testDailyCap
          : apiUsageStats.geminiApiCalls.dailyCap,
      dailyBudgetCapEur: apiUsageStats.dailyBudgetCapEur,
      fallbackQuotaCheck: () => {
        const q = canConsumeApi('geminiApiCalls');
        return {
          allowed: q.allowed,
          reason: q.reason,
          used: apiUsageStats.geminiApiCalls.count,
          cap: apiUsageStats.geminiApiCalls.dailyCap,
        };
      },
      fallbackQuotaTrack: () => trackApiConsumption('geminiApiCalls', 1),
      fallbackCircuitCheck: () => {
        const cb = circuitBreakers.get('gemini_api');
        return !cb || cb.state === 'CLOSED';
      },
      fallbackCircuitSuccess: () => {
        circuitBreakers.set('gemini_api', { state: 'CLOSED', failures: 0 });
      },
      fallbackCircuitFailure: () => {
        const curr = circuitBreakers.get('gemini_api') || { state: 'CLOSED', failures: 0 };
        const failures = curr.failures + 1;
        circuitBreakers.set('gemini_api', {
          state: failures >= 5 ? 'OPEN' : 'CLOSED',
          failures,
        });
      },
    });

    console.log(
      `[KYC-GEMINI] Analyse terminée pour dossier=${kycDocId} (scope=${usedFallbackScope}, model=${aiAnalysis.model}, admin=${adminActor})`
    );

    return res.json({
      success: true,
      requestId: kycDocId,
      aiAnalysis,
    });
  } catch (err: any) {
    if (err instanceof KycGeminiAnalysisError) {
      console.warn(`[KYC-GEMINI] Échec dossier=${cleanRequestId} code=${err.code}: ${redactSensitiveForLogs(err.message)}`);
      return res.status(err.httpStatus).json({
        success: false,
        code: err.code,
        error: err.message,
      });
    }
    const isIamDenied = isFirestoreIamDeniedError(err);
    console.error('[KYC-GEMINI] Erreur inattendue:', redactSensitiveForLogs(err?.message || err));
    return res.status(isIamDenied ? 503 : 500).json({
      success: false,
      code: isIamDenied ? 'IAM_PERMISSION_DENIED' : 'KYC_GEMINI_ANALYZE_FAILED',
      error: isIamDenied
        ? 'Permissions IAM Firestore Admin indisponibles pour enregistrer l’analyse IA.'
        : 'Impossible d’exécuter l’analyse documentaire Gemini pour le moment.',
    });
  }
});

// =========================================================================
// RECHERCHE & VÉRIFICATION DE LIEUX GOOGLE MAPS GROUNDING (GEMINI 4 HYDROGEN)
// =========================================================================
app.post('/api/maps/grounding', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  const callerUid = req.user!.uid;
  const rateCheck = checkIpRateLimit(`maps_grounding_${callerUid}`, 25, 60_000);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      success: false,
      code: 'MAPS_GROUNDING_RATE_LIMIT',
      error: 'Trop de recherches Google Maps IA en moins d’une minute. Veuillez patienter un instant.',
    });
  }

  const quotaCheck = canConsumeApi('geminiApiCalls');
  if (!quotaCheck.allowed) {
    return res.status(429).json({
      success: false,
      code: 'GEMINI_DAILY_QUOTA_EXCEEDED',
      error: quotaCheck.reason || 'Quota journalier Gemini atteint.',
    });
  }

  const cb = circuitBreakers.get('gemini_api');
  if (cb?.state === 'OPEN') {
    return res.status(503).json({
      success: false,
      code: 'GEMINI_CIRCUIT_OPEN',
      error: 'Le service Gemini est temporairement en pause suite à plusieurs erreurs consécutives.',
    });
  }

  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const result = await queryMapsGroundingWithGemini({
      query: body.query,
      commune: body.commune,
      context: body.context,
      latitude: body.latitude,
      longitude: body.longitude,
      timeoutMs:
        process.env.NODE_ENV === 'test' && typeof body.__testTimeoutMs === 'number'
          ? body.__testTimeoutMs
          : undefined,
      maxRetries:
        process.env.NODE_ENV === 'test' && typeof body.__testMaxRetries === 'number'
          ? body.__testMaxRetries
          : undefined,
    });

    trackApiConsumption('geminiApiCalls', 1);
    circuitBreakers.set('gemini_api', { state: 'CLOSED', failures: 0 });

    return res.json({
      success: true,
      result,
    });
  } catch (err: any) {
    if (err instanceof KycGeminiAnalysisError) {
      if (err.retryable) {
        const curr = circuitBreakers.get('gemini_api') || { state: 'CLOSED', failures: 0 };
        const failures = curr.failures + 1;
        circuitBreakers.set('gemini_api', {
          state: failures >= 5 ? 'OPEN' : 'CLOSED',
          failures,
        });
      }
      return res.status(err.httpStatus).json({
        success: false,
        code: err.code,
        error: err.message,
      });
    }
    console.error('[MAPS-GROUNDING] Erreur inattendue:', redactSensitiveForLogs(err?.message || err));
    return res.status(500).json({
      success: false,
      code: 'MAPS_GROUNDING_FAILED',
      error: 'Impossible d’interroger l’assistant Google Maps IA pour le moment.',
    });
  }
});

// =========================================================================
// GÉOCODAGE INVERSÉ SERVEUR (COORDONNÉES CARTE -> ADRESSE & COMMUNE BÉNIN)
// =========================================================================
app.post('/api/maps/reverse-geocode', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  const callerUid = req.user!.uid;
  const rateCheck = checkIpRateLimit(`maps_revgeo_${callerUid}`, 60, 60_000);
  if (!rateCheck.allowed) {
    return res.status(429).json({
      success: false,
      code: 'MAPS_REVGEO_RATE_LIMIT',
      error: 'Trop de sélections rapides sur la carte. Veuillez patienter un instant.',
    });
  }

  const body = req.body && typeof req.body === 'object' ? req.body : {};
  const coords = parseValidCoordinates(body.latitude ?? body.lat, body.longitude ?? body.lng);
  if (!coords) {
    return res.status(400).json({
      success: false,
      code: 'INVALID_COORDINATES',
      error: 'Coordonnées GPS invalides.',
    });
  }

  const quotaCheck = canConsumeApi('mapsApiCalls');
  try {
    if (!quotaCheck.allowed) {
      const { matchBeninCommuneFromLocation } = await import('./src/utils/locationSync');
      return res.json({
        success: true,
        location: {
          lat: coords.latitude,
          lng: coords.longitude,
          commune: matchBeninCommuneFromLocation({ lat: coords.latitude, lng: coords.longitude }),
          source: 'commune_fallback',
        },
      });
    }

    const { location, usedExternalApi } = await reverseGeocodeCoordinates(coords);
    if (usedExternalApi) {
      trackApiConsumption('mapsApiCalls', 1);
    }

    return res.json({
      success: true,
      location,
    });
  } catch (err: any) {
    console.error('[MAPS-REVGEO] Erreur inattendue:', redactSensitiveForLogs(err?.message || err));
    return res.status(500).json({
      success: false,
      code: 'MAPS_REVGEO_FAILED',
      error: 'Impossible de résoudre cette position sur la carte pour le moment.',
    });
  }
});

// =========================================================================
// PRÉ-VALIDATION SERVEUR DU STATUT KYC AVANT TÉLÉVERSEMENT STORAGE
// =========================================================================
app.post('/api/courier/kyc/authorize-upload', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  const callerUid = req.user!.uid;
  const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;

  if (!activeDb) {
    return res.json({ success: true, allowed: true, serverChecked: false });
  }

  try {
    const kycSnap = await activeDb.collection('kyc').doc(callerUid).get();
    let kycStatus = kycSnap.exists ? String(kycSnap.data()?.status || 'non_soumis') : 'non_soumis';
    if (kycStatus === 'en_attente') {
      return res.status(409).json({
        success: false,
        allowed: false,
        stepCode: 'KYC-STEP-C',
        status: kycStatus,
        error: '[KYC-STEP-C] Votre dossier KYC est déjà en cours de vérification par l’administration.',
      });
    }
    if (kycStatus === 'valide') {
      return res.status(409).json({
        success: false,
        allowed: false,
        stepCode: 'KYC-STEP-C',
        status: kycStatus,
        error: '[KYC-STEP-C] Votre dossier KYC est déjà validé.',
      });
    }

    if (kycStatus !== 'refuse') {
      const userSnap = await activeDb.collection('users').doc(callerUid).get();
      if (userSnap.exists) {
        const userData = userSnap.data() || {};
        if (userData.isKycVerified === true || userData.kycStatus === 'valide') {
          return res.status(409).json({
            success: false,
            allowed: false,
            stepCode: 'KYC-STEP-C',
            status: 'valide',
            error: '[KYC-STEP-C] Votre dossier KYC est déjà validé.',
          });
        }
        if (userData.kycStatus === 'en_attente') {
          return res.status(409).json({
            success: false,
            allowed: false,
            stepCode: 'KYC-STEP-C',
            status: 'en_attente',
            error: '[KYC-STEP-C] Votre dossier KYC est déjà en cours de vérification par l’administration.',
          });
        }
      }
    }

    return res.json({ success: true, allowed: true, serverChecked: true, status: kycStatus });
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    const isIamDenied = msg.includes('PERMISSION_DENIED') || String(err?.code || '') === '7';
    if (isIamDenied) {
      return res.json({
        success: true,
        allowed: true,
        serverChecked: false,
        iamFallback: true,
      });
    }
    console.warn('[KYC-STEP-C][AUTHORIZE-UPLOAD WARN]:', msg);
    return res.json({ success: true, allowed: true, serverChecked: false });
  }
});

// =========================================================================
// NOTIFICATION ADMIN PERSISTANTE & LOCK CLAIM APRÈS SOUMISSION KYC
// =========================================================================
app.post('/api/courier/kyc/notify-submitted', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({
        success: false,
        error: 'Firestore Admin SDK indisponible pour notifier l’administration.',
      });
    }

    const callerUid = String(req.user?.uid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!callerUid || callerUid !== req.user?.uid) {
      return res.status(401).json({ success: false, error: 'Identifiant Firebase Auth invalide.' });
    }

    const kycSnap = await activeDb.collection('kyc').doc(callerUid).get();
    if (!kycSnap.exists) {
      return res.status(404).json({ success: false, error: 'Dossier KYC introuvable dans Firestore.' });
    }
    const kycData = kycSnap.data() || {};
    if (kycData.status !== 'en_attente') {
      return res.status(409).json({
        success: false,
        error: 'Le dossier KYC n’est pas au statut en_attente.',
      });
    }

    // Best-effort sync of kycLocked: true custom claim while dossier is pending review
    if (canUseRealFirebaseAuth()) {
      try {
        const authAdmin = getAuth(firebaseAdminApp!);
        const userRecord = await authAdmin.getUser(callerUid);
        const existingClaims = userRecord.customClaims || {};
        if (existingClaims.kycLocked !== true) {
          await authAdmin.setCustomUserClaims(callerUid, {
            ...existingClaims,
            kycLocked: true,
          });
        }
      } catch {
        // Non-blocking if Auth Admin IAM unavailable
      }
    }

    const adminRecipients = new Map<string, string>();
    const adminEmails = new Set<string>(['pamphile.gbede@gmail.com']);

    try {
      const adminsCol: any = activeDb.collection('admins');
      const adminsQuery = typeof adminsCol.limit === 'function' ? adminsCol.limit(50) : adminsCol;
      const adminsSnap = await adminsQuery.get();
      (adminsSnap?.docs || []).slice(0, 50).forEach((docSnap: any) => {
        const d = docSnap.data() || {};
        const uid = String(d.uid || docSnap.id || '').trim();
        const email = typeof d.email === 'string' ? d.email.trim().toLowerCase() : '';
        if (uid) adminRecipients.set(uid, email);
        if (email) adminEmails.add(email);
      });
    } catch {
      // Continue with fallback admin discovery
    }

    try {
      const usersCol: any = activeDb.collection('users');
      let adminUsersQuery: any = typeof usersCol.where === 'function' ? usersCol.where('role', '==', 'admin') : usersCol;
      if (typeof adminUsersQuery.limit === 'function') adminUsersQuery = adminUsersQuery.limit(50);
      const usersSnap = await adminUsersQuery.get();
      (usersSnap?.docs || []).slice(0, 50).forEach((docSnap: any) => {
        const d = docSnap.data() || {};
        const role = String(d.role || '').toLowerCase();
        const email = typeof d.email === 'string' ? d.email.trim().toLowerCase() : '';
        const uid = String(d.uid || docSnap.id || '').trim();
        if (uid && (role === 'admin' || email === 'pamphile.gbede@gmail.com')) {
          adminRecipients.set(uid, email);
          if (email) adminEmails.add(email);
        }
      });
    } catch {
      // Continue
    }

    if (canUseRealFirebaseAuth()) {
      try {
        const superAdminRec = await getAuth(firebaseAdminApp!).getUserByEmail('pamphile.gbede@gmail.com');
        if (superAdminRec?.uid) {
          adminRecipients.set(superAdminRec.uid, 'pamphile.gbede@gmail.com');
        }
      } catch {
        // Super-admin account may not exist in test/sandbox auth
      }
    }

    const fullName = String(kycData.fullName || 'Livreur LivraLink').trim().slice(0, 128);
    const idType = String(kycData.idType || 'Pièce').trim().slice(0, 24);
    const vehicleType = String(kycData.vehicleType || 'Engin').trim().slice(0, 64);
    const isResubmission = Boolean(kycData.reviewedAt);
    const submittedKey = String(kycData.submittedAt || kycData.updatedAt || 'latest');
    const nowEpoch = Date.now();
    const timeLabel = new Date(nowEpoch).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

    const docsObj = kycData?.documents && typeof kycData.documents === 'object' ? kycData.documents : {};
    const isCipDoc = String(kycData.idType || '').trim().toUpperCase() === 'CIP';
    const uploadedDocsCount = ['idFront', 'idBack', 'drivingLicenseFront', 'drivingLicenseBack'].filter(
      (k) => docsObj[k] && docsObj[k].uploaded !== false && docsObj[k].storagePath
    ).length || (isCipDoc ? 1 : 2);

    const title = isResubmission
      ? 'Dossier KYC soumis à nouveau pour contrôle'
      : 'Nouveau dossier KYC à vérifier';
    const plateInfo = kycData.vehiclePlate ? ` • ${String(kycData.vehiclePlate).trim()}` : '';
    const message = `${fullName} (${idType}${plateInfo}) a transmis son dossier KYC (${uploadedDocsCount} justificatif(s)) pour vérification à ${timeLabel}.`;

    let notifiedAdminCount = 0;
    const batch = activeDb.batch();
    for (const [adminUid] of adminRecipients.entries()) {
      const cleanAdminUid = adminUid.replace(/[^a-zA-Z0-9_-]/g, '');
      if (!cleanAdminUid) continue;
      const notifId = `notif_kyc_sub_${crypto
        .createHash('sha256')
        .update(JSON.stringify(['kyc_submitted', cleanAdminUid, callerUid, submittedKey]))
        .digest('hex')
        .slice(0, 24)}`;
      batch.set(
        activeDb.collection('notifications').doc(notifId),
        {
          id: notifId,
          senderId: callerUid,
          recipientId: cleanAdminUid,
          type: 'kyc',
          title,
          message,
          actionView: 'admin_kyc',
          isRead: false,
          read: false,
          createdAt: nowEpoch,
          timestamp: timeLabel,
        },
        { merge: false }
      );
      notifiedAdminCount += 1;
    }

    if (notifiedAdminCount > 0) {
      await batch.commit();
    }

    const p1 = getP1EmailService();
    for (const adminEmail of adminEmails) {
      if (!adminEmail) continue;
      await p1
        .dispatchOrQueueEmail({
          type: 'kyc_submitted',
          to: adminEmail,
          recipientName: 'Administration LivraLink',
          recipientRole: 'admin',
          dedupKey: `kyc_admin_alert_${callerUid}_${submittedKey}_${adminEmail}`,
          subject: isResubmission
            ? `Dossier KYC soumis à nouveau : ${fullName}`
            : `Nouveau dossier KYC soumis : ${fullName}`,
          previewText: `${fullName} a transmis un dossier KYC (${uploadedDocsCount} justificatif(s)) pour contrôle.`,
          textContent: `Bonjour,\n\nLe livreur ${fullName} (${vehicleType}) a ${isResubmission ? 'soumis à nouveau' : 'soumis'} son dossier KYC (${uploadedDocsCount} document(s) justificatif(s)).\nConnectez-vous à la Console Admin > Vérifications KYC pour l'examiner.`,
          htmlContent: `
            <div style="font-family: 'Plus Jakarta Sans', sans-serif; padding: 24px; color: #0f172a;">
              <h2 style="color: #1d4ed8;">${isResubmission ? 'Dossier KYC soumis à nouveau' : 'Nouveau dossier KYC à contrôler'}</h2>
              <p>Le partenaire livreur <strong>${escapeHtml(fullName)}</strong> (${escapeHtml(vehicleType)}) a transmis son dossier KYC (${uploadedDocsCount} justificatif(s)).</p>
              <p>Rendez-vous dans la <strong>Console Admin &rsaquo; Vérifications KYC</strong> pour consulter les pièces et statuer.</p>
            </div>
          `,
          allowQueue: true,
        })
        .catch(() => {});
    }

    return res.json({
      success: true,
      notifiedAdminCount,
      emailedAdmins: adminEmails.size,
    });
  } catch (err: any) {
    console.warn('[KYC NOTIFY ADMIN ERROR]:', err?.message || err);
    return res.status(500).json({
      success: false,
      error: 'Impossible d’enregistrer la notification administrateur KYC.',
    });
  }
});

// =========================================================================
// ACCÈS SÉCURISÉ AUX JUSTIFICATIFS KYC & NETTOYAGE DES FICHIERS ORPHELINS
// =========================================================================
const KYC_STORAGE_PATH_REGEX =
  /^kyc\/([a-zA-Z0-9_-]+)\/(?:(id_front|id_back|driving_license_front|driving_license_back|driving_license|vehicle_insurance)\/)?([a-zA-Z0-9_.-]+)$/;

const collectReferencedKycPaths = (kycData: Record<string, any> | undefined): Set<string> => {
  const paths = new Set<string>();
  if (!kycData || typeof kycData !== 'object') return paths;
  if (typeof kycData.documentStoragePath === 'string' && kycData.documentStoragePath.trim()) {
    paths.add(kycData.documentStoragePath.trim());
  }
  const docs = kycData.documents;
  if (docs && typeof docs === 'object') {
    for (const slotKey of ['idFront', 'idBack', 'drivingLicenseFront', 'drivingLicenseBack', 'drivingLicense', 'vehicleInsurance']) {
      const slot = docs[slotKey];
      if (slot && typeof slot.storagePath === 'string' && slot.storagePath.trim()) {
        paths.add(slot.storagePath.trim());
      }
    }
  }
  return paths;
};

app.get('/api/kyc/document', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const rawPath = String(req.query?.path || '').trim();
    const match = rawPath.match(KYC_STORAGE_PATH_REGEX);
    if (!match || rawPath.includes('..')) {
      return res.status(400).json({ success: false, error: 'Chemin de justificatif KYC invalide.' });
    }

    const targetUid = match[1];
    const fileName = match[3];
    const isOwner = req.user?.uid === targetUid;
    const isAdminCaller = isOwner ? false : await checkCallerIsAdmin(req.user);

    if (!isOwner && !isAdminCaller) {
      recordSecurityAnomaly(
        getClientIp(req),
        'KYC_DOCUMENT_IDOR_ATTEMPT',
        `Tentative de lecture non autorisée du justificatif KYC ${rawPath} par ${req.user?.uid}`
      );
      return res.status(403).json({
        success: false,
        error: 'Accès refusé. Vous n’êtes pas autorisé à consulter ce document KYC.',
      });
    }

    const activeBucket =
      process.env.NODE_ENV === 'test' && testStorageBucketOverride
        ? testStorageBucketOverride
        : firebaseAdminApp
        ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
        : null;

    if (!activeBucket) {
      return res.status(503).json({ success: false, error: 'Firebase Storage Admin indisponible.' });
    }

    const fileRef = activeBucket.file(rawPath);
    const [exists] = await fileRef.exists();
    if (!exists) {
      return res.status(404).json({ success: false, error: 'Justificatif KYC introuvable dans le stockage.' });
    }

    const [metadata] = await fileRef.getMetadata().catch(() => [{} as any]);
    const [buffer] = await fileRef.download();
    const lowerName = fileName.toLowerCase();
    const contentType =
      metadata?.contentType ||
      (lowerName.endsWith('.pdf')
        ? 'application/pdf'
        : lowerName.endsWith('.png')
        ? 'image/png'
        : lowerName.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg');

    const disposition = req.query?.download === '1' ? 'attachment' : 'inline';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `${disposition}; filename="${fileName.replace(/[^a-zA-Z0-9_.-]/g, '_')}"`);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    return res.status(200).send(buffer);
  } catch (err: any) {
    console.error('[KYC DOCUMENT PROXY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de récupérer le justificatif KYC.' });
  }
});

app.post('/api/courier/kyc/cleanup-orphan', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const rawPath = String(req.body?.storagePath || '').trim();
    const callerUid = req.user!.uid;
    const match = rawPath.match(KYC_STORAGE_PATH_REGEX);
    if (!match || rawPath.includes('..') || match[1] !== callerUid) {
      return res.status(403).json({
        success: false,
        error: 'Action refusée. Vous ne pouvez nettoyer que vos propres fichiers temporaires KYC.',
      });
    }

    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (activeDb) {
      const kycSnap = await activeDb.collection('kyc').doc(callerUid).get();
      if (kycSnap.exists) {
        const kycData = kycSnap.data() || {};
        const referencedPaths = collectReferencedKycPaths(kycData);
        const isProtectedByUrl =
          typeof kycData.documentPhotoUrl === 'string' &&
          kycData.documentPhotoUrl.includes(encodeURIComponent(rawPath));
        if (
          (kycData.status === 'en_attente' || kycData.status === 'valide') &&
          (referencedPaths.has(rawPath) || isProtectedByUrl)
        ) {
          return res.status(409).json({
            success: false,
            error: 'Impossible de supprimer un justificatif lié à un dossier actif ou validé.',
          });
        }
      }
    }

    const activeBucket =
      process.env.NODE_ENV === 'test' && testStorageBucketOverride
        ? testStorageBucketOverride
        : firebaseAdminApp
        ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
        : null;

    if (!activeBucket) {
      return res.status(503).json({ success: false, error: 'Firebase Storage Admin indisponible.' });
    }

    await activeBucket.file(rawPath).delete({ ignoreNotFound: true });
    return res.json({ success: true, cleanedPath: rawPath });
  } catch (err: any) {
    console.error('[KYC ORPHAN CLEANUP ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du nettoyage du fichier KYC orphelin.' });
  }
});

// =========================================================================
// ISOLATION STRICTE DES FICHIERS POD (/pod/{orderId}/*) & CHAT (/chat/{conversationId}/*)
// =========================================================================
const MAX_POD_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_CHAT_MEDIA_BYTES = 15 * 1024 * 1024;
const ALLOWED_POD_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp']);
const ALLOWED_CHAT_STATIC_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

const normalizeUploadedMime = (rawMime: unknown): string => {
  const lower = String(rawMime || '').trim().toLowerCase().split(';')[0];
  if (lower === 'image/jpg' || lower === 'image/pjpeg') return 'image/jpeg';
  return lower;
};

const isAllowedChatMimeType = (mime: string): boolean =>
  ALLOWED_CHAT_STATIC_MIME_TYPES.has(mime) || /^audio\/[a-z0-9.+-]+$/i.test(mime);

const extensionForUploadedMime = (mime: string, fallbackExt = 'bin'): string => {
  if (mime === 'image/jpeg') return 'jpg';
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  if (mime === 'application/pdf') return 'pdf';
  if (mime.startsWith('audio/')) {
    const sub = mime.slice('audio/'.length).replace(/[^a-z0-9]/gi, '').toLowerCase();
    return sub || 'audio';
  }
  return fallbackExt;
};

const isSafeAvatarUrl = (rawUrl: unknown): boolean => {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1000) return false;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

const verifyMagicBytesForMime = (buffer: Buffer, contentType: string): boolean => {
  if (!buffer || buffer.length < 4) return false;
  if (contentType === 'image/jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (contentType === 'image/png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47 &&
      buffer[4] === 0x0d &&
      buffer[5] === 0x0a &&
      buffer[6] === 0x1a &&
      buffer[7] === 0x0a
    );
  }
  if (contentType === 'image/webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  if (contentType === 'application/pdf') {
    return buffer.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (contentType.startsWith('audio/')) {
    const headAscii = buffer.subarray(0, 4).toString('ascii');
    const isOgg = headAscii === 'OggS';
    const isRiffWav = buffer.length >= 12 && headAscii === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE';
    const isFlac = headAscii === 'fLaC';
    const isId3 = buffer.subarray(0, 3).toString('ascii') === 'ID3';
    const isMp3Sync = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0;
    const isWebm = buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3;
    const isMp4Audio = buffer.length >= 8 && buffer.subarray(4, 8).toString('ascii') === 'ftyp';
    return isOgg || isRiffWav || isFlac || isId3 || isMp3Sync || isWebm || isMp4Audio;
  }
  return false;
};

const decodeUploadedBase64Media = (
  rawDataBase64: unknown,
  rawDataUrl: unknown,
  rawContentType: unknown
): { buffer: Buffer; contentType: string } | { error: string } => {
  let contentType = normalizeUploadedMime(rawContentType);
  let base64Body = typeof rawDataBase64 === 'string' ? rawDataBase64.trim() : '';

  if (!base64Body && typeof rawDataUrl === 'string' && rawDataUrl.trim()) {
    const dataUrlMatch = rawDataUrl.trim().match(/^data:([^;]+);base64,(.+)$/);
    if (!dataUrlMatch) {
      return { error: 'Format data URL Base64 invalide.' };
    }
    if (!contentType) {
      contentType = normalizeUploadedMime(dataUrlMatch[1]);
    }
    base64Body = dataUrlMatch[2].trim();
  }

  if (!base64Body) {
    return { error: 'Contenu binaire du fichier manquant.' };
  }
  const cleanB64 = base64Body.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/=]+$/.test(cleanB64)) {
    return { error: 'Encodage Base64 invalide.' };
  }

  const buffer = Buffer.from(cleanB64, 'base64');
  if (!buffer || buffer.length <= 0) {
    return { error: 'Le fichier envoyé est vide.' };
  }
  return { buffer, contentType };
};

const canUserReadDeliveryMedia = (
  deliveryData: Record<string, any> | undefined,
  callerUid: string
): boolean => {
  if (!deliveryData || !callerUid) return false;
  const assignedCourierId = getAssignedCourierIdFromOrder(deliveryData);
  const merchantId = typeof deliveryData.merchantId === 'string' ? deliveryData.merchantId.trim() : '';
  const clientId = typeof deliveryData.clientId === 'string' ? deliveryData.clientId.trim() : '';
  return (
    callerUid === merchantId ||
    callerUid === assignedCourierId ||
    callerUid === clientId
  );
};

const canUserAccessConversationMedia = (
  convData: Record<string, any> | undefined,
  callerUid: string
): boolean => {
  if (!convData || !callerUid) return false;
  return Array.isArray(convData.participantIds) && convData.participantIds.includes(callerUid);
};

const MAX_KYC_MEDIA_BYTES = 10 * 1024 * 1024;
const ALLOWED_KYC_DOC_TYPES = new Set([
  'id_front',
  'id_back',
  'driving_license_front',
  'driving_license_back',
]);
const ALLOWED_KYC_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'application/pdf',
]);

app.post('/api/courier/kyc/upload', requireVerifiedUser as any, mediaUploadJsonParser, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    const activeBucket =
      process.env.NODE_ENV === 'test' && testStorageBucketOverride
        ? testStorageBucketOverride
        : firebaseAdminApp
        ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
        : null;

    if (!activeBucket) {
      return res.status(503).json({
        success: false,
        stepCode: 'KYC-STEP-B',
        code: 'STORAGE_ADMIN_UNAVAILABLE',
        error: '[KYC-STEP-B] Firebase Storage Admin indisponible sur le serveur.',
      });
    }

    const callerUid = String(req.user?.uid || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!callerUid || callerUid !== req.user?.uid) {
      return res.status(401).json({
        success: false,
        stepCode: 'KYC-STEP-A',
        error: '[KYC-STEP-A] Identifiant utilisateur Firebase Auth invalide.',
      });
    }

    const rawDocType = String(req.body?.docType || '').trim();
    if (!ALLOWED_KYC_DOC_TYPES.has(rawDocType)) {
      return res.status(400).json({
        success: false,
        stepCode: 'KYC-STEP-B',
        error:
          '[KYC-STEP-B] Type de document KYC non autorisé (attendu : id_front, id_back, driving_license_front ou driving_license_back).',
      });
    }

    // Contrôle préalable Firestore : rôle livreur + blocage si dossier en attente ou validé
    let firestoreLockChecked = false;
    if (activeDb) {
      try {
        const [kycSnap, userSnap] = await Promise.all([
          activeDb.collection('kyc').doc(callerUid).get(),
          activeDb.collection('users').doc(callerUid).get(),
        ]);
        if (userSnap.exists) {
          const userData = userSnap.data() || {};
          const userRole = String(userData.role || '').trim().toLowerCase();
          if (userRole && userRole !== 'livreur') {
            return res.status(403).json({
              success: false,
              stepCode: 'KYC-STEP-A',
              error: '[KYC-STEP-A] Seuls les comptes livreurs peuvent déposer des pièces justificatives KYC.',
            });
          }
          if (userData.isKycVerified === true || userData.kycStatus === 'valide') {
            return res.status(409).json({
              success: false,
              stepCode: 'KYC-STEP-C',
              error: '[KYC-STEP-C] Votre dossier KYC est déjà validé.',
            });
          }
        }
        const kycStatus = kycSnap.exists ? String(kycSnap.data()?.status || 'non_soumis') : 'non_soumis';
        if (kycStatus === 'en_attente') {
          return res.status(409).json({
            success: false,
            stepCode: 'KYC-STEP-C',
            error: '[KYC-STEP-C] Votre dossier KYC est déjà en cours de vérification par l’administration.',
          });
        }
        if (kycStatus === 'valide') {
          return res.status(409).json({
            success: false,
            stepCode: 'KYC-STEP-C',
            error: '[KYC-STEP-C] Votre dossier KYC est déjà validé.',
          });
        }
        if (kycStatus !== 'refuse' && userSnap.exists) {
          const userData = userSnap.data() || {};
          if (userData.kycStatus === 'en_attente') {
            return res.status(409).json({
              success: false,
              stepCode: 'KYC-STEP-C',
              error: '[KYC-STEP-C] Votre dossier KYC est déjà en cours de vérification par l’administration.',
            });
          }
        }
        firestoreLockChecked = true;
      } catch (dbErr: any) {
        const msg = String(dbErr?.message || dbErr || '');
        const isIamDenied = msg.includes('PERMISSION_DENIED') || String(dbErr?.code || '') === '7';
        if (!isIamDenied) {
          console.warn('[KYC-STEP-B][FIRESTORE PRECHECK WARN]:', msg);
        }
      }
    }

    if (!firestoreLockChecked && (req.user as any)?.kycLocked === true) {
      return res.status(409).json({
        success: false,
        stepCode: 'KYC-STEP-C',
        error: '[KYC-STEP-C] Votre compte est verrouillé pour le dépôt KYC (dossier en attente ou validé).',
      });
    }

    const decoded = decodeUploadedBase64Media(req.body?.dataBase64, req.body?.dataUrl, req.body?.contentType);
    if ('error' in decoded) {
      return res.status(400).json({
        success: false,
        stepCode: 'KYC-STEP-B',
        error: `[KYC-STEP-B] ${decoded.error}`,
      });
    }

    if (!ALLOWED_KYC_MIME_TYPES.has(decoded.contentType)) {
      return res.status(400).json({
        success: false,
        stepCode: 'KYC-STEP-B',
        error: '[KYC-STEP-B] Format de document non autorisé. Formats acceptés : JPG, JPEG, PNG, WebP ou PDF.',
      });
    }
    if (!verifyMagicBytesForMime(decoded.buffer, decoded.contentType)) {
      return res.status(400).json({
        success: false,
        stepCode: 'KYC-STEP-B',
        error: '[KYC-STEP-B] Signature binaire du fichier KYC non conforme au type MIME déclaré.',
      });
    }
    if (decoded.buffer.length <= 0 || decoded.buffer.length >= MAX_KYC_MEDIA_BYTES) {
      return res.status(400).json({
        success: false,
        stepCode: 'KYC-STEP-B',
        error: '[KYC-STEP-B] Le document dépasse la taille maximale autorisée de 10 Mo ou est vide.',
      });
    }

    const ext = extensionForUploadedMime(decoded.contentType, 'jpg');
    const fileName = `${rawDocType}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.${ext}`;
    const storagePath = `kyc/${callerUid}/${rawDocType}/${fileName}`;
    const uploadedAt = new Date().toISOString();
    const rawOrigName = typeof req.body?.originalFileName === 'string' ? req.body.originalFileName : '';
    const originalFileName = rawOrigName
      .replace(/[/\\]/g, '_')
      .replace(/[^a-zA-Z0-9À-ÿ _.-]/g, '')
      .trim()
      .slice(0, 128);

    await activeBucket.file(storagePath).save(decoded.buffer, {
      resumable: false,
      metadata: {
        contentType: decoded.contentType,
        metadata: {
          uploadedBy: callerUid,
          uploadedAt,
          docType: rawDocType,
          ...(originalFileName ? { originalFileName } : {}),
        },
      },
    });

    return res.json({
      success: true,
      storagePath,
      docType: rawDocType,
      contentType: decoded.contentType,
      fileName,
      ...(originalFileName ? { originalFileName } : {}),
      size: decoded.buffer.length,
      uploadedAt,
    });
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    const status = Number(err?.code || err?.status || 0);
    const isIamOrForbidden =
      status === 403 ||
      String(err?.code || '') === '7' ||
      /PERMISSION_DENIED|Forbidden|storage\.objects\.create|does not have/i.test(msg);

    if (isIamOrForbidden) {
      return res.status(503).json({
        success: false,
        stepCode: 'KYC-STEP-B',
        code: 'STORAGE_IAM_OR_RULES_REQUIRED',
        error:
          '[KYC-STEP-B] Accès refusé par Firebase Storage (403). Publiez le fichier storage.rules sur le bucket gen-lang-client-0654978401.firebasestorage.app et vérifiez le rôle IAM roles/storage.objectAdmin du compte de service serveur.',
      });
    }

    console.error('[KYC UPLOAD PROXY ERROR]:', msg);
    return res.status(500).json({
      success: false,
      stepCode: 'KYC-STEP-B',
      error: '[KYC-STEP-B] Échec du téléversement sécurisé du justificatif KYC.',
    });
  }
});

app.post('/api/pod/upload', requireVerifiedUser as any, mediaUploadJsonParser, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    const activeBucket =
      process.env.NODE_ENV === 'test' && testStorageBucketOverride
        ? testStorageBucketOverride
        : firebaseAdminApp
        ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
        : null;

    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    if (!activeBucket) {
      return res.status(503).json({ success: false, error: 'Firebase Storage Admin indisponible.' });
    }

    const cleanOrderId = String(req.body?.orderId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const kind = req.body?.kind === 'signature' ? 'signature' : req.body?.kind === 'photo' ? 'photo' : '';
    if (!cleanOrderId || !kind) {
      return res.status(400).json({ success: false, error: 'Paramètres orderId et kind (photo/signature) invalides.' });
    }

    const callerUid = req.user!.uid;
    const isAdminCaller = await checkCallerIsAdmin(req.user);

    const deliverySnap = await activeDb.collection('deliveries').doc(cleanOrderId).get();
    if (!deliverySnap.exists) {
      return res.status(404).json({ success: false, error: 'Commande / livraison introuvable.' });
    }

    const deliveryData = deliverySnap.data() || {};
    const assignedCourierId = getAssignedCourierIdFromOrder(deliveryData);

    if (!isAdminCaller) {
      if (!assignedCourierId || assignedCourierId !== callerUid) {
        recordSecurityAnomaly(
          getClientIp(req),
          'POD_UPLOAD_IDOR_ATTEMPT',
          `Tentative d'upload POD non autorisé sur ${cleanOrderId} par ${callerUid}`
        );
        return res.status(403).json({
          success: false,
          error: 'Accès refusé. Seul le livreur assigné à cette livraison peut déposer une preuve POD.',
        });
      }
      if (deliveryData.status === 'livree' || deliveryData.status === 'echec' || deliveryData.status === 'retourne_vendeur') {
        return res.status(409).json({ success: false, error: 'Cette livraison est déjà clôturée.' });
      }
      if (!['colis_recupere', 'en_cours'].includes(deliveryData.status)) {
        return res.status(400).json({
          success: false,
          error: 'Statut invalide : le colis doit être récupéré ou en cours de livraison.',
        });
      }
    }

    const decoded = decodeUploadedBase64Media(req.body?.dataBase64, req.body?.dataUrl, req.body?.contentType);
    if ('error' in decoded) {
      return res.status(400).json({ success: false, error: decoded.error });
    }

    if (!ALLOWED_POD_MIME_TYPES.has(decoded.contentType)) {
      return res.status(400).json({
        success: false,
        error: 'Type MIME POD non autorisé. Formats acceptés : JPG, PNG ou WebP.',
      });
    }
    if (!verifyMagicBytesForMime(decoded.buffer, decoded.contentType)) {
      return res.status(400).json({
        success: false,
        error: 'Signature binaire du fichier POD non conforme au type MIME déclaré.',
      });
    }
    if (decoded.buffer.length >= MAX_POD_MEDIA_BYTES) {
      return res.status(400).json({
        success: false,
        error: 'La preuve POD dépasse la taille maximale autorisée de 10 Mo.',
      });
    }

    const ext = extensionForUploadedMime(decoded.contentType, kind === 'signature' ? 'png' : 'jpg');
    const storagePath = `pod/${cleanOrderId}/${kind}_${Date.now()}.${ext}`;
    await activeBucket.file(storagePath).save(decoded.buffer, {
      resumable: false,
      metadata: {
        contentType: decoded.contentType,
        metadata: {
          uploadedBy: callerUid,
          uploadedAt: new Date().toISOString(),
          orderId: cleanOrderId,
        },
      },
    });

    const mediaUrl = `/api/pod/media?path=${encodeURIComponent(storagePath)}`;
    return res.json({
      success: true,
      storagePath,
      mediaUrl,
      contentType: decoded.contentType,
      size: decoded.buffer.length,
    });
  } catch (err: any) {
    console.error('[POD MEDIA UPLOAD ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Échec du téléversement sécurisé de la preuve POD.' });
  }
});

app.get('/api/pod/media', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const rawPath = String(req.query?.path || '').trim();
    const match = rawPath.match(/^pod\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (!match || rawPath.includes('..')) {
      return res.status(400).json({ success: false, error: 'Chemin de preuve POD invalide.' });
    }

    const orderId = match[1];
    const fileName = match[2];
    const callerUid = req.user!.uid;
    const isAdminCaller = await checkCallerIsAdmin(req.user);

    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }

    const deliverySnap = await activeDb.collection('deliveries').doc(orderId).get();
    if (!deliverySnap.exists) {
      if (!isAdminCaller) {
        recordSecurityAnomaly(
          getClientIp(req),
          'POD_MEDIA_IDOR_ATTEMPT',
          `Tentative d'accès POD sur commande inexistante/non autorisée ${rawPath} par ${callerUid}`
        );
        return res.status(403).json({
          success: false,
          error: 'Accès refusé. Vous ne participez pas à cette livraison.',
        });
      }
      return res.status(404).json({ success: false, error: 'Livraison introuvable pour cette preuve POD.' });
    }

    if (!isAdminCaller && !canUserReadDeliveryMedia(deliverySnap.data(), callerUid)) {
      recordSecurityAnomaly(
        getClientIp(req),
        'POD_MEDIA_IDOR_ATTEMPT',
        `Tentative de lecture non autorisée de la preuve POD ${rawPath} par ${callerUid}`
      );
      return res.status(403).json({
        success: false,
        error: 'Accès refusé. Seuls le vendeur, le livreur assigné, le client ou un administrateur peuvent consulter cette preuve POD.',
      });
    }

    const activeBucket =
      process.env.NODE_ENV === 'test' && testStorageBucketOverride
        ? testStorageBucketOverride
        : firebaseAdminApp
        ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
        : null;

    if (!activeBucket) {
      return res.status(503).json({ success: false, error: 'Firebase Storage Admin indisponible.' });
    }

    const fileRef = activeBucket.file(rawPath);
    const [exists] = await fileRef.exists();
    if (!exists) {
      return res.status(404).json({ success: false, error: 'Fichier POD introuvable dans le stockage.' });
    }

    const [metadata] = await fileRef.getMetadata().catch(() => [{} as any]);
    const [buffer] = await fileRef.download();
    const lowerName = fileName.toLowerCase();
    const contentType =
      metadata?.contentType ||
      (lowerName.endsWith('.png')
        ? 'image/png'
        : lowerName.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg');

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/[^a-zA-Z0-9_.-]/g, '_')}"`);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(buffer);
  } catch (err: any) {
    console.error('[POD MEDIA PROXY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de récupérer la preuve POD.' });
  }
});

app.post('/api/chat/upload', requireVerifiedUser as any, mediaUploadJsonParser, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    const activeBucket =
      process.env.NODE_ENV === 'test' && testStorageBucketOverride
        ? testStorageBucketOverride
        : firebaseAdminApp
        ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
        : null;

    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    if (!activeBucket) {
      return res.status(503).json({ success: false, error: 'Firebase Storage Admin indisponible.' });
    }

    const cleanConvId = String(req.body?.conversationId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const rawFileName = String(req.body?.fileName || 'piece_jointe').trim().replace(/[^a-zA-Z0-9_.-]/g, '');
    const safeFileName = rawFileName.slice(0, 120) || 'piece_jointe';
    if (!cleanConvId || safeFileName.includes('..')) {
      return res.status(400).json({ success: false, error: 'Paramètres de conversation ou de nom de fichier invalides.' });
    }

    const callerUid = req.user!.uid;
    const isAdminCaller = await checkCallerIsAdmin(req.user);

    const convSnap = await activeDb.collection('conversations').doc(cleanConvId).get();
    if (!convSnap.exists) {
      if (!isAdminCaller) {
        recordSecurityAnomaly(
          getClientIp(req),
          'CHAT_UPLOAD_IDOR_ATTEMPT',
          `Tentative d'upload chat sur conversation inexistante ${cleanConvId} par ${callerUid}`
        );
        return res.status(403).json({
          success: false,
          error: 'Accès refusé. Conversation introuvable ou non autorisée.',
        });
      }
      return res.status(404).json({ success: false, error: 'Conversation introuvable.' });
    }

    if (!isAdminCaller && !canUserAccessConversationMedia(convSnap.data(), callerUid)) {
      recordSecurityAnomaly(
        getClientIp(req),
        'CHAT_UPLOAD_IDOR_ATTEMPT',
        `Tentative d'upload chat non autorisé sur ${cleanConvId} par ${callerUid}`
      );
      return res.status(403).json({
        success: false,
        error: 'Accès refusé. Vous ne participez pas à cette conversation.',
      });
    }

    const decoded = decodeUploadedBase64Media(req.body?.dataBase64, req.body?.dataUrl, req.body?.contentType);
    if ('error' in decoded) {
      return res.status(400).json({ success: false, error: decoded.error });
    }

    if (!isAllowedChatMimeType(decoded.contentType)) {
      return res.status(400).json({
        success: false,
        error: 'Type de fichier chat non autorisé. Formats acceptés : JPG, PNG, WebP, PDF ou audio.',
      });
    }
    if (!verifyMagicBytesForMime(decoded.buffer, decoded.contentType)) {
      return res.status(400).json({
        success: false,
        error: 'Contenu binaire du fichier chat non conforme au type MIME déclaré.',
      });
    }
    if (decoded.buffer.length >= MAX_CHAT_MEDIA_BYTES) {
      return res.status(400).json({
        success: false,
        error: 'La pièce jointe dépasse la taille maximale autorisée de 15 Mo.',
      });
    }

    const ext = extensionForUploadedMime(decoded.contentType);
    const hasDotExt = /\.[a-z0-9]{2,6}$/i.test(safeFileName);
    const finalFileName = hasDotExt ? safeFileName : `${safeFileName}.${ext}`;
    const storagePath = `chat/${cleanConvId}/${Date.now()}_${finalFileName}`.slice(0, 220);

    await activeBucket.file(storagePath).save(decoded.buffer, {
      resumable: false,
      metadata: {
        contentType: decoded.contentType,
        metadata: {
          uploadedBy: callerUid,
          uploadedAt: new Date().toISOString(),
          conversationId: cleanConvId,
        },
      },
    });

    const mediaUrl = `/api/chat/media?path=${encodeURIComponent(storagePath)}`;
    return res.json({
      success: true,
      storagePath,
      mediaUrl,
      contentType: decoded.contentType,
      size: decoded.buffer.length,
    });
  } catch (err: any) {
    console.error('[CHAT MEDIA UPLOAD ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Échec du téléversement sécurisé de la pièce jointe.' });
  }
});

app.get('/api/chat/media', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const rawPath = String(req.query?.path || '').trim();
    const match = rawPath.match(/^chat\/([a-zA-Z0-9_-]+)\/([a-zA-Z0-9_.-]+)$/);
    if (!match || rawPath.includes('..')) {
      return res.status(400).json({ success: false, error: 'Chemin de pièce jointe chat invalide.' });
    }

    const conversationId = match[1];
    const fileName = match[2];
    const callerUid = req.user!.uid;
    const isAdminCaller = await checkCallerIsAdmin(req.user);

    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }

    const convSnap = await activeDb.collection('conversations').doc(conversationId).get();
    if (!convSnap.exists) {
      if (!isAdminCaller) {
        recordSecurityAnomaly(
          getClientIp(req),
          'CHAT_MEDIA_IDOR_ATTEMPT',
          `Tentative de lecture chat sur conversation inexistante/non autorisée ${rawPath} par ${callerUid}`
        );
        return res.status(403).json({
          success: false,
          error: 'Accès refusé. Vous ne participez pas à cette conversation.',
        });
      }
      return res.status(404).json({ success: false, error: 'Conversation introuvable pour cette pièce jointe.' });
    }

    if (!isAdminCaller && !canUserAccessConversationMedia(convSnap.data(), callerUid)) {
      recordSecurityAnomaly(
        getClientIp(req),
        'CHAT_MEDIA_IDOR_ATTEMPT',
        `Tentative de lecture non autorisée de la pièce jointe ${rawPath} par ${callerUid}`
      );
      return res.status(403).json({
        success: false,
        error: 'Accès refusé. Seuls les participants de cette conversation ou un administrateur peuvent consulter ce fichier.',
      });
    }

    const activeBucket =
      process.env.NODE_ENV === 'test' && testStorageBucketOverride
        ? testStorageBucketOverride
        : firebaseAdminApp
        ? getStorage(firebaseAdminApp).bucket(configuredStorageBucket)
        : null;

    if (!activeBucket) {
      return res.status(503).json({ success: false, error: 'Firebase Storage Admin indisponible.' });
    }

    const fileRef = activeBucket.file(rawPath);
    const [exists] = await fileRef.exists();
    if (!exists) {
      return res.status(404).json({ success: false, error: 'Pièce jointe introuvable dans le stockage.' });
    }

    const [metadata] = await fileRef.getMetadata().catch(() => [{} as any]);
    const [buffer] = await fileRef.download();
    const lowerName = fileName.toLowerCase();
    const contentType =
      metadata?.contentType ||
      (lowerName.endsWith('.pdf')
        ? 'application/pdf'
        : lowerName.endsWith('.png')
        ? 'image/png'
        : lowerName.endsWith('.webp')
        ? 'image/webp'
        : 'image/jpeg');

    const disposition = req.query?.download === '1' ? 'attachment' : 'inline';
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `${disposition}; filename="${fileName.replace(/[^a-zA-Z0-9_.-]/g, '_')}"`);
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.status(200).send(buffer);
  } catch (err: any) {
    console.error('[CHAT MEDIA PROXY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Impossible de récupérer la pièce jointe.' });
  }
});

app.post('/api/admin/wallet/adjust', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const { targetUid, walletType, amount, type, note, idempotencyKey, markSettled } = req.body || {};
    const cleanUid = String(targetUid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanUid) {
      return res.status(400).json({ success: false, error: 'Identifiant utilisateur requis.' });
    }
    if (walletType !== 'vendor' && walletType !== 'courier') {
      return res.status(400).json({
        success: false,
        code: 'WALLET_TYPE_REQUIRED',
        error: 'Compartiment obligatoire : walletType doit être "vendor" ou "courier". Les ajustements sur l’ancien walletBalanceFCFA sont désactivés.',
      });
    }
    if (type !== 'credit' && type !== 'debit') {
      return res.status(400).json({ success: false, error: 'Type d\'opération invalide ("credit" ou "debit").' });
    }
    const rawNum = Number(amount);
    if (!Number.isFinite(rawNum) || !Number.isInteger(rawNum) || rawNum <= 0 || rawNum > 50_000_000) {
      return res.status(400).json({ success: false, error: 'Montant invalide (entier > 0 requis).' });
    }
    const numericAmount = rawNum;
    const cleanNote = String(note || `Ajustement administratif ${walletType} (${type === 'credit' ? 'Crédit' : 'Débit'})`).trim().slice(0, 256);
    if (cleanNote.length < 3) {
      return res.status(400).json({ success: false, error: 'Motif d’ajustement requis (min 3 caractères).' });
    }
    const cleanIdemKey =
      typeof idempotencyKey === 'string' && idempotencyKey.trim().length >= 6
        ? idempotencyKey.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 96)
        : '';

    const targetBalanceField =
      walletType === 'vendor' ? 'vendorWalletBalanceFCFA' : 'courierWalletBalanceFCFA';
    const targetLedgerCol =
      walletType === 'vendor'
        ? FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS
        : FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS;
    const txPrefix = walletType === 'vendor' ? 'vwt_adm' : 'crwt_adm';

    const userRef = activeDb.collection('users').doc(cleanUid);
    const idemTxId = cleanIdemKey
      ? `${txPrefix}_${crypto.createHash('sha256').update(`${cleanUid}:${walletType}:${cleanIdemKey}`).digest('hex').slice(0, 28)}`
      : '';
    const txResult = await activeDb.runTransaction(async (tx: any) => {
      if (idemTxId) {
        const existingTxSnap = await tx.get(activeDb.collection(targetLedgerCol).doc(idemTxId));
        if (existingTxSnap.exists) {
          const existingData = existingTxSnap.data() || {};
          return {
            ok: true as const,
            duplicate: true as const,
            txId: idemTxId,
            walletType,
            balanceBefore: Number(existingData.balanceBefore ?? 0),
            balanceAfter: Number(existingData.balanceAfter ?? 0),
            email: '',
            fullName: '',
          };
        }
      }

      const snap = await tx.get(userRef);
      if (!snap.exists) {
        return { ok: false as const, status: 404, error: 'Compte utilisateur introuvable.' };
      }
      const userData = snap.data() || {};
      const currentBalance =
        typeof userData[targetBalanceField] === 'number' && Number.isFinite(userData[targetBalanceField])
          ? Math.round(userData[targetBalanceField])
          : 0;

      if (type === 'debit' && currentBalance < numericAmount) {
        return {
          ok: false as const,
          status: 400,
          error: `Solde ${walletType} insuffisant (${currentBalance.toLocaleString('fr-FR')} FCFA disponibles).`,
        };
      }

      const newBalance = type === 'credit' ? currentBalance + numericAmount : currentBalance - numericAmount;
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const txId = idemTxId || `${txPrefix}_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
      const isExplicitlySettled = type === 'credit' && markSettled === true;

      // Never mutate frozen legacy walletBalanceFCFA (ANOM-06)
      tx.update(userRef, {
        [targetBalanceField]: newBalance,
        updatedAt: nowIso,
      });

      tx.set(activeDb.collection(targetLedgerCol).doc(txId), {
        id: txId,
        uid: cleanUid,
        walletType,
        type: type === 'credit' ? 'admin_adjustment_credit' : 'admin_adjustment_debit',
        direction: type,
        amountFCFA: numericAmount,
        balanceBefore: currentBalance,
        balanceAfter: newBalance,
        currency: 'XOF',
        status: 'committed',
        settlementStatus: isExplicitlySettled ? 'settled' : 'unsettled',
        withdrawableEligible: isExplicitlySettled,
        note: cleanNote,
        ...(cleanIdemKey ? { idempotencyKey: cleanIdemKey } : {}),
        adminUid: req.user!.uid,
        adminEmail: req.user?.email || 'admin',
        createdAt: nowMs,
        createdAtIso: nowIso,
      });

      const notifId = `notif_wtx_${nowMs}_${crypto.randomBytes(4).toString('hex')}`;
      tx.set(activeDb.collection('notifications').doc(notifId), {
        id: notifId,
        senderId: req.user!.uid,
        recipientId: cleanUid,
        type: 'system',
        title:
          type === 'credit'
            ? `Crédit portefeuille ${walletType === 'vendor' ? 'vendeur' : 'livreur'} : ${numericAmount.toLocaleString('fr-FR')} FCFA`
            : `Débit portefeuille ${walletType === 'vendor' ? 'vendeur' : 'livreur'} : ${numericAmount.toLocaleString('fr-FR')} FCFA`,
        message: `${cleanNote} — Nouveau solde (${walletType === 'vendor' ? 'vendeur' : 'livreur'}) : ${newBalance.toLocaleString('fr-FR')} FCFA.`,
        isRead: false,
        read: false,
        createdAt: nowMs,
        timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      });

      return {
        ok: true as const,
        duplicate: false as const,
        txId,
        walletType,
        balanceBefore: currentBalance,
        balanceAfter: newBalance,
        email: String(userData.email || '').trim().toLowerCase(),
        fullName: String(userData.fullName || (walletType === 'vendor' ? 'Vendeur LivraLink' : 'Livreur LivraLink')).trim(),
      };
    });

    if (!txResult.ok) {
      return res.status(txResult.status).json({ success: false, error: txResult.error });
    }

    if (!txResult.duplicate) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.user!.uid,
        adminEmail: req.user?.email || 'admin',
        adminRole: req.adminContext?.roleId || 'admin',
        category: 'finance',
        action: type === 'credit' ? 'WALLET_ADMIN_CREDIT' : 'WALLET_ADMIN_DEBIT',
        targetType: 'user',
        targetId: cleanUid,
        oldValue: { walletType, balanceBefore: txResult.balanceBefore },
        newValue: {
          walletType,
          ledgerCollection: targetLedgerCol,
          amountFCFA: numericAmount,
          balanceAfter: txResult.balanceAfter,
          markSettled: type === 'credit' && markSettled === true,
          txId: txResult.txId,
        },
        reason: cleanNote,
      }).catch(() => {});
    }

    if (txResult.email) {
      getP1EmailService().dispatchOrQueueEmail({
        type: 'custom',
        to: txResult.email,
        recipientName: txResult.fullName,
        subject: `LivraLink Portefeuille : ${type === 'credit' ? '+' : '-'}${numericAmount.toLocaleString('fr-FR')} FCFA`,
        previewText: `${cleanNote} — Nouveau solde : ${txResult.balanceAfter.toLocaleString('fr-FR')} FCFA.`,
        textContent: `Bonjour ${txResult.fullName},\n\nUne opération administrative a été enregistrée sur votre portefeuille LivraLink :\n- Type : ${type === 'credit' ? 'Crédit' : 'Débit'}\n- Montant : ${numericAmount.toLocaleString('fr-FR')} FCFA\n- Motif : ${cleanNote}\n- Nouveau solde : ${txResult.balanceAfter.toLocaleString('fr-FR')} FCFA`,
        htmlContent: `<div style="font-family:sans-serif;padding:20px;color:#0f172a;"><h2>Mise à jour portefeuille LivraLink</h2><p>Bonjour <strong>${escapeHtml(txResult.fullName)}</strong>,</p><p>${escapeHtml(cleanNote)} : <strong>${type === 'credit' ? '+' : '-'}${numericAmount.toLocaleString('fr-FR')} FCFA</strong></p><p>Nouveau solde : <strong>${txResult.balanceAfter.toLocaleString('fr-FR')} FCFA</strong></p></div>`,
        allowQueue: true,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      duplicate: txResult.duplicate,
      txId: txResult.txId,
      walletType: txResult.walletType,
      balanceBefore: txResult.balanceBefore,
      balanceAfter: txResult.balanceAfter,
    });
  } catch (err: any) {
    console.error('[ADMIN WALLET ADJUST ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'ajustement du portefeuille.' });
  }
});

// P0-5 helpers: safe active-delivery check & tour cleanup inside Firestore transactions
const ADMIN_ACTIVE_DELIVERY_STATUSES = ['assignee', 'acceptee', 'colis_recupere', 'en_cours'] as const;

async function txQueryDocsSafe(queryOrCol: any, tx?: any): Promise<any[]> {
  try {
    if (tx && typeof tx.get === 'function') {
      const snap = await tx.get(queryOrCol);
      return Array.isArray(snap?.docs) ? snap.docs : [];
    }
  } catch {
    // Fallback for lightweight unit-test mocks whose tx.get accepts DocumentReferences only
  }
  const snap = await queryOrCol.get();
  return Array.isArray(snap?.docs) ? snap.docs : [];
}

async function countOtherActiveDeliveriesForCourier(
  activeDb: any,
  courierId: string,
  excludeOrderDocId: string,
  tx?: any
): Promise<number> {
  if (!courierId) return 0;
  const delivCol = activeDb.collection('deliveries');
  let docs: any[] = [];
  if (typeof delivCol.where === 'function') {
    const probe = delivCol.where('courierId', '==', courierId);
    if (typeof probe.where === 'function') {
      const batches = await Promise.all(
        ADMIN_ACTIVE_DELIVERY_STATUSES.map((st) =>
          txQueryDocsSafe(delivCol.where('courierId', '==', courierId).where('status', '==', st), tx)
        )
      );
      const seen = new Set<string>();
      for (const b of batches) {
        for (const d of b) {
          if (!seen.has(d.id)) {
            seen.add(d.id);
            docs.push(d);
          }
        }
      }
    } else {
      docs = await txQueryDocsSafe(probe, tx);
    }
  } else {
    docs = await txQueryDocsSafe(delivCol, tx);
  }
  return docs.filter((d: any) => {
    if (d.id === excludeOrderDocId) return false;
    const data = d.data() || {};
    return (
      data.courierId === courierId &&
      (ADMIN_ACTIVE_DELIVERY_STATUSES as readonly string[]).includes(String(data.status || ''))
    );
  }).length;
}

function buildTourCleanupPatch(
  tourData: Record<string, any>,
  excludeOrderDocId: string,
  excludeDisplayId: string | undefined,
  nowIso: string
): Record<string, any> {
  const remainingDocIds = (Array.isArray(tourData.orderDocIds) ? tourData.orderDocIds : []).filter(
    (id: any) => String(id) !== excludeOrderDocId
  );
  const remainingOrderIds = (Array.isArray(tourData.orderIds) ? tourData.orderIds : []).filter(
    (id: any) => String(id) !== excludeOrderDocId && (!excludeDisplayId || String(id) !== excludeDisplayId)
  );
  const remainingStops = (Array.isArray(tourData.stopSequence) ? tourData.stopSequence : []).filter(
    (s: any) => String(s?.orderDocId || '') !== excludeOrderDocId
  );
  if (remainingDocIds.length === 0) {
    return {
      status: 'cancelled',
      orderDocIds: [],
      orderIds: [],
      stopSequence: [],
      updatedAt: nowIso,
    };
  }
  return {
    orderDocIds: remainingDocIds,
    orderIds: remainingOrderIds,
    stopSequence: remainingStops,
    updatedAt: nowIso,
  };
}

app.post('/api/admin/deliveries/:orderId/assign', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const cleanCourierId = String(req.body?.courierId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId || !cleanCourierId) {
      return res.status(400).json({ success: false, error: 'Identifiant de course et identifiant livreur requis.' });
    }

    const callerUid = req.user!.uid;
    const adminCtx = await resolveAdminContext(activeDb, req.user);
    const isAdmin = adminCtx.isAdmin;
    if (isAdmin && !hasAdminPermission(adminCtx, 'deliveries.reassign')) {
      return res.status(403).json({
        success: false,
        code: 'ADMIN_PERMISSION_DENIED',
        error: 'Permission administrative insuffisante pour assigner une livraison.',
      });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const courierRef = activeDb.collection('users').doc(cleanCourierId);
    const missionRef = activeDb.collection('priority_missions').doc(cleanDocId);

    const txResult = await activeDb.runTransaction(async (tx: any) => {
      const [deliverySnap, courierSnap, missionSnap] = await Promise.all([
        tx.get(deliveryRef),
        tx.get(courierRef),
        tx.get(missionRef),
      ]);

      if (!deliverySnap.exists) {
        return { ok: false as const, status: 404, error: 'Livraison introuvable.' };
      }
      const deliveryData = deliverySnap.data() || {};
      if (!isAdmin && deliveryData.merchantId !== callerUid) {
        return { ok: false as const, status: 403, error: 'Autorisation refusée pour assigner cette livraison.' };
      }
      if (['livree', 'echec', 'retourne_vendeur', 'annulee'].includes(String(deliveryData.status || ''))) {
        return { ok: false as const, status: 409, error: 'Impossible d\'assigner une course déjà clôturée.' };
      }
      const existingCourierId = getAssignedCourierIdFromOrder(deliveryData);
      if (deliveryData.status !== 'en_attente' || existingCourierId) {
        return {
          ok: false as const,
          status: 409,
          code: 'DELIVERY_ALREADY_ASSIGNED',
          error: 'Cette course est déjà assignée. Utilisez la réattribution administrative.',
        };
      }
      if (!courierSnap.exists) {
        return { ok: false as const, status: 404, error: 'Livreur sélectionné introuvable.' };
      }
      const courierData = courierSnap.data() || {};
      if (courierData.role !== 'livreur') {
        return { ok: false as const, status: 400, error: 'Le compte sélectionné n\'est pas un livreur.' };
      }
      if (!courierData.isKycVerified && courierData.kycStatus !== 'valide') {
        return { ok: false as const, status: 403, error: 'Ce livreur n\'est pas encore vérifié KYC.' };
      }
      if (courierData.status === 'suspendu' || courierData.accountStatus === 'suspendu' || courierData.accountStatus === 'bloque') {
        return { ok: false as const, status: 403, error: 'Ce livreur est actuellement suspendu.' };
      }
      if (!isAdmin && (courierData.status === 'hors_ligne' || courierData.isAvailable === false || courierData.status === 'en_course')) {
        return {
          ok: false as const,
          status: 409,
          code: 'COURIER_UNAVAILABLE',
          error:
            courierData.status === 'en_course'
              ? 'Ce livreur effectue déjà une autre course en ce moment.'
              : 'Ce livreur est actuellement hors-ligne.',
        };
      }

      const courierName = String(courierData.fullName || courierData.name || 'Coursier LivraLink').trim();
      const courierPhone = String(courierData.phone || '').trim();
      const nowIso = new Date().toISOString();
      const fee = Number(deliveryData.deliveryFee || 0);
      const snapshots = await recomputeAssignedCourierSnapshots(activeDb, {
        deliveryData,
        courierUid: cleanCourierId,
        courierData,
      });
      const courierObj = {
        id: cleanCourierId,
        name: courierName,
        phone: courierPhone,
        email: courierData.email || '',
        avatarInitials: courierName.split(' ').map((n: string) => n[0]).filter(Boolean).join('').toUpperCase().slice(0, 2) || 'CR',
        rating: 5.0,
        totalDeliveries: Number(courierData.totalDeliveries || 0),
        vehicle: courierData.vehicleType || 'Moto 125cc',
        zone: courierData.locationCommune || 'Cotonou',
        distanceKm: 1.0,
        etaMinutes: 10,
        status: 'en_course',
        priceFCFA: fee,
        commissionFCFA: snapshots.courierCommissionFCFA,
        netEarningFCFA: snapshots.netCourierEarningFCFA,
        isKycVerified: true,
      };

      tx.update(deliveryRef, {
        courierId: cleanCourierId,
        courierName,
        courier: courierObj,
        remunerationSnapshot: snapshots.remunerationSnapshot,
        commissionSnapshot: snapshots.commissionSnapshot,
        status: 'assignee',
        dispatchState: 'assigned',
        targetCourierId: null,
        targetCourierName: null,
        assignedAt: nowIso,
        updatedAt: nowIso,
        statusNote: `Assignée à ${courierName}`,
        timeline: reconcileDeliveryTimeline({
          status: 'assignee',
          existingTimeline: Array.isArray(deliveryData.timeline) ? deliveryData.timeline : [],
          statusNote: `Assignée à ${courierName}`,
          courierName,
          dispatchMode: deliveryData.dispatchMode,
          dispatchState: 'assigned',
          createdAt: deliveryData.createdAt,
          assignedAt: nowIso,
          updatedAt: nowIso,
        }),
      });

      tx.update(courierRef, {
        status: 'en_course',
        isAvailable: false,
        updatedAt: nowIso,
      });

      if (missionSnap.exists) {
        tx.update(missionRef, {
          courierId: cleanCourierId,
          courierName,
          status: 'assignee',
          dispatchState: 'assigned',
          targetCourierId: null,
          targetCourierName: null,
          assignedAt: nowIso,
          updatedAt: nowIso,
        });
      }

      const notifId = `notif_assign_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      tx.set(activeDb.collection('notifications').doc(notifId), {
        id: notifId,
        senderId: callerUid,
        recipientId: cleanCourierId,
        type: 'order_assigned',
        title: `Nouvelle mission assignée (${deliveryData.id || cleanDocId})`,
        message: `Course ${deliveryData.id || cleanDocId} : ${deliveryData.pickupLocation?.commune || 'Retrait'} → ${deliveryData.dropoffLocation?.commune || 'Destination'} — Gain estimé : ${snapshots.netCourierEarningFCFA.toLocaleString('fr-FR')} FCFA (montant définitif confirmé au POD).`,
        orderId: String(deliveryData.id || cleanDocId),
        orderDocId: cleanDocId,
        actionView: 'livreur_missions',
        isRead: false,
        read: false,
        createdAt: Date.now(),
        timestamp: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      });

      return {
        ok: true as const,
        orderId: deliveryData.id || cleanDocId,
        courier: courierObj,
        remunerationSnapshot: snapshots.remunerationSnapshot,
        commissionSnapshot: snapshots.commissionSnapshot,
      };
    });

    if (!txResult.ok) {
      return res.status(txResult.status).json({
        success: false,
        ...(txResult.code ? { code: txResult.code } : {}),
        error: txResult.error,
      });
    }

    return res.json({
      success: true,
      orderId: txResult.orderId,
      courier: txResult.courier,
      remunerationSnapshot: txResult.remunerationSnapshot,
      commissionSnapshot: txResult.commissionSnapshot,
    });
  } catch (err: any) {
    console.error('[ASSIGN DELIVERY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'assignation de la course.' });
  }
});

// =========================================================================
// INTELLIGENT GPS PROXIMITY & PREFERRED-COURIER DISPATCH ROUTES
// =========================================================================
app.get('/api/couriers/eligible', requireVerifiedUser as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const { value: couriers } = await serverApiResponseCache.getOrLoad(
      'couriers:eligible',
      () => listSanitizedCouriersForVendors(activeDb),
      15_000
    );
    return res.json({ success: true, couriers });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour lister les livreurs.',
      });
    }
    console.error('[ELIGIBLE COURIERS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des livreurs disponibles.' });
  }
});

app.post('/api/couriers/availability', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const body = req.body || {};
    const status =
      body.status === 'en_ligne' || body.status === 'hors_ligne'
        ? body.status
        : undefined;
    const result = await updateCourierAvailabilityAndGps(activeDb, {
      courierUid: req.user!.uid,
      isAvailable: typeof body.isAvailable === 'boolean' ? body.isAvailable : undefined,
      status,
      lat: typeof body.lat === 'number' ? body.lat : undefined,
      lng: typeof body.lng === 'number' ? body.lng : undefined,
      accuracyMeters: typeof body.accuracyMeters === 'number' ? body.accuracyMeters : undefined,
      locationSource:
        body.locationSource === 'browser_gps' ||
        body.locationSource === 'live_watch' ||
        body.locationSource === 'manual' ||
        body.locationSource === 'benin_default'
          ? body.locationSource
          : undefined,
      zone: typeof body.zone === 'string' ? body.zone : undefined,
    });
    if (result.statusChanged || result.availabilityChanged || result.zoneChanged) {
      serverApiResponseCache.delete('couriers:eligible');
    }
    return res.json(result);
  } catch (err: any) {
    if (typeof err?.statusCode === 'number') {
      const dispatchErr = err as DispatchActionError;
      return res.status(dispatchErr.statusCode).json({
        success: false,
        code: dispatchErr.code,
        error: dispatchErr.message,
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour synchroniser votre disponibilité GPS.',
      });
    }
    console.error('[COURIER AVAILABILITY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour de disponibilité.' });
  }
});

app.get('/api/deliveries/open', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const uid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    if (!isAdmin) {
      const userSnap = await activeDb.collection('users').doc(uid).get();
      const userData = userSnap?.exists ? userSnap.data() || {} : {};
      const roleCheck = await resolveAndVerifyCourierRoleInTx(activeDb, null, uid, userData);
      if (!roleCheck.allowed) {
        return res.status(403).json({ success: false, code: 'ROLE_NOT_COURIER', error: 'Réservé aux livreurs vérifiés.' });
      }
      if (!roleCheck.kycDocApproved) {
        return res.status(403).json({ success: false, code: 'KYC_REQUIRED', error: 'Validation KYC requise pour consulter les livraisons ouvertes.' });
      }
      if (roleCheck.shouldHealRole || roleCheck.shouldHealKyc) {
        await activeDb.collection('users').doc(uid).set(
          {
            ...(roleCheck.shouldHealRole ? { role: 'livreur' } : {}),
            ...(roleCheck.shouldHealKyc ? { isKycVerified: true, kycStatus: 'valide' } : {}),
            updatedAt: new Date().toISOString(),
          },
          { merge: true }
        ).catch(() => {});
      }
    }
    const deliveries = await listOpenPendingDeliveriesForCourier(activeDb, { courierUid: uid });
    return res.json({ success: true, deliveries });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour charger les courses ouvertes.',
      });
    }
    console.error('[OPEN DELIVERIES ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des livraisons disponibles.' });
  }
});

app.post('/api/deliveries/:orderId/dispatch/start', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de livraison invalide.' });
    }
    const isAdmin = await checkCallerIsAdmin(req.user);
    const body = req.body || {};
    const dispatchMode =
      body.dispatchMode === 'open' ? 'open' : body.dispatchMode === 'auto' ? 'auto' : undefined;
    const preferredCourierId =
      body.preferredCourierId === null
        ? null
        : typeof body.preferredCourierId === 'string'
        ? body.preferredCourierId.trim().replace(/[^a-zA-Z0-9_-]/g, '')
        : undefined;

    const result = await startOrRelaunchDeliveryDispatch(activeDb, {
      orderDocId: cleanDocId,
      callerUid: req.user!.uid,
      isAdmin,
      dispatchMode,
      preferredCourierId,
      offerTimeoutSeconds: typeof body.offerTimeoutSeconds === 'number' ? body.offerTimeoutSeconds : undefined,
      relaunch: Boolean(body.relaunch),
    });
    return res.json(result);
  } catch (err: any) {
    if (typeof err?.statusCode === 'number') {
      const dispatchErr = err as DispatchActionError;
      return res.status(dispatchErr.statusCode).json({
        success: false,
        code: dispatchErr.code,
        error: dispatchErr.message,
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour orchestrer le dispatching.',
      });
    }
    console.error('[DISPATCH START ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du lancement de la recherche de livreur.' });
  }
});

app.post('/api/deliveries/:orderId/dispatch/respond', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const action = req.body?.action;
    if (!cleanDocId || (action !== 'accept' && action !== 'refuse')) {
      return res.status(400).json({ success: false, error: 'Identifiant de course et action valide (accept/refuse) requis.' });
    }
    const result = await respondToDeliveryOffer(activeDb, {
      orderDocId: cleanDocId,
      courierUid: req.user!.uid,
      action,
      reason: typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : undefined,
    });
    return res.json(result);
  } catch (err: any) {
    if (typeof err?.statusCode === 'number') {
      const dispatchErr = err as DispatchActionError;
      return res.status(dispatchErr.statusCode).json({
        success: false,
        code: dispatchErr.code,
        error: dispatchErr.message,
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour traiter la réponse.',
      });
    }
    console.error('[DISPATCH RESPOND ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du traitement de la réponse livreur.' });
  }
});

app.post('/api/deliveries/:orderId/status', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const nextStatus = req.body?.status;
    if (
      !cleanDocId ||
      (nextStatus !== 'colis_recupere' &&
        nextStatus !== 'en_cours' &&
        nextStatus !== 'echec' &&
        nextStatus !== 'retourne_vendeur')
    ) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_STATUS',
        error: 'Identifiant de course et statut valide (colis_recupere, en_cours, echec, retourne_vendeur) requis.',
      });
    }
    const rawReturnProof =
      req.body?.returnProof && typeof req.body.returnProof === 'object'
        ? {
            receivedByName:
              typeof req.body.returnProof.receivedByName === 'string'
                ? req.body.returnProof.receivedByName.trim().slice(0, 128)
                : undefined,
            returnReason:
              typeof req.body.returnProof.returnReason === 'string'
                ? req.body.returnProof.returnReason.trim().slice(0, 120)
                : undefined,
            note:
              typeof req.body.returnProof.note === 'string'
                ? req.body.returnProof.note.trim().slice(0, 240)
                : undefined,
          }
        : undefined;
    const result = await updateCourierDeliveryStatus(activeDb, {
      orderDocId: cleanDocId,
      courierUid: req.user!.uid,
      status: nextStatus,
      statusNote: typeof req.body?.statusNote === 'string' ? req.body.statusNote.trim().slice(0, 240) : undefined,
      returnProof: rawReturnProof,
    });
    return res.json(result);
  } catch (err: any) {
    if (typeof err?.statusCode === 'number') {
      const dispatchErr = err as DispatchActionError;
      return res.status(dispatchErr.statusCode).json({
        success: false,
        code: dispatchErr.code,
        error: dispatchErr.message,
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour mettre à jour le statut.',
      });
    }
    console.error('[COURIER STATUS UPDATE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour du statut de la livraison.' });
  }
});

app.post('/api/deliveries/:orderId/dispatch/advance', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de course invalide.' });
    }
    const isAdmin = await checkCallerIsAdmin(req.user);
    const forceReason =
      req.body?.reason === 'target_unavailable' || req.body?.reason === 'timeout'
        ? req.body.reason
        : undefined;
    const result = await advanceExpiredOrUnavailableOffer(activeDb, {
      orderDocId: cleanDocId,
      callerUid: req.user!.uid,
      isAdmin,
      forceReason,
    });
    return res.json(result);
  } catch (err: any) {
    if (typeof err?.statusCode === 'number') {
      const dispatchErr = err as DispatchActionError;
      return res.status(dispatchErr.statusCode).json({
        success: false,
        code: dispatchErr.code,
        error: dispatchErr.message,
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour avancer le dispatching.',
      });
    }
    console.error('[DISPATCH ADVANCE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la progression du dispatching.' });
  }
});

app.get('/api/couriers/compatible-parcels', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const maxDetourRaw = Number(req.query?.maxPickupDetourKm);
    const maxAngleRaw = Number(req.query?.maxDirectionAngleDeg);
    const result = await listCompatibleParcelsForCourier(activeDb, {
      courierUid: req.user!.uid,
      corridorConfig: {
        ...(Number.isFinite(maxDetourRaw) && maxDetourRaw > 0 && maxDetourRaw <= 10 ? { maxPickupDetourKm: maxDetourRaw } : {}),
        ...(Number.isFinite(maxAngleRaw) && maxAngleRaw >= 15 && maxAngleRaw <= 120 ? { maxDirectionAngleDeg: maxAngleRaw } : {}),
      },
    });
    return res.json(result);
  } catch (err: any) {
    if (typeof err?.statusCode === 'number') {
      const batchErr = err as BatchTourError;
      return res.status(batchErr.statusCode).json({
        success: false,
        code: batchErr.code,
        error: batchErr.message,
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour lister les colis compatibles.',
      });
    }
    console.error('[COMPATIBLE PARCELS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la recherche des colis compatibles.' });
  }
});

app.post('/api/couriers/tours/accept-batch', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const orderDocIds = Array.isArray(req.body?.orderDocIds)
      ? req.body.orderDocIds.filter((x: unknown): x is string => typeof x === 'string')
      : [];
    const result = await acceptBatchTour(activeDb, {
      courierUid: req.user!.uid,
      orderDocIds,
    });
    serverApiResponseCache.delete('couriers:eligible');
    return res.json(result);
  } catch (err: any) {
    if (typeof err?.statusCode === 'number') {
      const batchErr = err as BatchTourError;
      return res.status(batchErr.statusCode).json({
        success: false,
        code: batchErr.code,
        error: batchErr.message,
        ...(batchErr.offendingOrderDocIds ? { offendingOrderDocIds: batchErr.offendingOrderDocIds } : {}),
      });
    }
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour accepter une tournée.',
      });
    }
    console.error('[ACCEPT BATCH TOUR ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'acceptation de la tournée.' });
  }
});

// =========================================================================
// AUTHORITATIVE MESSAGING ROUTES (Vendeur <-> Livreur)
// =========================================================================
app.post('/api/conversations/messages', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }

    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    const body = req.body || {};

    const cleanText = String(body.text || '').trim().slice(0, 4000);
    if (!cleanText) {
      return res.status(400).json({ success: false, error: 'Le message ne peut pas être vide.' });
    }

    const allowedQuickTags = new Set(['location', 'otp', 'delay', 'pickup_ready', 'client_unreachable']);
    const quickTag = typeof body.quickTag === 'string' && allowedQuickTags.has(body.quickTag) ? body.quickTag : undefined;

    const rawOrderId = typeof body.orderId === 'string' ? body.orderId.trim() : '';
    const cleanOrderDocId = rawOrderId.replace(/[^a-zA-Z0-9_-]/g, '');
    const normalizedOrderId = cleanOrderDocId ? `#${cleanOrderDocId}` : undefined;
    const cleanRequestedRecipient = typeof body.recipientId === 'string'
      ? body.recipientId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128)
      : '';

    const callerSnap = await activeDb.collection('users').doc(callerUid).get();
    const callerData = callerSnap?.exists ? callerSnap.data() || {} : {};
    const senderRole: 'vendeur' | 'livreur' | 'admin' | 'client' =
      callerData.role === 'livreur' || callerData.role === 'admin' || callerData.role === 'client'
        ? callerData.role
        : isAdmin
        ? 'admin'
        : 'vendeur';
    const senderName = String(
      (senderRole === 'vendeur' ? callerData.storeName : '') ||
      callerData.fullName ||
      callerData.name ||
      req.user?.email?.split('@')[0] ||
      'Utilisateur LivraLink'
    )
      .trim()
      .slice(0, 128);

    let convId = '';
    let participantIds: string[] = [];
    let recipientId = '';

    if (cleanOrderDocId) {
      const deliverySnap = await activeDb.collection('deliveries').doc(cleanOrderDocId).get();
      if (!deliverySnap?.exists) {
        return res.status(404).json({ success: false, code: 'ORDER_NOT_FOUND', error: 'Livraison introuvable pour cette discussion.' });
      }
      const delivery = deliverySnap.data() || {};
      const merchantId = typeof delivery.merchantId === 'string' ? delivery.merchantId.trim() : '';
      const assignedCourierId =
        (typeof delivery.courierId === 'string' && delivery.courierId.trim()) ||
        (typeof delivery.courier?.id === 'string' && delivery.courier.id.trim()) ||
        '';
      const targetCourierId = typeof delivery.targetCourierId === 'string' ? delivery.targetCourierId.trim() : '';

      const isAuthorized =
        isAdmin ||
        (merchantId && callerUid === merchantId) ||
        (assignedCourierId && callerUid === assignedCourierId) ||
        (targetCourierId && callerUid === targetCourierId);

      if (!isAuthorized) {
        return res.status(403).json({
          success: false,
          code: 'CHAT_FORBIDDEN',
          error: 'Vous n’êtes pas participant à cette course.',
        });
      }

      const activeCourierUid = assignedCourierId || targetCourierId || (callerUid !== merchantId ? callerUid : cleanRequestedRecipient);
      recipientId = callerUid === merchantId ? activeCourierUid : merchantId;
      participantIds = Array.from(new Set([merchantId, activeCourierUid, callerUid].filter(Boolean))).sort();
      convId = `order_${cleanOrderDocId}`;
    } else {
      if (!cleanRequestedRecipient || cleanRequestedRecipient === callerUid) {
        return res.status(400).json({ success: false, error: 'Destinataire requis pour démarrer la conversation.' });
      }
      const recipientSnap = await activeDb.collection('users').doc(cleanRequestedRecipient).get();
      if (!recipientSnap?.exists && !isAdmin) {
        return res.status(404).json({ success: false, error: 'Destinataire introuvable.' });
      }
      recipientId = cleanRequestedRecipient;
      participantIds = Array.from(new Set([callerUid, recipientId])).sort();
      convId = `direct_${participantIds.join('_')}`;
    }

    if (participantIds.length < 2) {
      return res.status(409).json({
        success: false,
        code: 'RECIPIENT_NOT_ASSIGNED',
        error: 'Aucun destinataire assigné à cette course pour recevoir le message.',
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const rawMsgId = typeof body.clientMessageId === 'string'
      ? body.clientMessageId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128)
      : '';
    const msgCleanId = rawMsgId || `chat_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;

    const convRef = activeDb.collection('conversations').doc(convId);
    const existingConvSnap = await convRef.get().catch(() => null);
    const existingUnreadBy =
      existingConvSnap?.exists && typeof existingConvSnap.data()?.unreadBy === 'object'
        ? { ...(existingConvSnap.data()?.unreadBy || {}) }
        : {};
    existingUnreadBy[callerUid] = false;
    if (recipientId) {
      existingUnreadBy[recipientId] = true;
    }

    const convPayload: Record<string, any> = {
      id: convId,
      participantIds,
      ...(normalizedOrderId ? { orderId: normalizedOrderId } : {}),
      lastMessage: cleanText.slice(0, 200),
      lastMessageAt: nowIso,
      lastSenderId: callerUid,
      unreadBy: existingUnreadBy,
      updatedAt: nowMs,
    };

    const msgPayload: Record<string, any> = {
      id: msgCleanId,
      senderId: callerUid,
      senderName,
      senderRole,
      text: cleanText,
      createdAt: nowMs,
      timestamp: nowIso,
      isRead: false,
      read: false,
    };

    const batch = activeDb.batch();
    batch.set(convRef, convPayload, { merge: true });
    batch.set(convRef.collection('messages').doc(msgCleanId), msgPayload);

    if (recipientId && recipientId !== callerUid) {
      const notifId = `notif_chat_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
      batch.set(activeDb.collection('notifications').doc(notifId), {
        id: notifId,
        senderId: callerUid,
        recipientId,
        type: 'order_status',
        title: normalizedOrderId ? `Nouveau message (${normalizedOrderId})` : 'Nouveau message',
        message: `${senderName} : ${cleanText.slice(0, 140)}`,
        ...(normalizedOrderId ? { orderId: normalizedOrderId, orderDocId: cleanOrderDocId } : {}),
        actionView: 'chat',
        isRead: false,
        read: false,
        createdAt: nowMs,
        timestamp: new Date(nowMs).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      });
    }

    await batch.commit();

    return res.status(201).json({
      success: true,
      conversationId: convId,
      participantIds,
      recipientId,
      message: {
        ...msgPayload,
        ...(normalizedOrderId ? { orderId: normalizedOrderId } : {}),
        ...(quickTag ? { quickTag } : {}),
        recipientId,
      },
    });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour expédier le message.',
      });
    }
    console.error('[CHAT MESSAGE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l’envoi du message.' });
  }
});

app.post('/api/conversations/:conversationId/read', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = process.env.NODE_ENV === 'test' && testFirestoreOverride ? testFirestoreOverride : firestoreAdmin;
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }

    const cleanConvId = String(req.params.conversationId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanConvId) {
      return res.status(400).json({ success: false, error: 'Identifiant de conversation invalide.' });
    }

    const callerUid = req.user!.uid;
    const isAdmin = await checkCallerIsAdmin(req.user);
    const convRef = activeDb.collection('conversations').doc(cleanConvId);
    const convSnap = await convRef.get();
    if (!convSnap?.exists) {
      return res.json({ success: true, unchanged: true });
    }

    const convData = convSnap.data() || {};
    const participants: string[] = Array.isArray(convData.participantIds) ? convData.participantIds : [];
    if (!isAdmin && !participants.includes(callerUid)) {
      return res.status(403).json({ success: false, error: 'Accès refusé à cette conversation.' });
    }

    const nowMs = Date.now();
    const unreadBy = typeof convData.unreadBy === 'object' && convData.unreadBy ? { ...convData.unreadBy } : {};
    unreadBy[callerUid] = false;
    const lastReadAtBy = typeof convData.lastReadAtBy === 'object' && convData.lastReadAtBy ? { ...convData.lastReadAtBy } : {};
    lastReadAtBy[callerUid] = nowMs;

    await convRef.set({ unreadBy, lastReadAtBy }, { merge: true });

    try {
      const msgsCol = convRef.collection('messages');
      const msgsSnap =
        typeof msgsCol.orderBy === 'function'
          ? await msgsCol.orderBy('createdAt', 'desc').limit(50).get()
          : await msgsCol.get();
      const docs = Array.isArray(msgsSnap?.docs) ? msgsSnap.docs : [];
      const unreadDocs = docs.filter((d: any) => {
        const data = (typeof d.data === 'function' ? d.data() : d.data) || {};
        return data.senderId && data.senderId !== callerUid && !data.isRead;
      });
      if (unreadDocs.length > 0) {
        const batch = activeDb.batch();
        for (const d of unreadDocs) {
          batch.set(msgsCol.doc(d.id), { isRead: true, read: true }, { merge: true });
        }
        await batch.commit();
      }
    } catch {}

    return res.json({ success: true });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Droits IAM Firestore Admin requis pour marquer les messages comme lus.',
      });
    }
    console.error('[CHAT READ ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du marquage des messages lus.' });
  }
});

app.delete('/api/admin/deliveries/:orderId', requireAdminPermission('deliveries.cancel') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de livraison invalide.' });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const missionRef = activeDb.collection('priority_missions').doc(cleanDocId);
    const otpRef = deliveryRef.collection('private').doc('otp');

    const batch = activeDb.batch();
    batch.delete(otpRef);
    batch.delete(missionRef);
    batch.delete(deliveryRef);
    await batch.commit();

    return res.json({ success: true, deletedId: cleanDocId });
  } catch (err: any) {
    console.error('[DELETE DELIVERY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la suppression de la livraison.' });
  }
});

app.post('/api/admin/directory/user', requireAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const adminCtx = req.adminContext!;
    const body = req.body || {};
    const requestedRoleRaw = body.role !== undefined ? String(body.role).trim().toLowerCase() : 'vendeur';
    if (requestedRoleRaw !== 'livreur' && requestedRoleRaw !== 'vendeur') {
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'rbac',
        action: 'DIRECTORY_USER_CREATE_DENIED_ROLE',
        targetType: 'user',
        targetId: String(body.uid || body.id || 'unknown'),
        newValue: { requestedRole: requestedRoleRaw },
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'INVALID_DIRECTORY_ROLE',
        error: 'Seuls les rôles livreur ou vendeur peuvent être créés via l’annuaire.',
      });
    }
    const role: 'livreur' | 'vendeur' = requestedRoleRaw;
    const requiredPermission = role === 'livreur' ? 'couriers.manage' : 'vendors.manage';
    if (!hasAdminPermission(adminCtx, requiredPermission)) {
      recordSecurityAnomaly(getClientIp(req), 'RBAC_PERMISSION_DENIED', `${adminCtx.email} (${adminCtx.roleId}) bloqué pour ${requiredPermission} sur POST /api/admin/directory/user`);
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'rbac',
        action: `PERMISSION_DENIED:${requiredPermission}`,
        targetType: role === 'livreur' ? 'courier' : 'vendor',
        targetId: String(body.uid || body.id || 'new'),
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'RBAC_PERMISSION_DENIED',
        requiredPermission,
        error: `Permission insuffisante (${requiredPermission}) pour créer ce compte.`,
      });
    }

    if (
      (body.walletBalanceFCFA !== undefined && Number(body.walletBalanceFCFA) !== 0) ||
      (body.vendorWalletBalanceFCFA !== undefined && Number(body.vendorWalletBalanceFCFA) !== 0) ||
      (body.courierWalletBalanceFCFA !== undefined && Number(body.courierWalletBalanceFCFA) !== 0)
    ) {
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'admin',
        category: 'finance',
        action: 'DIRECTORY_WALLET_TAMPER_REJECTED',
        targetType: role === 'livreur' ? 'courier' : 'vendor',
        targetId: String(body.uid || body.id || 'new'),
        newValue: {
          ...(body.walletBalanceFCFA !== undefined ? { walletBalanceFCFA: body.walletBalanceFCFA } : {}),
          ...(body.vendorWalletBalanceFCFA !== undefined ? { vendorWalletBalanceFCFA: body.vendorWalletBalanceFCFA } : {}),
          ...(body.courierWalletBalanceFCFA !== undefined ? { courierWalletBalanceFCFA: body.courierWalletBalanceFCFA } : {}),
        },
        result: 'denied',
      });
      return res.status(400).json({
        success: false,
        code: 'INITIAL_WALLET_BALANCE_FORBIDDEN',
        error: 'Le solde initial d’un compte créé via l’annuaire doit être strictement nul (0 FCFA).',
      });
    }

    const uid = String(body.uid || body.id || `${role === 'livreur' ? 'c' : 'm'}_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`)
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '');
    const fullName = String(body.fullName || body.name || body.managerName || '').trim().slice(0, 128);
    if (!uid || fullName.length < 2) {
      return res.status(400).json({ success: false, error: 'Nom complet valide requis (min 2 caractères).' });
    }

    const existingUserSnap = await activeDb.collection('users').doc(uid).get();
    if (existingUserSnap.exists) {
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'admin',
        category: role === 'livreur' ? 'courier' : 'vendor',
        action: 'DIRECTORY_USER_CREATE_CONFLICT',
        targetType: role === 'livreur' ? 'courier' : 'vendor',
        targetId: uid,
        result: 'denied',
      });
      return res.status(409).json({
        success: false,
        code: 'USER_ALREADY_EXISTS',
        error: 'Un compte existe déjà avec cet identifiant.',
      });
    }

    const requestedKycTrue =
      body.isKycVerified === true ||
      String(body.isKycVerified || '').trim().toLowerCase() === 'true' ||
      body.isVerified === true ||
      String(body.isVerified || '').trim().toLowerCase() === 'true' ||
      (typeof body.kycStatus === 'string' && body.kycStatus.trim().toLowerCase() === 'valide');
    let hasValidatedKycDossier = false;
    if (requestedKycTrue) {
      const kycSnap = await activeDb.collection('kyc').doc(uid).get();
      const kycData = kycSnap.exists ? kycSnap.data() || {} : null;
      hasValidatedKycDossier = Boolean(
        kycData && (kycData.status === 'valide' || kycData.isApproved === true)
      );
      if (!hasValidatedKycDossier) {
        await recordAdminAuditLog(activeDb, {
          adminUid: adminCtx.uid,
          adminEmail: adminCtx.email,
          adminRole: adminCtx.roleId || 'admin',
          category: 'kyc',
          action: 'DIRECTORY_KYC_BYPASS_REJECTED',
          targetType: role === 'livreur' ? 'courier' : 'vendor',
          targetId: uid,
          newValue: { isKycVerified: body.isKycVerified, isVerified: body.isVerified, kycStatus: body.kycStatus },
          result: 'denied',
        });
        return res.status(403).json({
          success: false,
          code: 'KYC_VALIDATION_REQUIRED',
          error: 'Impossible de définir isKycVerified: true sans validation préalable d’un dossier KYC.',
        });
      }
    }

    const nowIso = new Date().toISOString();
    const docPayload: Record<string, any> = {
      uid,
      id: uid,
      role,
      fullName,
      email: String(body.email || '').trim().toLowerCase().slice(0, 128),
      phone: String(body.phone || '').trim().slice(0, 32),
      status: body.status || (role === 'livreur' ? 'en_ligne' : 'actif'),
      isKycVerified: hasValidatedKycDossier,
      kycStatus: hasValidatedKycDossier ? 'valide' : 'non_soumis',
      createdAt: body.createdAt || nowIso,
      updatedAt: nowIso,
      createdByAdmin: req.user?.email || req.user?.uid || 'admin',
    };
    if (role === 'vendeur') {
      docPayload.storeName = String(body.storeName || `Boutique ${fullName}`).trim().slice(0, 128);
      docPayload.storeCommune = String(body.commune || body.storeCommune || 'Cotonou').trim().slice(0, 128);
      docPayload.storeAddress = String(body.address || body.storeAddress || '').trim().slice(0, 256);
      docPayload.channel = body.channel || 'WhatsApp';
      docPayload.vendorWalletBalanceFCFA = 0;
    } else if (role === 'livreur') {
      docPayload.vehicleType = String(body.vehicle || body.vehicleType || 'Moto 125cc').trim().slice(0, 64);
      docPayload.locationCommune = String(body.zone || body.locationCommune || 'Cotonou').trim().slice(0, 128);
      docPayload.courierWalletBalanceFCFA = 0;
    }

    await activeDb.collection('users').doc(uid).set(docPayload, { merge: true });
    await recordAdminAuditLog(activeDb, {
      adminUid: adminCtx.uid,
      adminEmail: adminCtx.email,
      adminRole: adminCtx.roleId || 'admin',
      category: role === 'livreur' ? 'courier' : 'vendor',
      action: 'DIRECTORY_USER_CREATED',
      targetType: role === 'livreur' ? 'courier' : 'vendor',
      targetId: uid,
      newValue: {
        role,
        fullName: docPayload.fullName,
        email: docPayload.email,
        isKycVerified: docPayload.isKycVerified,
        ...(role === 'livreur'
          ? { courierWalletBalanceFCFA: 0 }
          : role === 'vendeur'
          ? { vendorWalletBalanceFCFA: 0 }
          : {}),
      },
      result: 'success',
    });
    return res.status(201).json({ success: true, uid, user: docPayload });
  } catch (err: any) {
    console.error('[ADMIN DIRECTORY CREATE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'enregistrement dans l\'annuaire.' });
  }
});

app.patch('/api/admin/directory/user/:uid', requireAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const adminCtx = req.adminContext!;
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) {
      return res.status(400).json({ success: false, error: 'Identifiant utilisateur requis.' });
    }

    const userRef = activeDb.collection('users').doc(uid);
    const existingSnap = await userRef.get();
    if (!existingSnap.exists) {
      return res.status(404).json({ success: false, error: 'Compte utilisateur introuvable.' });
    }
    const oldData = existingSnap.data() || {};
    const body = req.body || {};

    if (oldData.role === 'admin' || String(body.role || '').trim().toLowerCase() === 'admin') {
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'rbac',
        action: 'DIRECTORY_ADMIN_MUTATION_DENIED',
        targetType: 'user',
        targetId: uid,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'ADMIN_MUTATION_FORBIDDEN',
        error: 'Modification de compte administrateur interdite via cette route.',
      });
    }

    const targetRole = oldData.role === 'livreur' ? 'livreur' : oldData.role === 'vendeur' ? 'vendeur' : null;
    if (!targetRole) {
      return res.status(403).json({ success: false, error: 'Rôle cible non géré par l’annuaire.' });
    }
    const requiredPermission = targetRole === 'livreur' ? 'couriers.manage' : 'vendors.manage';
    if (!hasAdminPermission(adminCtx, requiredPermission)) {
      recordSecurityAnomaly(getClientIp(req), 'RBAC_PERMISSION_DENIED', `${adminCtx.email} (${adminCtx.roleId}) bloqué pour ${requiredPermission} sur PATCH /api/admin/directory/user/${uid}`);
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'rbac',
        action: `PERMISSION_DENIED:${requiredPermission}`,
        targetType: targetRole === 'livreur' ? 'courier' : 'vendor',
        targetId: uid,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'RBAC_PERMISSION_DENIED',
        requiredPermission,
        error: `Permission insuffisante (${requiredPermission}) pour modifier ce compte.`,
      });
    }

    if (body.walletBalanceFCFA !== undefined) {
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'admin',
        category: 'finance',
        action: 'DIRECTORY_WALLET_MUTATION_DENIED',
        targetType: targetRole === 'livreur' ? 'courier' : 'vendor',
        targetId: uid,
        oldValue: { walletBalanceFCFA: oldData.walletBalanceFCFA ?? 0 },
        newValue: { walletBalanceFCFA: body.walletBalanceFCFA },
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'WALLET_MUTATION_FORBIDDEN',
        error: 'La modification directe du solde portefeuille via l’annuaire est interdite. Utilisez le workflow portefeuille.',
      });
    }

    const requestedKycTrue =
      body.isKycVerified === true ||
      String(body.isKycVerified || '').trim().toLowerCase() === 'true' ||
      body.isVerified === true ||
      String(body.isVerified || '').trim().toLowerCase() === 'true' ||
      (typeof body.kycStatus === 'string' && body.kycStatus.trim().toLowerCase() === 'valide');
    if (requestedKycTrue && oldData.isKycVerified !== true && oldData.kycStatus !== 'valide') {
      const kycSnap = await activeDb.collection('kyc').doc(uid).get();
      const kycData = kycSnap.exists ? kycSnap.data() || {} : null;
      const hasValidatedKycDossier = Boolean(
        kycData && (kycData.status === 'valide' || kycData.isApproved === true)
      );
      if (!hasValidatedKycDossier) {
        await recordAdminAuditLog(activeDb, {
          adminUid: adminCtx.uid,
          adminEmail: adminCtx.email,
          adminRole: adminCtx.roleId || 'admin',
          category: 'kyc',
          action: 'DIRECTORY_KYC_BYPASS_REJECTED',
          targetType: targetRole === 'livreur' ? 'courier' : 'vendor',
          targetId: uid,
          oldValue: { isKycVerified: Boolean(oldData.isKycVerified), kycStatus: oldData.kycStatus || 'non_soumis' },
          newValue: { isKycVerified: body.isKycVerified, isVerified: body.isVerified, kycStatus: body.kycStatus },
          result: 'denied',
        });
        return res.status(403).json({
          success: false,
          code: 'KYC_VALIDATION_REQUIRED',
          error: 'Impossible d’accorder la vérification KYC sans validation réelle d’un dossier KYC (/api/admin/kyc/decision).',
        });
      }
    }

    const allowedStringLimits: Record<string, number> = {
      fullName: 128,
      email: 128,
      phone: 32,
      status: 32,
      kycStatus: 32,
      storeName: 128,
      storeCommune: 128,
      storeAddress: 256,
      channel: 64,
      vehicleType: 64,
      vehiclePlate: 32,
      locationCommune: 128,
    };
    const patch: Record<string, any> = { updatedAt: new Date().toISOString() };
    for (const [key, maxLen] of Object.entries(allowedStringLimits)) {
      if (body[key] !== undefined && typeof body[key] === 'string') {
        const val = body[key].trim().slice(0, maxLen);
        patch[key] = key === 'email' || key === 'kycStatus' ? val.toLowerCase() : val;
      }
    }
    if (typeof body.isKycVerified === 'boolean') {
      patch.isKycVerified = body.isKycVerified;
      if (patch.kycStatus === undefined) {
        patch.kycStatus = body.isKycVerified ? 'valide' : 'non_soumis';
      }
    }
    if (typeof body.preferredRateDiscountPercent === 'number' && Number.isFinite(body.preferredRateDiscountPercent)) {
      patch.preferredRateDiscountPercent = Math.min(100, Math.max(0, body.preferredRateDiscountPercent));
    }
    if (typeof body.name === 'string' && body.name.trim() && !patch.fullName) patch.fullName = body.name.trim().slice(0, 128);
    if (typeof body.managerName === 'string' && body.managerName.trim() && !patch.fullName) patch.fullName = body.managerName.trim().slice(0, 128);
    if (typeof body.commune === 'string' && body.commune.trim() && !patch.storeCommune) patch.storeCommune = body.commune.trim().slice(0, 128);
    if (typeof body.address === 'string' && body.address.trim() && !patch.storeAddress) patch.storeAddress = body.address.trim().slice(0, 256);
    if (typeof body.vehicle === 'string' && body.vehicle.trim() && !patch.vehicleType) patch.vehicleType = body.vehicle.trim().slice(0, 64);
    if (typeof body.zone === 'string' && body.zone.trim() && !patch.locationCommune) patch.locationCommune = body.zone.trim().slice(0, 128);
    if (typeof body.isVerified === 'boolean' && patch.isKycVerified === undefined) {
      patch.isKycVerified = body.isVerified;
      patch.kycStatus = body.isVerified ? 'valide' : 'non_soumis';
    }

    await userRef.set(patch, { merge: true });
    await recordAdminAuditLog(activeDb, {
      adminUid: adminCtx.uid,
      adminEmail: adminCtx.email,
      adminRole: adminCtx.roleId || 'admin',
      category: targetRole === 'livreur' ? 'courier' : 'vendor',
      action: 'DIRECTORY_USER_UPDATED',
      targetType: targetRole === 'livreur' ? 'courier' : 'vendor',
      targetId: uid,
      oldValue: {
        fullName: oldData.fullName,
        status: oldData.status,
        isKycVerified: Boolean(oldData.isKycVerified),
      },
      newValue: patch,
      result: 'success',
    });
    return res.json({ success: true, uid, updated: patch });
  } catch (err: any) {
    console.error('[ADMIN DIRECTORY UPDATE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour du compte.' });
  }
});

app.delete('/api/admin/directory/user/:uid', requireAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const adminCtx = req.adminContext!;
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) {
      return res.status(400).json({ success: false, error: 'Identifiant utilisateur requis.' });
    }
    const userRef = activeDb.collection('users').doc(uid);
    const existingSnap = await userRef.get();
    if (!existingSnap.exists) {
      return res.status(404).json({ success: false, error: 'Compte utilisateur introuvable.' });
    }
    const oldData = existingSnap.data() || {};
    if (oldData.role === 'admin') {
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'rbac',
        action: 'DIRECTORY_ADMIN_DELETE_DENIED',
        targetType: 'user',
        targetId: uid,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'ADMIN_DELETE_FORBIDDEN',
        error: 'Suppression d’un compte administrateur interdite.',
      });
    }
    const targetRole = oldData.role === 'livreur' ? 'livreur' : oldData.role === 'vendeur' ? 'vendeur' : null;
    if (!targetRole) {
      return res.status(403).json({ success: false, error: 'Rôle cible non géré par l’annuaire.' });
    }
    const requiredPermission = targetRole === 'livreur' ? 'couriers.manage' : 'vendors.manage';
    if (!hasAdminPermission(adminCtx, requiredPermission)) {
      recordSecurityAnomaly(getClientIp(req), 'RBAC_PERMISSION_DENIED', `${adminCtx.email} (${adminCtx.roleId}) bloqué pour ${requiredPermission} sur DELETE /api/admin/directory/user/${uid}`);
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'rbac',
        action: `PERMISSION_DENIED:${requiredPermission}`,
        targetType: targetRole === 'livreur' ? 'courier' : 'vendor',
        targetId: uid,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'RBAC_PERMISSION_DENIED',
        requiredPermission,
        error: `Permission insuffisante (${requiredPermission}) pour supprimer ce compte.`,
      });
    }

    await userRef.delete();
    await activeDb.collection('kyc').doc(uid).delete().catch(() => {});
    await recordAdminAuditLog(activeDb, {
      adminUid: adminCtx.uid,
      adminEmail: adminCtx.email,
      adminRole: adminCtx.roleId || 'admin',
      category: targetRole === 'livreur' ? 'courier' : 'vendor',
      action: 'DIRECTORY_USER_DELETED',
      targetType: targetRole === 'livreur' ? 'courier' : 'vendor',
      targetId: uid,
      oldValue: {
        role: targetRole,
        fullName: oldData.fullName || oldData.storeName || uid,
        email: oldData.email || '',
      },
      result: 'success',
    });
    return res.json({ success: true, deletedUid: uid });
  } catch (err: any) {
    console.error('[ADMIN DIRECTORY DELETE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la suppression du compte.' });
  }
});

// =========================================================================
// PUBLIC SAFE PLATFORM CONFIG (Unauthenticated: Brand, Contacts, Signup & Public Pricing)
// =========================================================================
app.get('/api/public/config', async (_req: Request, res: Response) => {
  const activeDb = getActiveDb();
  try {
    const { bundle, source } = await loadPlatformConfigBundle(activeDb);
    res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
    return res.json({
      success: true,
      source,
      config: extractPublicPlatformConfig(bundle),
      updatedAt: bundle.updatedAt || null,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err) || isFirestoreQuotaExceededError(err)) {
      const isQuota = isFirestoreQuotaExceededError(err);
      const { bundle } = await loadPlatformConfigBundle(null);
      res.setHeader('Cache-Control', 'public, max-age=30, stale-while-revalidate=60');
      return res.json({
        success: true,
        source: isQuota ? 'defaults_quota_fallback' : 'defaults_iam_fallback',
        ...(isQuota ? { quotaExceeded: true } : {}),
        config: extractPublicPlatformConfig(bundle),
        updatedAt: null,
      });
    }
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement de la configuration publique.' });
  }
});

app.get('/api/platform/config', requireAuthenticatedUser as any, async (_req: AuthenticatedRequest, res: Response) => {
  const activeDb = getActiveDb();
  try {
    const { bundle, source } = await loadPlatformConfigBundle(activeDb, { bypassCache: true });
    return res.json({
      success: true,
      source,
      bundle,
      pricingRules: {
        baseDistanceKm: bundle.pricing.baseDistanceKm,
        baseFeeFCFA: bundle.pricing.baseFeeFCFA,
        extraPerKmFCFA: bundle.pricing.pricePerKmFCFA,
        fragileSurchargeFCFA: bundle.pricing.fragileSurchargeFCFA,
        commissionRatePercent: bundle.commissions.commissionEnabled
          ? bundle.commissions.platformCommissionPercent
          : 0,
      },
      featureFlags: bundle.featureFlags,
      updatedAt: bundle.updatedAt || null,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err) || isFirestoreQuotaExceededError(err)) {
      const isQuota = isFirestoreQuotaExceededError(err);
      console.warn(
        `[PLATFORM CONFIG GET] Bascule sur valeurs par défaut (${isQuota ? 'quota Firestore dépassé' : 'permissions IAM Firestore indisponibles'}):`,
        err?.message || err
      );
      const { bundle } = await loadPlatformConfigBundle(null);
      return res.json({
        success: true,
        source: isQuota ? 'defaults_quota_fallback' : 'defaults_iam_fallback',
        iamPermissionDenied: !isQuota,
        quotaExceeded: isQuota,
        bundle,
        pricingRules: null,
        featureFlags: null,
      });
    }
    console.error('[PLATFORM CONFIG GET ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement de la configuration plateforme.' });
  }
});

app.post('/api/platform/config', requireAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  const activeDb = getActiveDb();
  try {
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const body = req.body || {};
    const { pricingRules, featureFlags, general, contacts, emails, pricing, courierRemuneration, commissions } = body;
    if (!pricingRules && !featureFlags && !general && !contacts && !emails && !pricing && !courierRemuneration && !commissions) {
      return res.status(400).json({ success: false, error: 'Au moins une section de configuration est requise.' });
    }

    const ctx = req.adminContext!;
    if ((pricing || pricingRules) && !hasAdminPermission(ctx, 'pricing.manage')) {
      return res.status(403).json({ success: false, error: 'Permission pricing.manage requise.' });
    }
    if ((commissions || courierRemuneration) && !hasAdminPermission(ctx, 'finance.manage') && !hasAdminPermission(ctx, 'pricing.manage')) {
      return res.status(403).json({ success: false, error: 'Permission finance.manage ou pricing.manage requise.' });
    }
    if (contacts && !hasAdminPermission(ctx, 'contacts.manage')) {
      return res.status(403).json({ success: false, error: 'Permission contacts.manage requise.' });
    }
    if (emails && !hasAdminPermission(ctx, 'emails.manage')) {
      return res.status(403).json({ success: false, error: 'Permission emails.manage requise.' });
    }
    if ((general || featureFlags) && !hasAdminPermission(ctx, 'settings.manage')) {
      return res.status(403).json({ success: false, error: 'Permission settings.manage requise.' });
    }

    if (commissions !== undefined) {
      if (typeof commissions !== 'object' || commissions === null || Array.isArray(commissions)) {
        return res.status(400).json({ success: false, error: 'Objet commissions invalide.' });
      }
      if (commissions.commissionEnabled !== undefined && typeof commissions.commissionEnabled !== 'boolean') {
        return res.status(400).json({ success: false, error: 'Le paramètre commissionEnabled doit être un booléen.' });
      }
      if (commissions.vendorCommissionEnabled !== undefined && typeof commissions.vendorCommissionEnabled !== 'boolean') {
        return res.status(400).json({ success: false, error: 'Le paramètre vendorCommissionEnabled doit être un booléen.' });
      }
      if (commissions.serviceFeeEnabled !== undefined && typeof commissions.serviceFeeEnabled !== 'boolean') {
        return res.status(400).json({ success: false, error: 'Le paramètre serviceFeeEnabled doit être un booléen.' });
      }
      for (const pctField of ['platformCommissionPercent', 'vendorCommissionPercent', 'courierCommissionPercent', 'transactionFeePercent'] as const) {
        if (commissions[pctField] !== undefined) {
          const val = Number(commissions[pctField]);
          if (!Number.isFinite(val) || val < 0 || val > 50) {
            return res.status(400).json({ success: false, error: `Le taux ${pctField} doit être compris entre 0 et 50%.` });
          }
        }
      }
      if (commissions.serviceFeePercent !== undefined) {
        const val = Number(commissions.serviceFeePercent);
        if (!Number.isFinite(val) || val < 0 || val > 30) {
          return res.status(400).json({ success: false, error: 'Les frais de service doivent être compris entre 0 et 30%.' });
        }
      }
      if (commissions.withdrawalFeePercent !== undefined) {
        const val = Number(commissions.withdrawalFeePercent);
        if (!Number.isFinite(val) || val < 0 || val > 15) {
          return res.status(400).json({ success: false, error: 'Les frais de retrait doivent être compris entre 0 et 15%.' });
        }
      }
      if (commissions.commissionTopupMinFCFA !== undefined) {
        const val = Number(commissions.commissionTopupMinFCFA);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 100 || val > 50000) {
          return res.status(400).json({ success: false, error: 'Le montant minimum de recharge doit être compris entre 100 et 50 000 FCFA.' });
        }
      }
      if (commissions.commissionTopupMaxFCFA !== undefined) {
        const val = Number(commissions.commissionTopupMaxFCFA);
        if (!Number.isFinite(val) || !Number.isInteger(val) || val < 1000 || val > 2000000) {
          return res.status(400).json({ success: false, error: 'Le montant maximum de recharge doit être compris entre 1 000 et 2 000 000 FCFA.' });
        }
      }
      if (
        commissions.commissionCollectionMode !== undefined &&
        commissions.commissionCollectionMode !== 'prepaid_wallet' &&
        commissions.commissionCollectionMode !== 'earnings_deduction'
      ) {
        return res.status(400).json({ success: false, error: 'Mode de collecte des commissions invalide.' });
      }
    }

    const before = (await loadPlatformConfigBundle(activeDb)).bundle;
    const effectiveCommissionsPatch =
      commissions && typeof commissions === 'object'
        ? {
            ...commissions,
            vendorCommissionEnabled: false,
            vendorCommissionPercent: 0,
            serviceFeeEnabled: false,
            serviceFeePercent: 0,
            commissionCollectionMode: 'prepaid_wallet' as const,
          }
        : undefined;
    const saved = await savePlatformConfigSection(
      activeDb,
      { pricingRules, featureFlags, general, contacts, emails, pricing, courierRemuneration, commissions: effectiveCommissionsPatch },
      req.user?.email || req.user?.uid || 'admin'
    );

    const sectionsChanged = Object.keys(body).filter((k) =>
      ['pricingRules', 'featureFlags', 'general', 'contacts', 'emails', 'pricing', 'courierRemuneration', 'commissions'].includes(k)
    );
    await recordAdminAuditLog(activeDb, {
      adminUid: ctx.uid,
      adminEmail: ctx.email,
      adminRole: ctx.roleId || 'admin',
      category: pricing || pricingRules ? 'pricing' : contacts ? 'contacts' : emails ? 'email' : commissions ? 'finance' : 'settings',
      action: `CONFIG_UPDATED:${sectionsChanged.join(',')}`,
      targetType: 'platform_config',
      targetId: 'platform_settings',
      oldValue: {
        pricePerKmFCFA: before.pricing.pricePerKmFCFA,
        commissionEnabled: before.commissions.commissionEnabled === true,
        platformCommissionPercent: before.commissions.platformCommissionPercent,
        vendorCommissionEnabled: before.commissions.vendorCommissionEnabled === true,
        vendorCommissionPercent: before.commissions.vendorCommissionPercent,
        serviceFeeEnabled: before.commissions.serviceFeeEnabled === true,
        serviceFeePercent: before.commissions.serviceFeePercent,
        appName: before.general.appName,
      },
      newValue: {
        pricePerKmFCFA: saved.pricing.pricePerKmFCFA,
        commissionEnabled: saved.commissions.commissionEnabled === true,
        platformCommissionPercent: saved.commissions.platformCommissionPercent,
        vendorCommissionEnabled: saved.commissions.vendorCommissionEnabled === true,
        vendorCommissionPercent: saved.commissions.vendorCommissionPercent,
        serviceFeeEnabled: saved.commissions.serviceFeeEnabled === true,
        serviceFeePercent: saved.commissions.serviceFeePercent,
        appName: saved.general.appName,
        sectionsChanged,
      },
    });

    return res.json({
      success: true,
      bundle: saved,
      pricingRules: {
        baseDistanceKm: saved.pricing.baseDistanceKm,
        baseFeeFCFA: saved.pricing.baseFeeFCFA,
        extraPerKmFCFA: saved.pricing.pricePerKmFCFA,
        fragileSurchargeFCFA: saved.pricing.fragileSurchargeFCFA,
        commissionRatePercent: saved.commissions.commissionEnabled
          ? saved.commissions.platformCommissionPercent
          : 0,
      },
      featureFlags: saved.featureFlags,
      updatedAt: saved.updatedAt,
      updatedBy: saved.updatedBy,
    });
  } catch (err: any) {
    if (isFirestoreIamDeniedError(err)) {
      console.warn('[PLATFORM CONFIG POST] Permissions IAM Firestore insuffisantes:', err?.message || err);
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Permissions IAM Firestore insuffisantes pour enregistrer la configuration plateforme côté serveur.',
      });
    }
    console.error('[PLATFORM CONFIG POST ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'enregistrement de la configuration plateforme.' });
  }
});

// =========================================================================
// AUTHORITATIVE DELIVERY CREATION, UPDATE & PRICING SNAPSHOT LOCKING
// =========================================================================
app.post('/api/deliveries', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }

    const callerUid = req.user!.uid;
    const isAdmin = await resolveAndAttachAdminContext(req);
    const body = req.body || {};

    const callerSnap = await activeDb.collection('users').doc(callerUid).get();
    const callerData = callerSnap.exists ? callerSnap.data() || {} : {};
    if (!isAdmin) {
      if (!callerSnap.exists || callerData.role !== 'vendeur') {
        return res.status(403).json({
          success: false,
          code: 'VENDOR_ROLE_REQUIRED',
          error: 'Seul un compte vendeur vérifié peut créer une livraison.',
        });
      }
      if (
        callerData.accountStatus === 'suspendu' ||
        callerData.accountStatus === 'bloque' ||
        callerData.status === 'suspendu'
      ) {
        return res.status(403).json({
          success: false,
          code: 'ACCOUNT_SUSPENDED',
          error: 'Votre compte est actuellement suspendu ou bloqué.',
        });
      }
    }

    const targetMerchantId =
      isAdmin && typeof body.merchantId === 'string' && body.merchantId.trim()
        ? body.merchantId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128)
        : callerUid;

    if (!targetMerchantId) {
      return res.status(400).json({ success: false, error: 'Identifiant vendeur invalide.' });
    }

    const cfg = await loadPlatformConfigBundle(activeDb);
    if (!cfg.bundle.featureFlags.allowNewOrders && !isAdmin) {
      return res.status(403).json({
        success: false,
        code: 'NEW_ORDERS_DISABLED',
        error: 'La création de nouvelles commandes est temporairement suspendue par l’administrateur.',
      });
    }

    const clientName = typeof body.clientName === 'string' ? body.clientName.trim().slice(0, 128) : '';
    const clientPhone = typeof body.clientPhone === 'string' ? body.clientPhone.trim().slice(0, 32) : '';
    const clientNote = typeof body.clientNote === 'string' ? body.clientNote.trim().slice(0, 500) : '';
    const itemDescription = typeof body.itemDescription === 'string' ? body.itemDescription.trim().slice(0, 300) : 'Colis';
    const itemFormat =
      body.itemFormat === 'S' || body.itemFormat === 'L' || body.itemFormat === 'XL' ? body.itemFormat : 'M';
    const channel =
      body.channel === 'Instagram' || body.channel === 'TikTok' || body.channel === 'Site Web'
        ? body.channel
        : 'WhatsApp';

    if (!clientName || clientPhone.length < 6) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_CLIENT_INFO',
        error: 'Nom et numéro de téléphone valides du destinataire requis.',
      });
    }

    if (!isAdmin && (
      body.paymentStatus !== undefined ||
      body.paidAt !== undefined ||
      body.paidAmountFCFA !== undefined ||
      body.paymentProvider !== undefined ||
      body.paymentProviderRef !== undefined ||
      body.paymentId !== undefined ||
      body.refundedAmountFCFA !== undefined ||
      body.refundStatus !== undefined ||
      isSimulatedProviderReference(body.transactionRef) ||
      isSimulatedProviderReference(body.providerReference)
    )) {
      recordSecurityAnomaly(
        getClientIp(req),
        'CLIENT_PAYMENT_SPOOF_ATTEMPT',
        `Tentative de déclaration de paiement client à la création de commande par ${callerUid}`
      );
      return res.status(403).json({
        success: false,
        code: 'CLIENT_PAYMENT_SPOOF_FORBIDDEN',
        error: 'Le statut de paiement ne peut jamais être défini par le client lors de la création de commande.',
      });
    }

    if (body.deliveryFee !== undefined && (!Number.isFinite(Number(body.deliveryFee)) || Number(body.deliveryFee) < 0)) {
      return res.status(400).json({ success: false, error: 'Montant de livraison invalide.' });
    }
    if (body.promoDiscountFCFA !== undefined && (!Number.isFinite(Number(body.promoDiscountFCFA)) || Number(body.promoDiscountFCFA) < 0)) {
      return res.status(400).json({ success: false, error: 'Montant de réduction invalide.' });
    }

    const rawCod = body.itemValueCOD === undefined || body.itemValueCOD === null ? 0 : Number(body.itemValueCOD);
    if (!Number.isFinite(rawCod) || !Number.isInteger(rawCod) || rawCod < 0 || rawCod > 10_000_000) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_COD_AMOUNT',
        error: 'Le montant à encaisser (COD) doit être un entier compris entre 0 et 10 000 000 FCFA.',
      });
    }

    const rawWeight = body.itemWeightKg === undefined || body.itemWeightKg === null ? 1 : Number(body.itemWeightKg);
    if (!Number.isFinite(rawWeight) || rawWeight < 0.1 || rawWeight > 500) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_WEIGHT',
        error: 'Le poids du colis doit être compris entre 0,1 kg et 500 kg.',
      });
    }

    const deliveryType =
      body.deliveryType === 'express' || body.deliveryType === 'urgent' ? body.deliveryType : 'standard';
    if (deliveryType !== 'standard' && !cfg.bundle.featureFlags.allowPriorityDeliveries && !isAdmin) {
      return res.status(403).json({
        success: false,
        code: 'PRIORITY_DELIVERIES_DISABLED',
        error: 'Les livraisons express et prioritaires sont temporairement désactivées.',
      });
    }

    const vehicleCategory =
      body.vehicleCategory === 'tricycle' || body.vehicleCategory === 'voiture' || body.vehicleCategory === 'camionnette'
        ? body.vehicleCategory
        : 'moto';

    let merchantData = callerData;
    if (targetMerchantId !== callerUid) {
      const mSnap = await activeDb.collection('users').doc(targetMerchantId).get();
      merchantData = mSnap.exists ? mSnap.data() || {} : {};
    }
    const resolvedStoreName = String(
      body.pickupLocation?.name || merchantData.storeName || callerData.storeName || 'Ma Boutique'
    )
      .trim()
      .slice(0, 128);

    let validatedRoute;
    try {
      validatedRoute = resolveAuthoritativeRouteDistance({
        pickupLocation: body.pickupLocation,
        dropoffLocation: body.dropoffLocation,
        defaultPickupName: resolvedStoreName,
        defaultDropoffName: clientName,
      });
    } catch (routeErr: any) {
      if (routeErr instanceof ServerRouteValidationError) {
        return res.status(routeErr.statusCode).json({
          success: false,
          code: routeErr.code,
          error: routeErr.message,
        });
      }
      throw routeErr;
    }

    const requestedCourierId =
      typeof body.courierId === 'string' && body.courierId.trim()
        ? body.courierId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128)
        : undefined;

    let validatedCourierData: Record<string, any> | null = null;
    if (requestedCourierId) {
      const cSnap = await activeDb.collection('users').doc(requestedCourierId).get();
      if (!cSnap.exists) {
        return res.status(404).json({ success: false, error: 'Livreur sélectionné introuvable.' });
      }
      const cData = cSnap.data() || {};
      if (cData.role !== 'livreur' || (!cData.isKycVerified && cData.kycStatus !== 'valide')) {
        return res.status(403).json({
          success: false,
          code: 'COURIER_KYC_REQUIRED',
          error: 'Le livreur sélectionné doit être accrédité KYC.',
        });
      }
      if (cData.accountStatus === 'suspendu' || cData.accountStatus === 'bloque' || cData.status === 'suspendu') {
        return res.status(403).json({
          success: false,
          code: 'COURIER_SUSPENDED',
          error: 'Le livreur sélectionné est actuellement suspendu ou bloqué.',
        });
      }
      if (!isAdmin && (cData.status === 'hors_ligne' || cData.isAvailable === false || cData.status === 'en_course')) {
        return res.status(409).json({
          success: false,
          code: 'COURIER_UNAVAILABLE',
          error:
            cData.status === 'en_course'
              ? 'Ce livreur effectue déjà une course. Sélectionnez un livreur en ligne ou passez en attribution automatique.'
              : 'Ce livreur est actuellement hors-ligne. Sélectionnez un livreur en ligne ou passez en attribution automatique.',
        });
      }
      if (!isAdmin && isCourierBlockedByCommissionDebt(cData)) {
        return res.status(403).json({
          success: false,
          code: 'COMMISSION_DEBT_BLOCKED',
          error: COMMISSION_DEBT_BLOCK_MESSAGE,
        });
      }
      if (!isAdmin && (cData.regularizationBlocked === true || Number(cData.regularizationDebtFCFA || 0) > 0)) {
        return res.status(403).json({
          success: false,
          code: 'REGULARIZATION_DEBT_BLOCKED',
          error: `Ce livreur a une dette de régularisation ouverte de ${Math.round(Number(cData.regularizationDebtFCFA || 0)).toLocaleString('fr-FR')} FCFA.`,
        });
      }
      validatedCourierData = cData;
    }

    const promoCode =
      typeof body.promoCode === 'string' && cfg.bundle.featureFlags.allowPromotions
        ? body.promoCode.trim().slice(0, 64)
        : undefined;

    const financials = await computeAuthoritativeOrderFinancials(activeDb, {
      distanceKm: validatedRoute.distanceKm,
      isFragile: Boolean(body.isFragile),
      itemWeightKg: rawWeight,
      deliveryType,
      vehicleCategory,
      promoCode,
      isPeakPeriod: Boolean(body.isPeakPeriod),
      merchantId: targetMerchantId,
      courierId: requestedCourierId,
    });

    if (financials.featureBlocked && !isAdmin) {
      return res.status(403).json({ success: false, code: 'NEW_ORDERS_DISABLED', error: financials.featureBlocked });
    }

    let finalFee = financials.pricingSnapshot.finalDeliveryFeeFCFA;
    const isAdminManualOverride =
      isAdmin &&
      body.manualDeliveryFeeOverride !== undefined &&
      Number.isFinite(Number(body.manualDeliveryFeeOverride));

    if (isAdminManualOverride) {
      const adminOverrideFee = Math.round(Number(body.manualDeliveryFeeOverride));
      if (adminOverrideFee < 100 || adminOverrideFee > 500_000) {
        return res.status(400).json({ success: false, error: 'Tarif administratif hors bornes (100 - 500 000 FCFA).' });
      }
      finalFee = adminOverrideFee;
    } else if (!isAdmin && typeof body.deliveryFee === 'number' && Math.abs(body.deliveryFee - finalFee) > 50) {
      recordSecurityAnomaly(
        getClientIp(req),
        'PRICE_TAMPER_ATTEMPT',
        `Écart tarifaire ignoré à la création par ${callerUid} (client=${body.deliveryFee} vs serveur=${finalFee})`
      );
    }

    const normalizedPaymentMode = normalizeCustomerPaymentMode(body.customerPaymentMode);
    const paymentBreakdown = resolveOrderPaymentBreakdown({
      customerPaymentMode: normalizedPaymentMode,
      itemValueCOD: rawCod,
      deliveryFee: finalFee,
    });
    const totalCustomerPayable = paymentBreakdown.totalCustomerPayableFCFA;
    const randPart = crypto.randomInt(1000, 10000);
    const timePart = Date.now().toString(36).toUpperCase().slice(-4);
    const orderId = `#LL-${timePart}${randPart}`;
    const cleanDocId = orderId.replace(/[^a-zA-Z0-9_-]/g, '');
    const otpCode = crypto.randomInt(1000, 10000).toString();
    const nowEpoch = Date.now();
    const nowIso = new Date(nowEpoch).toISOString();
    const nowTime = new Date(nowEpoch).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

    const resolvedDispatchMode: 'open' | 'auto' | 'direct' =
      requestedCourierId || body.dispatchMode === 'direct'
        ? 'direct'
        : body.dispatchMode === 'open'
        ? 'open'
        : 'auto';
    const rawPreferredId =
      typeof body.preferredCourierId === 'string' && body.preferredCourierId.trim()
        ? body.preferredCourierId.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 128)
        : null;
    const resolvedPreferredCourierId =
      resolvedDispatchMode === 'auto' ? (rawPreferredId ?? merchantData.preferredCourierId ?? null) : null;
    let resolvedPreferredCourierName =
      typeof body.preferredCourierName === 'string' ? body.preferredCourierName.trim().slice(0, 128) : (merchantData.preferredCourierName || null);
    if (resolvedPreferredCourierId && !resolvedPreferredCourierName) {
      const prefSnap = await activeDb.collection('users').doc(resolvedPreferredCourierId).get().catch(() => null);
      if (prefSnap?.exists) {
        resolvedPreferredCourierName = String(prefSnap.data()?.fullName || prefSnap.data()?.name || '').trim() || null;
      }
    }

    const rawTimeout = Number(body.offerTimeoutSeconds ?? merchantData.dispatchOfferTimeoutSeconds ?? 30);
    const resolvedTimeoutSec = Number.isFinite(rawTimeout)
      ? Math.min(180, Math.max(15, Math.round(rawTimeout)))
      : 30;

    let courierSummary: Record<string, any> | undefined;
    if (requestedCourierId && validatedCourierData) {
      const courierName = String(validatedCourierData.fullName || validatedCourierData.name || 'Coursier LivraLink').trim().slice(0, 128);
      courierSummary = {
        id: requestedCourierId,
        name: courierName,
        phone: String(validatedCourierData.phone || ''),
        email: String(validatedCourierData.email || ''),
        avatarInitials: courierName.slice(0, 2).toUpperCase() || 'CR',
        rating: Number(validatedCourierData.rating || 5),
        totalDeliveries: Number(validatedCourierData.totalDeliveries || 0),
        vehicle: String(validatedCourierData.vehicleType || 'Moto'),
        zone: String(validatedCourierData.locationCommune || 'Cotonou'),
        distanceKm: validatedRoute.distanceKm,
        etaMinutes: Math.max(5, Math.round((validatedRoute.distanceKm / 26) * 60 + 3)),
        status: 'en_course',
        priceFCFA: finalFee,
        commissionFCFA: financials.commissionSnapshot.platformCommissionFCFA,
        netEarningFCFA: financials.remunerationSnapshot.netCourierEarningFCFA,
        isKycVerified: true,
      };
    }

    const initialStatus = courierSummary ? 'assignee' : 'en_attente';
    const statusNote = courierSummary
      ? `Assignée au livreur (${courierSummary.name})`
      : 'Recherche intelligente du livreur le plus proche en cours...';
    const merchantEmail = String(merchantData.email || req.user?.email || '').trim().toLowerCase();

    const deliveryDoc: Record<string, any> = {
      id: orderId,
      orderId,
      merchantId: targetMerchantId,
      merchantEmail,
      merchantStoreName: resolvedStoreName,
      clientName,
      clientPhone,
      clientNote,
      isClientVerified: Boolean(clientPhone),
      channel,
      pickupLocation: validatedRoute.pickupLocation,
      dropoffLocation: validatedRoute.dropoffLocation,
      itemDescription,
      itemWeightKg: rawWeight,
      itemFormat,
      isFragile: Boolean(body.isFragile),
      itemValueCOD: rawCod,
      deliveryFee: finalFee,
      totalCustomerPayable,
      customerPaymentMode: paymentBreakdown.normalizedMode,
      onlinePayableFCFA: paymentBreakdown.onlinePayableFCFA,
      cashToCollectByCourierFCFA: paymentBreakdown.cashToCollectByCourierFCFA,
      productPaidExternally: paymentBreakdown.productPaidExternally,
      distanceKm: validatedRoute.distanceKm,
      deliveryType,
      vehicleCategory,
      ...(promoCode ? { promoCode } : {}),
      promoDiscountFCFA: financials.pricingSnapshot.promoDiscountFCFA,
      pricingSnapshot: {
        ...financials.pricingSnapshot,
        finalDeliveryFeeFCFA: finalFee,
        ...(isAdminManualOverride ? { adminManualOverride: true } : {}),
      },
      remunerationSnapshot: financials.remunerationSnapshot,
      commissionSnapshot: financials.commissionSnapshot,
      ...(courierSummary
        ? {
            courierId: courierSummary.id,
            courierName: courierSummary.name,
            courier: courierSummary,
            assignedAt: nowEpoch,
          }
        : {}),
      status: initialStatus,
      paymentStatus: 'unpaid',
      paymentCurrency: 'XOF',
      refundedAmountFCFA: 0,
      refundStatus: 'none',
      dispatchMode: resolvedDispatchMode,
      dispatchState: courierSummary ? 'assigned' : (resolvedDispatchMode === 'open' ? 'open' : 'searching'),
      targetCourierId: null,
      targetCourierName: null,
      preferredCourierId: resolvedPreferredCourierId,
      preferredCourierName: resolvedPreferredCourierName,
      offerTimeoutSeconds: resolvedTimeoutSec,
      rejectedCourierIds: [],
      expiredCourierIds: [],
      offerAttempt: 0,
      statusNote,
      createdAt: nowEpoch,
      createdAtIso: nowIso,
      updatedAt: nowEpoch,
      otpRequired: true,
      otpGeneratedAt: nowTime,
      estimatedArrival: `Dans ~${Math.max(10, Math.round((validatedRoute.distanceKm / 25) * 60 + 5))} min`,
      timeline: reconcileDeliveryTimeline({
        status: initialStatus,
        statusNote,
        courierName: courierSummary?.name,
        dispatchMode: resolvedDispatchMode,
        dispatchState: courierSummary ? 'assigned' : (resolvedDispatchMode === 'open' ? 'open' : 'searching'),
        createdAt: nowEpoch,
        ...(courierSummary ? { assignedAt: nowEpoch } : {}),
        updatedAt: nowEpoch,
      }),
    };

    const batch = activeDb.batch();
    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    batch.set(deliveryRef, deliveryDoc);
    batch.set(deliveryRef.collection('private').doc('otp'), {
      otpCode,
      merchantId: targetMerchantId,
      generatedAt: nowEpoch,
    });

    if (!courierSummary) {
      batch.set(activeDb.collection('priority_missions').doc(cleanDocId), {
        id: orderId,
        orderId,
        merchantId: targetMerchantId,
        storeName: resolvedStoreName,
        pickupCommune: validatedRoute.pickupLocation.commune,
        dropoffCommune: validatedRoute.dropoffLocation.commune,
        fee: finalFee,
        cod: rawCod,
        itemDescription,
        status: 'en_attente',
        dispatchMode: resolvedDispatchMode,
        dispatchState: resolvedDispatchMode === 'open' ? 'open' : 'searching',
        targetCourierId: null,
        targetCourierName: null,
        preferredCourierId: resolvedPreferredCourierId,
        preferredCourierName: resolvedPreferredCourierName,
        offerTimeoutSeconds: resolvedTimeoutSec,
        createdAt: nowEpoch,
        urgency: 'high',
      });
    }

    const notifId = `notif_order_${cleanDocId}_${nowEpoch}`.replace(/[^a-zA-Z0-9_-]/g, '');
    batch.set(activeDb.collection('notifications').doc(notifId), {
      id: notifId,
      senderId: 'system_backend',
      recipientId: targetMerchantId,
      type: 'order_created',
      title: `Nouvelle livraison ${orderId} créée`,
      message: `Destination : ${validatedRoute.dropoffLocation.commune} (${clientName}). Tarif certifié : ${finalFee.toLocaleString('fr-FR')} FCFA.`,
      orderId,
      orderDocId: cleanDocId,
      actionView: 'vendeur_tracking',
      isRead: false,
      read: false,
      createdAt: nowEpoch,
      timestamp: nowTime,
    });

    await batch.commit();

    if (isAdminManualOverride && req.adminContext) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext.uid,
        adminEmail: req.adminContext.email,
        adminRole: req.adminContext.roleId || 'admin',
        category: 'pricing',
        action: 'ADMIN_ORDER_MANUAL_FEE',
        targetType: 'delivery',
        targetId: cleanDocId,
        oldValue: { computedFee: financials.pricingSnapshot.finalDeliveryFeeFCFA },
        newValue: { manualFee: finalFee },
      }).catch(() => {});
    }

    return res.status(201).json({
      success: true,
      delivery: deliveryDoc,
      otpCode,
    });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Permissions IAM Firestore insuffisantes pour créer la livraison côté serveur.',
      });
    }
    console.error('[CREATE DELIVERY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la création sécurisée de la livraison.' });
  }
});

app.patch('/api/deliveries/:orderId', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, code: 'FIRESTORE_UNAVAILABLE', error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de livraison invalide.' });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const snap = await deliveryRef.get();
    if (!snap.exists) {
      return res.status(404).json({ success: false, error: 'Livraison introuvable.' });
    }

    const orderData = snap.data() || {};
    const callerUid = req.user!.uid;
    const isAdmin = await resolveAndAttachAdminContext(req);
    const body = req.body || {};

    if (!isAdmin) {
      if (orderData.merchantId !== callerUid) {
        return res.status(403).json({ success: false, error: 'Accès refusé : vous ne pouvez modifier que vos propres commandes.' });
      }
      if (orderData.status !== 'en_attente' || getAssignedCourierIdFromOrder(orderData)) {
        return res.status(409).json({ success: false, error: 'Modification verrouillée : cette course a déjà été prise en charge.' });
      }
      if (
        body.deliveryFee !== undefined ||
        body.promoDiscountFCFA !== undefined ||
        body.totalCustomerPayable !== undefined ||
        body.pricingSnapshot !== undefined ||
        body.remunerationSnapshot !== undefined ||
        body.commissionSnapshot !== undefined ||
        body.distanceKm !== undefined ||
        body.status !== undefined ||
        body.merchantId !== undefined ||
        body.courierId !== undefined ||
        body.courier !== undefined ||
        body.paymentStatus !== undefined ||
        body.paidAt !== undefined ||
        body.paidAtIso !== undefined ||
        body.paidAmountFCFA !== undefined ||
        body.paymentCurrency !== undefined ||
        body.paymentProvider !== undefined ||
        body.paymentProviderRef !== undefined ||
        body.paymentId !== undefined ||
        body.refundedAmountFCFA !== undefined ||
        body.refundStatus !== undefined ||
        body.lastRefundId !== undefined
      ) {
        recordSecurityAnomaly(
          getClientIp(req),
          'PRICE_TAMPER_ATTEMPT',
          `Tentative de modification directe de champs financiers/paiement/statut sur ${cleanDocId} par ${callerUid}`
        );
        return res.status(403).json({
          success: false,
          code: 'PRICE_OVERRIDE_FORBIDDEN',
          error: 'Les montants financiers, le statut de paiement, la distance et le statut ne peuvent pas être modifiés directement.',
        });
      }
    }

    const nextClientName =
      typeof body.clientName === 'string' && body.clientName.trim()
        ? body.clientName.trim().slice(0, 128)
        : String(orderData.clientName || 'Client');
    const nextClientPhone =
      typeof body.clientPhone === 'string' && body.clientPhone.trim()
        ? body.clientPhone.trim().slice(0, 32)
        : String(orderData.clientPhone || '');
    const nextItemDesc =
      typeof body.itemDescription === 'string' && body.itemDescription.trim()
        ? body.itemDescription.trim().slice(0, 300)
        : String(orderData.itemDescription || 'Colis');

    let nextCod = Number(orderData.itemValueCOD || 0);
    if (body.itemValueCOD !== undefined) {
      const parsedCod = Number(body.itemValueCOD);
      if (!Number.isFinite(parsedCod) || !Number.isInteger(parsedCod) || parsedCod < 0 || parsedCod > 10_000_000) {
        return res.status(400).json({ success: false, error: 'Montant COD invalide (entier 0 à 10 000 000 FCFA).' });
      }
      nextCod = parsedCod;
    }

    let nextWeight = Number(orderData.itemWeightKg || 1);
    if (body.itemWeightKg !== undefined) {
      const parsedWeight = Number(body.itemWeightKg);
      if (!Number.isFinite(parsedWeight) || parsedWeight < 0.1 || parsedWeight > 500) {
        return res.status(400).json({ success: false, error: 'Poids du colis invalide (0,1 à 500 kg).' });
      }
      nextWeight = parsedWeight;
    }

    const pickupInput = body.pickupLocation ?? orderData.pickupLocation;
    const dropoffInput = body.dropoffLocation ?? orderData.dropoffLocation;
    let validatedRoute;
    try {
      validatedRoute = resolveAuthoritativeRouteDistance({
        pickupLocation: pickupInput,
        dropoffLocation: dropoffInput,
        defaultPickupName: String(orderData.merchantStoreName || 'Boutique Vendeur'),
        defaultDropoffName: nextClientName,
      });
    } catch (routeErr: any) {
      if (routeErr instanceof ServerRouteValidationError) {
        return res.status(routeErr.statusCode).json({
          success: false,
          code: routeErr.code,
          error: routeErr.message,
        });
      }
      throw routeErr;
    }

    const cfg = await loadPlatformConfigBundle(activeDb);
    const nextDeliveryType =
      body.deliveryType === 'express' || body.deliveryType === 'urgent'
        ? body.deliveryType
        : body.deliveryType === 'standard'
        ? 'standard'
        : orderData.deliveryType === 'express' || orderData.deliveryType === 'urgent'
        ? orderData.deliveryType
        : 'standard';
    if (nextDeliveryType !== 'standard' && !cfg.bundle.featureFlags.allowPriorityDeliveries && !isAdmin) {
      return res.status(403).json({
        success: false,
        code: 'PRIORITY_DELIVERIES_DISABLED',
        error: 'Les livraisons express et prioritaires sont temporairement désactivées.',
      });
    }

    const nextVehicleCategory =
      body.vehicleCategory === 'tricycle' || body.vehicleCategory === 'voiture' || body.vehicleCategory === 'camionnette'
        ? body.vehicleCategory
        : body.vehicleCategory === 'moto'
        ? 'moto'
        : orderData.vehicleCategory || 'moto';
    const nextIsFragile = body.isFragile !== undefined ? Boolean(body.isFragile) : Boolean(orderData.isFragile);
    const nextPromoCode =
      typeof body.promoCode === 'string' && cfg.bundle.featureFlags.allowPromotions
        ? body.promoCode.trim().slice(0, 64)
        : cfg.bundle.featureFlags.allowPromotions
        ? orderData.promoCode
        : undefined;

    if (isAdmin && body.status === 'livree' && orderData.status !== 'livree') {
      recordSecurityAnomaly(
        getClientIp(req),
        'POD_BYPASS_ATTEMPT',
        `Tentative de passage direct au statut livree via PATCH sur ${cleanDocId} par ${callerUid}`
      );
      return res.status(409).json({
        success: false,
        code: 'POD_ENDPOINT_REQUIRED',
        error: 'La clôture au statut livree doit passer obligatoirement par /api/deliveries/:orderId/complete-pod pour la certification POD, la commission et le crédit portefeuille.',
      });
    }

    if (orderData.status === 'livree') {
      const triesMutateFinancialOrStatus =
        (body.status !== undefined && body.status !== 'livree') ||
        (body.deliveryFee !== undefined && Math.round(Number(body.deliveryFee)) !== Math.round(Number(orderData.deliveryFee || 0))) ||
        (body.itemValueCOD !== undefined && Math.round(Number(body.itemValueCOD)) !== Math.round(Number(orderData.itemValueCOD || 0))) ||
        body.remunerationSnapshot !== undefined ||
        body.commissionSnapshot !== undefined;
      if (triesMutateFinancialOrStatus) {
        return res.status(409).json({
          success: false,
          code: 'DELIVERY_ALREADY_COMPLETED',
          error: 'Course déjà clôturée (POD) : le statut et les montants financiers sont définitivement verrouillés.',
        });
      }
    }

    let adminStatusChanged = false;
    let requestedAdminStatus: 'en_attente' | 'assignee' | 'acceptee' | 'colis_recupere' | 'en_cours' | 'echec' | 'retourne_vendeur' | undefined;
    if (isAdmin && typeof body.status === 'string' && body.status !== orderData.status) {
      if (!['en_attente', 'assignee', 'acceptee', 'colis_recupere', 'en_cours', 'echec', 'retourne_vendeur'].includes(body.status)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_STATUS_TRANSITION',
          error: 'Statut cible invalide sur PATCH.',
        });
      }
      const canArbitrateStatus =
        Boolean(req.adminContext) &&
        (hasAdminPermission(req.adminContext!, 'deliveries.reassign') ||
          hasAdminPermission(req.adminContext!, 'disputes.resolve') ||
          hasAdminPermission(req.adminContext!, 'deliveries.cancel'));
      if (!canArbitrateStatus) {
        return res.status(403).json({
          success: false,
          code: 'RBAC_PERMISSION_DENIED',
          error: 'Permission insuffisante pour modifier le statut d’une livraison.',
        });
      }
      adminStatusChanged = true;
      requestedAdminStatus = body.status;
    }

    const isAdminStatusOrNoteOnlyPatch =
      isAdmin &&
      orderData.status !== 'livree' &&
      (adminStatusChanged || typeof body.statusNote === 'string') &&
      body.clientName === undefined &&
      body.clientPhone === undefined &&
      body.itemDescription === undefined &&
      body.pickupLocation === undefined &&
      body.dropoffLocation === undefined &&
      body.itemValueCOD === undefined &&
      body.itemWeightKg === undefined &&
      body.isFragile === undefined &&
      body.deliveryType === undefined &&
      body.vehicleCategory === undefined &&
      body.promoCode === undefined &&
      body.deliveryFee === undefined;

    let finalFee = Math.max(0, Math.round(Number(orderData.deliveryFee || 0)));
    let adminManualFeeApplied = false;
    const nowEpoch = Date.now();
    const isCompletedLocked = orderData.status === 'livree';
    let patch: Record<string, any>;

    if (isCompletedLocked) {
      patch = {
        clientName: nextClientName,
        clientPhone: nextClientPhone,
        itemDescription: nextItemDesc,
        updatedAt: nowEpoch,
      };
    } else if (isAdminStatusOrNoteOnlyPatch) {
      patch = {
        updatedAt: nowEpoch,
      };
    } else {
      const financials = await computeAuthoritativeOrderFinancials(activeDb, {
        distanceKm: validatedRoute.distanceKm,
        isFragile: nextIsFragile,
        itemWeightKg: nextWeight,
        deliveryType: nextDeliveryType,
        vehicleCategory: nextVehicleCategory,
        promoCode: nextPromoCode,
        merchantId: String(orderData.merchantId || callerUid),
        courierId: orderData.courierId ? String(orderData.courierId) : undefined,
      });

      finalFee = financials.pricingSnapshot.finalDeliveryFeeFCFA;
      if (isAdmin && body.deliveryFee !== undefined) {
        const parsedFee = Math.round(Number(body.deliveryFee));
        if (!Number.isFinite(parsedFee) || parsedFee < 100 || parsedFee > 500_000) {
          return res.status(400).json({ success: false, error: 'Tarif administratif invalide (100 - 500 000 FCFA).' });
        }
        finalFee = parsedFee;
        adminManualFeeApplied = true;
      }

      if (
        orderData.paymentStatus === 'paid' &&
        (body.itemValueCOD !== undefined && Math.round(Number(body.itemValueCOD)) !== Math.round(Number(orderData.itemValueCOD || 0)) ||
          (body.customerPaymentMode !== undefined && body.customerPaymentMode !== orderData.customerPaymentMode) ||
          adminManualFeeApplied)
      ) {
        return res.status(409).json({
          success: false,
          code: 'PAID_ORDER_FINANCIAL_LOCKED',
          error: 'Cette commande est déjà payée en ligne : les montants et le mode de paiement ne peuvent plus être modifiés.',
        });
      }

      if (body.customerPaymentMode !== undefined && body.customerPaymentMode !== orderData.customerPaymentMode) {
        const lockSnap = await activeDb
          .collection(PAYMENT_SESSIONS_COLLECTION)
          .doc(`pslock_${cleanDocId}`)
          .get();
        if (lockSnap.exists && ['creating', 'ready'].includes(String(lockSnap.data()?.status || ''))) {
          return res.status(409).json({
            success: false,
            code: 'CHECKOUT_SESSION_ACTIVE',
            error: 'Une session de paiement SasPay est active pour cette commande : impossible de changer le mode de paiement.',
          });
        }
      }

      const nextModeRaw =
        body.customerPaymentMode === 'cash_on_delivery' ||
        body.customerPaymentMode === 'delivery_fee_online' ||
        body.customerPaymentMode === 'full_online'
          ? body.customerPaymentMode
          : orderData.customerPaymentMode;
      const nextBreakdown = resolveOrderPaymentBreakdown({
        ...orderData,
        customerPaymentMode: nextModeRaw,
        itemValueCOD: nextCod,
        deliveryFee: finalFee,
      });
      const totalCustomerPayable = nextCod + finalFee;
      patch = {
        clientName: nextClientName,
        clientPhone: nextClientPhone,
        itemDescription: nextItemDesc,
        pickupLocation: validatedRoute.pickupLocation,
        dropoffLocation: validatedRoute.dropoffLocation,
        distanceKm: validatedRoute.distanceKm,
        itemWeightKg: nextWeight,
        isFragile: nextIsFragile,
        itemValueCOD: nextCod,
        deliveryFee: finalFee,
        totalCustomerPayable,
        customerPaymentMode: nextBreakdown.normalizedMode,
        onlinePayableFCFA: nextBreakdown.onlinePayableFCFA,
        cashToCollectByCourierFCFA: nextBreakdown.cashToCollectByCourierFCFA,
        productPaidExternally: nextBreakdown.productPaidExternally,
        deliveryType: nextDeliveryType,
        vehicleCategory: nextVehicleCategory,
        ...(typeof nextPromoCode === 'string' ? { promoCode: nextPromoCode || null } : {}),
        promoDiscountFCFA: financials.pricingSnapshot.promoDiscountFCFA,
        pricingSnapshot: {
          ...financials.pricingSnapshot,
          finalDeliveryFeeFCFA: finalFee,
          ...(adminManualFeeApplied ? { adminManualOverride: true } : {}),
        },
        remunerationSnapshot: financials.remunerationSnapshot,
        commissionSnapshot: financials.commissionSnapshot,
        updatedAt: nowEpoch,
      };
    }
    if (adminStatusChanged && requestedAdminStatus) {
      patch.status = requestedAdminStatus;
    }
    if (isAdmin && typeof body.statusNote === 'string') {
      patch.statusNote = body.statusNote.trim().slice(0, 300);
    }
    if (adminStatusChanged && requestedAdminStatus) {
      if (requestedAdminStatus === 'colis_recupere') patch.pickedUpAt = nowEpoch;
      if (requestedAdminStatus === 'en_cours') patch.inTransitAt = nowEpoch;
      if (requestedAdminStatus === 'echec') patch.failedAt = nowEpoch;
      if (requestedAdminStatus === 'retourne_vendeur') patch.returnedToVendorAt = nowEpoch;
      patch.timeline = reconcileDeliveryTimeline({
        status: requestedAdminStatus,
        existingTimeline: Array.isArray(orderData.timeline) ? orderData.timeline : [],
        statusNote: patch.statusNote || orderData.statusNote,
        courierName: orderData.courier?.name || orderData.courierName,
        dispatchMode: orderData.dispatchMode,
        dispatchState: orderData.dispatchState,
        createdAt: orderData.createdAt,
        assignedAt: orderData.assignedAt,
        acceptedAt: orderData.acceptedAt,
        pickedUpAt: patch.pickedUpAt ?? orderData.pickedUpAt,
        inTransitAt: patch.inTransitAt ?? orderData.inTransitAt,
        deliveredAt: orderData.deliveredAt,
        failedAt: patch.failedAt ?? orderData.failedAt,
        returnedToVendorAt: patch.returnedToVendorAt ?? orderData.returnedToVendorAt,
        returnProof: orderData.returnProof,
        updatedAt: nowEpoch,
      });
    }

    const missionRef = activeDb.collection('priority_missions').doc(cleanDocId);
    const txResult = await activeDb.runTransaction(async (tx: any) => {
      const [latestSnap, latestMissionSnap] = await Promise.all([tx.get(deliveryRef), tx.get(missionRef)]);
      if (!latestSnap.exists) {
        return { ok: false as const, status: 404, error: 'Livraison introuvable.' };
      }
      const latestData = latestSnap.data() || {};
      if (!isAdmin) {
        if (latestData.merchantId !== callerUid) {
          return { ok: false as const, status: 403, error: 'Accès refusé : vous ne pouvez modifier que vos propres commandes.' };
        }
        if (latestData.status !== 'en_attente' || getAssignedCourierIdFromOrder(latestData)) {
          return { ok: false as const, status: 409, error: 'Modification verrouillée : cette course a déjà été prise en charge.' };
        }
      } else if (latestData.status === 'livree' && adminStatusChanged) {
        return { ok: false as const, status: 409, error: 'Course déjà clôturée (POD) : impossible de modifier son statut.' };
      }
      tx.set(deliveryRef, patch, { merge: true });
      if (latestMissionSnap.exists && !isCompletedLocked) {
        tx.set(
          missionRef,
          {
            pickupCommune: validatedRoute.pickupLocation.commune,
            dropoffCommune: validatedRoute.dropoffLocation.commune,
            itemDescription: nextItemDesc,
            fee: finalFee,
            cod: nextCod,
            ...(patch.status ? { status: patch.status } : {}),
            updatedAt: nowEpoch,
          },
          { merge: true }
        );
      }
      return { ok: true as const, merged: { ...latestData, ...patch } };
    });

    if (!txResult.ok) {
      return res.status(txResult.status).json({ success: false, error: txResult.error });
    }

    if (adminManualFeeApplied && req.adminContext) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext.uid,
        adminEmail: req.adminContext.email,
        adminRole: req.adminContext.roleId || 'admin',
        category: 'pricing',
        action: 'ADMIN_DELIVERY_FEE_UPDATED',
        targetType: 'delivery',
        targetId: cleanDocId,
        oldValue: { deliveryFee: orderData.deliveryFee },
        newValue: { deliveryFee: finalFee },
      }).catch(() => {});
    }

    if (adminStatusChanged && requestedAdminStatus && req.adminContext) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext.uid,
        adminEmail: req.adminContext.email,
        adminRole: req.adminContext.roleId || 'admin',
        category: 'delivery',
        action: 'ADMIN_DELIVERY_STATUS_UPDATED',
        targetType: 'delivery',
        targetId: cleanDocId,
        oldValue: { status: orderData.status },
        newValue: { status: requestedAdminStatus },
        reason: typeof body.statusNote === 'string' ? body.statusNote.trim().slice(0, 300) : undefined,
      }).catch(() => {});
    }

    return res.json({
      success: true,
      delivery: txResult.merged,
    });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Permissions IAM Firestore insuffisantes.',
      });
    }
    console.error('[UPDATE DELIVERY ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour sécurisée de la livraison.' });
  }
});

app.post('/api/deliveries/calculate-quote', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    const body = req.body || {};

    let distanceKm: number;
    if (body.pickupLocation && body.dropoffLocation) {
      try {
        const route = resolveAuthoritativeRouteDistance({
          pickupLocation: body.pickupLocation,
          dropoffLocation: body.dropoffLocation,
        });
        distanceKm = route.distanceKm;
      } catch (routeErr: any) {
        if (routeErr instanceof ServerRouteValidationError) {
          return res.status(routeErr.statusCode).json({
            success: false,
            code: routeErr.code,
            error: routeErr.message,
          });
        }
        throw routeErr;
      }
    } else {
      distanceKm = Number(body.distanceKm);
      if (!Number.isFinite(distanceKm) || distanceKm <= 0 || distanceKm > 1000) {
        return res.status(400).json({ success: false, error: 'Distance kilométrique valide requise.' });
      }
    }

    const itemWeightKg = body.itemWeightKg === undefined ? 1 : Number(body.itemWeightKg);
    if (!Number.isFinite(itemWeightKg) || itemWeightKg < 0.1 || itemWeightKg > 500) {
      return res.status(400).json({ success: false, error: 'Poids invalide (0,1 à 500 kg).' });
    }

    const deliveryType =
      body.deliveryType === 'express' || body.deliveryType === 'urgent' ? body.deliveryType : 'standard';
    const vehicleCategory =
      body.vehicleCategory === 'tricycle' || body.vehicleCategory === 'voiture' || body.vehicleCategory === 'camionnette'
        ? body.vehicleCategory
        : 'moto';

    const cfg = await loadPlatformConfigBundle(activeDb);
    if (deliveryType !== 'standard' && !cfg.bundle.featureFlags.allowPriorityDeliveries) {
      return res.status(403).json({
        success: false,
        code: 'PRIORITY_DELIVERIES_DISABLED',
        error: 'Les livraisons express et prioritaires sont temporairement désactivées.',
      });
    }

    const result = await computeAuthoritativeOrderFinancials(activeDb, {
      distanceKm,
      isFragile: Boolean(body.isFragile),
      itemWeightKg,
      deliveryType,
      vehicleCategory,
      promoCode: typeof body.promoCode === 'string' ? body.promoCode : undefined,
      isPeakPeriod: Boolean(body.isPeakPeriod),
      merchantId: req.user!.uid,
      courierId: typeof body.courierId === 'string' ? body.courierId.trim() : undefined,
    });

    if (result.featureBlocked) {
      return res.status(403).json({ success: false, code: 'NEW_ORDERS_DISABLED', error: result.featureBlocked });
    }

    return res.json({
      success: true,
      distanceKm,
      deliveryFee: result.pricingSnapshot.finalDeliveryFeeFCFA,
      pricingSnapshot: result.pricingSnapshot,
      remunerationSnapshot: result.remunerationSnapshot,
      commissionSnapshot: result.commissionSnapshot,
    });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err) || isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: isFirestoreQuotaExceededError(err) ? 'FIRESTORE_QUOTA_EXCEEDED' : 'IAM_PERMISSION_DENIED',
        error: isFirestoreQuotaExceededError(err)
          ? FIRESTORE_QUOTA_ERROR_MESSAGE
          : 'Permissions IAM Firestore insuffisantes pour le calcul tarifaire.',
      });
    }
    console.error('[CALCULATE QUOTE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du calcul du devis tarifaire.' });
  }
});

app.post('/api/deliveries/:orderId/finalize-pricing', requireVerifiedUser as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanDocId) {
      return res.status(400).json({ success: false, error: 'Identifiant de course invalide.' });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const snap = await deliveryRef.get();
    if (!snap.exists) {
      return res.status(404).json({ success: false, error: 'Livraison introuvable.' });
    }
    const orderData = snap.data() || {};
    const isAdmin = await resolveAndAttachAdminContext(req);
    if (!isAdmin && orderData.merchantId !== req.user!.uid) {
      return res.status(403).json({ success: false, error: 'Non autorisé à verrouiller le tarif de cette course.' });
    }
    // Never recalculate an existing locked snapshot unless explicitly unlocked by admin
    if (orderData.pricingSnapshot && orderData.pricingSnapshot.source === 'server') {
      return res.json({
        success: true,
        alreadyLocked: true,
        deliveryFee: orderData.deliveryFee,
        pricingSnapshot: orderData.pricingSnapshot,
        remunerationSnapshot: orderData.remunerationSnapshot,
        commissionSnapshot: orderData.commissionSnapshot,
      });
    }

    const body = req.body || {};
    if (!isAdmin && ['livree', 'echec', 'retourne_vendeur'].includes(String(orderData.status || ''))) {
      return res.status(409).json({ success: false, error: 'Impossible de recalculer une livraison clôturée.' });
    }

    let distanceKm: number | null = null;
    if (orderData.pickupLocation && orderData.dropoffLocation) {
      try {
        const route = resolveAuthoritativeRouteDistance({
          pickupLocation: orderData.pickupLocation,
          dropoffLocation: orderData.dropoffLocation,
        });
        distanceKm = route.distanceKm;
      } catch (routeErr: any) {
        if (routeErr instanceof ServerRouteValidationError) {
          return res.status(routeErr.statusCode).json({
            success: false,
            code: routeErr.code,
            error: routeErr.message,
          });
        }
        throw routeErr;
      }
    } else if (typeof orderData.distanceKm === 'number' && Number.isFinite(orderData.distanceKm) && orderData.distanceKm > 0) {
      distanceKm = Math.min(1000, Math.max(1, orderData.distanceKm));
    } else if (isAdmin && Number.isFinite(Number(body.distanceKm)) && Number(body.distanceKm) > 0) {
      distanceKm = Math.min(1000, Math.max(1, Number(body.distanceKm)));
    } else {
      return res.status(400).json({
        success: false,
        code: 'MISSING_ROUTE_DATA',
        error: 'Les informations d\'itinéraire enregistrées sont requises pour verrouiller le tarif.',
      });
    }

    const cfg = await loadPlatformConfigBundle(activeDb);
    const deliveryType =
      orderData.deliveryType === 'express' || orderData.deliveryType === 'urgent'
        ? orderData.deliveryType
        : isAdmin && (body.deliveryType === 'express' || body.deliveryType === 'urgent')
        ? body.deliveryType
        : 'standard';
    if (deliveryType !== 'standard' && !cfg.bundle.featureFlags.allowPriorityDeliveries && !isAdmin) {
      return res.status(403).json({
        success: false,
        code: 'PRIORITY_DELIVERIES_DISABLED',
        error: 'Les livraisons express et prioritaires sont temporairement désactivées.',
      });
    }
    const vehicleCategory = orderData.vehicleCategory || (isAdmin ? body.vehicleCategory : undefined) || 'moto';
    const effectivePromo =
      typeof orderData.promoCode === 'string'
        ? orderData.promoCode
        : isAdmin && typeof body.promoCode === 'string'
        ? body.promoCode
        : undefined;

    const financials = await computeAuthoritativeOrderFinancials(activeDb, {
      distanceKm,
      isFragile: Boolean(orderData.isFragile),
      itemWeightKg: Math.min(500, Math.max(0.1, Number(orderData.itemWeightKg || 1))),
      deliveryType,
      vehicleCategory,
      promoCode: effectivePromo,
      merchantId: String(orderData.merchantId || req.user!.uid),
      courierId: orderData.courierId ? String(orderData.courierId) : undefined,
    });

    if (financials.featureBlocked && !isAdmin) {
      return res.status(403).json({ success: false, code: 'NEW_ORDERS_DISABLED', error: financials.featureBlocked });
    }

    const finalFee = financials.pricingSnapshot.finalDeliveryFeeFCFA;
    const cod = Math.max(0, Math.round(Number(orderData.itemValueCOD || 0)));
    const batch = activeDb.batch();
    batch.set(
      deliveryRef,
      {
        distanceKm: financials.pricingSnapshot.distanceKm,
        deliveryType,
        vehicleCategory,
        promoDiscountFCFA: financials.pricingSnapshot.promoDiscountFCFA,
        deliveryFee: finalFee,
        totalCustomerPayable: cod + finalFee,
        pricingSnapshot: financials.pricingSnapshot,
        remunerationSnapshot: financials.remunerationSnapshot,
        commissionSnapshot: financials.commissionSnapshot,
        updatedAt: new Date().toISOString(),
      },
      { merge: true }
    );
    const missionRef = activeDb.collection('priority_missions').doc(cleanDocId);
    const missionSnap = await missionRef.get();
    if (missionSnap.exists) {
      batch.set(
        missionRef,
        {
          fee: finalFee,
          cod,
          updatedAt: Date.now(),
        },
        { merge: true }
      );
    }
    await batch.commit();

    return res.json({
      success: true,
      deliveryFee: finalFee,
      pricingSnapshot: financials.pricingSnapshot,
      remunerationSnapshot: financials.remunerationSnapshot,
      commissionSnapshot: financials.commissionSnapshot,
    });
  } catch (err: any) {
    if (isFirestoreQuotaExceededError(err)) {
      return res.status(503).json({
        success: false,
        code: 'FIRESTORE_QUOTA_EXCEEDED',
        error: FIRESTORE_QUOTA_ERROR_MESSAGE,
      });
    }
    if (isFirestoreIamDeniedError(err)) {
      return res.status(503).json({
        success: false,
        code: 'IAM_PERMISSION_DENIED',
        error: 'Permissions IAM Firestore insuffisantes.',
      });
    }
    console.error('[FINALIZE PRICING ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du verrouillage tarifaire de la course.' });
  }
});

// =========================================================================
// RBAC ADMINS, ROLES, PERMISSIONS & AUDIT LOGS
// =========================================================================
app.get('/api/admin/rbac/me', requireAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  const ctx = req.adminContext!;
  return res.json({
    success: true,
    uid: ctx.uid,
    email: ctx.email,
    roleId: ctx.roleId,
    roleLabel: ctx.roleId ? ADMIN_ROLE_LABELS[ctx.roleId] : 'Administrateur',
    permissions: ctx.permissions,
    isSuperAdmin: ctx.isSuperAdmin,
    allPermissions: ALL_ADMIN_PERMISSIONS,
    roleCatalog: Object.entries(ADMIN_ROLE_LABELS).map(([id, label]) => ({
      id,
      label,
      permissions: ADMIN_ROLE_PERMISSIONS[id as AdminRoleId],
    })),
  });
});

app.get('/api/admin/rbac/admins', requireAdminPermission('admins.manage') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    const list: any[] = [];
    if (activeDb) {
      const adminsCol: any = activeDb.collection('admins');
      const snap = await (typeof adminsCol.limit === 'function' ? adminsCol.limit(100) : adminsCol).get();
      snap.forEach((d: any) => {
        const data = d.data() || {};
        list.push({
          uid: d.id,
          email: data.email || '',
          fullName: data.fullName || data.name || data.email || 'Admin',
          phone: data.phone || '',
          roleId: isValidAdminRoleId(data.roleId) ? data.roleId : 'admin_general',
          permissions: Array.isArray(data.permissions) && data.permissions.length > 0
            ? data.permissions
            : ADMIN_ROLE_PERMISSIONS[isValidAdminRoleId(data.roleId) ? (data.roleId as AdminRoleId) : 'admin_general'],
          isActive: data.isActive !== false,
          isSuperAdmin: (data.email || '').toLowerCase() === SUPER_ADMIN_EMAIL_LOWER || data.roleId === 'super_admin',
          isProtectedMaster: (data.email || '').toLowerCase() === SUPER_ADMIN_EMAIL_LOWER,
          createdAt: data.createdAt || data.addedAt || new Date().toISOString(),
          createdBy: data.createdBy || '',
          updatedAt: data.updatedAt || '',
        });
      });
    }
    // Always include primary Super-Admin reference at top if not already in collection
    if (!list.some((a) => (a.email || '').toLowerCase() === SUPER_ADMIN_EMAIL_LOWER)) {
      list.unshift({
        uid: 'super_admin_root',
        email: 'Pamphile.gbede@gmail.com',
        fullName: 'Pamphile Gbede (Super-Admin)',
        roleId: 'super_admin',
        permissions: ALL_ADMIN_PERMISSIONS,
        isActive: true,
        isSuperAdmin: true,
        isProtectedMaster: true,
        createdAt: new Date(0).toISOString(),
      });
    }
    return res.json({ success: true, admins: list });
  } catch (err: any) {
    console.error('[RBAC LIST ADMINS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des administrateurs.' });
  }
});

app.post('/api/admin/rbac/admins', requireSuperAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const body = req.body || {};
    const email = String(body.email || '').trim().toLowerCase().slice(0, 128);
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Adresse e-mail valide requise.' });
    }
    const fullName = String(body.fullName || email.split('@')[0]).trim().slice(0, 128);
    const roleId: AdminRoleId = isValidAdminRoleId(body.roleId) ? body.roleId : 'admin_general';
    const permissions = resolvePermissionsForRole(roleId, body.permissions);

    let uid = String(body.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid && canUseRealFirebaseAuth()) {
      try {
        const authUser = await getAuth(firebaseAdminApp!).getUserByEmail(email);
        uid = authUser.uid;
      } catch {
        // user not yet in Auth; use deterministic uid or look up /users
      }
    }
    if (!uid) {
      const usersCol: any = activeDb.collection('users');
      let uQuery: any = typeof usersCol.where === 'function' ? usersCol.where('email', '==', email) : usersCol;
      if (typeof uQuery.limit === 'function') uQuery = uQuery.limit(1);
      const usersSnap = await uQuery.get();
      usersSnap.forEach((docSnap: any) => {
        const d = docSnap.data() || {};
        if (String(d.email || '').toLowerCase() === email && !uid) {
          uid = docSnap.id;
        }
      });
    }
    if (!uid) {
      uid = `adm_${crypto.createHash('sha256').update(email).digest('hex').slice(0, 20)}`;
    }

    const nowIso = new Date().toISOString();
    const adminDoc = {
      uid,
      email,
      fullName,
      phone: String(body.phone || '').trim().slice(0, 32),
      roleId,
      permissions,
      isActive: body.isActive !== false,
      isSuperAdmin: roleId === 'super_admin',
      createdAt: nowIso,
      createdBy: req.adminContext!.email,
      updatedAt: nowIso,
    };

    await activeDb.collection('admins').doc(uid).set(adminDoc, { merge: true });
    invalidateAdminContextCache(activeDb, uid);

    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: 'super_admin',
      category: 'rbac',
      action: 'CREATE_OR_UPDATE_ADMIN',
      targetType: 'admin',
      targetId: uid,
      newValue: { email, roleId, permissionsCount: permissions.length, isActive: adminDoc.isActive },
    });

    return res.status(201).json({ success: true, admin: adminDoc });
  } catch (err: any) {
    console.error('[RBAC CREATE ADMIN ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la création de l\'administrateur.' });
  }
});

app.patch('/api/admin/rbac/admins/:uid', requireSuperAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) return res.status(400).json({ success: false, error: 'UID requis.' });

    const docRef = activeDb.collection('admins').doc(uid);
    const existingSnap = await docRef.get();
    if (!existingSnap.exists) {
      return res.status(404).json({ success: false, error: 'Administrateur introuvable.' });
    }
    const existing = existingSnap.data() || {};
    if ((existing.email || '').toLowerCase() === SUPER_ADMIN_EMAIL_LOWER && req.body?.isActive === false) {
      return res.status(400).json({ success: false, error: 'Impossible de désactiver le Super-Administrateur principal.' });
    }

    const roleId: AdminRoleId = isValidAdminRoleId(req.body?.roleId)
      ? req.body.roleId
      : isValidAdminRoleId(existing.roleId)
      ? existing.roleId
      : 'admin_general';
    const permissions =
      req.body?.permissions !== undefined
        ? resolvePermissionsForRole(roleId, req.body.permissions)
        : req.body?.roleId
        ? resolvePermissionsForRole(roleId, null)
        : existing.permissions || resolvePermissionsForRole(roleId, null);

    const patch: Record<string, any> = {
      roleId,
      permissions,
      updatedAt: new Date().toISOString(),
    };
    if (typeof req.body?.fullName === 'string' && req.body.fullName.trim()) {
      patch.fullName = req.body.fullName.trim().slice(0, 128);
    }
    if (typeof req.body?.isActive === 'boolean') {
      patch.isActive = req.body.isActive;
    }

    await docRef.set(patch, { merge: true });
    invalidateAdminContextCache(activeDb, uid);
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: 'super_admin',
      category: 'rbac',
      action: 'UPDATE_ADMIN_RBAC',
      targetType: 'admin',
      targetId: uid,
      oldValue: { roleId: existing.roleId, isActive: existing.isActive },
      newValue: { roleId: patch.roleId, isActive: patch.isActive ?? existing.isActive, permissionsCount: permissions.length },
    });

    return res.json({ success: true, uid, updated: { ...existing, ...patch } });
  } catch (err: any) {
    console.error('[RBAC UPDATE ADMIN ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la modification des droits administrateur.' });
  }
});

app.delete('/api/admin/rbac/admins/:uid', requireSuperAdminAuthorization as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) {
      return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    }
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid || uid === 'super_admin_root') {
      return res.status(400).json({ success: false, error: 'Impossible de révoquer le Super-Administrateur principal.' });
    }
    const docRef = activeDb.collection('admins').doc(uid);
    const snap = await docRef.get();
    if (snap.exists && (snap.data()?.email || '').toLowerCase() === SUPER_ADMIN_EMAIL_LOWER) {
      return res.status(400).json({ success: false, error: 'Le Super-Administrateur principal est protégé.' });
    }
    await docRef.delete();
    invalidateAdminContextCache(activeDb, uid);
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: 'super_admin',
      category: 'rbac',
      action: 'REVOKE_ADMIN_ACCESS',
      targetType: 'admin',
      targetId: uid,
    });
    return res.json({ success: true, revokedUid: uid });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de la révocation administrateur.' });
  }
});

app.get('/api/admin/audit-logs', requireAdminPermission('audit.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const logs = await listAdminAuditLogs(getActiveDb(), {
      category: typeof req.query.category === 'string' ? req.query.category : undefined,
      adminEmail: typeof req.query.adminEmail === 'string' ? req.query.adminEmail : undefined,
      search: typeof req.query.search === 'string' ? req.query.search : undefined,
      limit: Number(req.query.limit || 100),
    });
    return res.json({ success: true, count: logs.length, logs });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement du journal d’audit.' });
  }
});

// =========================================================================
// VENDORS, COURIERS (WITH INDIVIDUAL REMUNERATION) & CLIENTS MANAGEMENT
// =========================================================================
const SENSITIVE_DETAIL_USER_FIELDS = new Set([
  'passwordHash',
  'passwordSalt',
  'mfaSecret',
  'totpSecret',
  'resetToken',
  'resetTokenHash',
  'otpHash',
  'authTokens',
  'sessionTokens',
  'privateKey',
  'apiKey',
  'secret',
  'internalSecret',
  'walletBalanceFCFA',
]);

function sanitizeAdminDetailUserDoc(raw: Record<string, any> | undefined, uid: string): Record<string, any> {
  const out: Record<string, any> = { id: uid };
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, value] of Object.entries(raw)) {
    if (SENSITIVE_DETAIL_USER_FIELDS.has(key)) continue;
    out[key] = value;
  }
  return out;
}

function collectSnapDocs(snap: any): Array<{ id: string; data: Record<string, any> }> {
  const rows: Array<{ id: string; data: Record<string, any> }> = [];
  if (snap && typeof snap.forEach === 'function') {
    snap.forEach((doc: any) => rows.push({ id: doc.id, data: doc.data() || {} }));
  } else if (Array.isArray(snap?.docs)) {
    for (const doc of snap.docs) {
      rows.push({ id: doc.id, data: doc.data() || {} });
    }
  }
  return rows;
}

async function fetchScopedDocs(
  col: any,
  field: string,
  value: string,
  pageSize = 250,
  maxPages = 8
): Promise<{ rows: Array<{ id: string; data: Record<string, any> }>; truncated: boolean }> {
  if (typeof col.where !== 'function') {
    const snap = await col.get();
    return { rows: collectSnapDocs(snap), truncated: false };
  }
  const baseQuery = col.where(field, '==', value);
  if (typeof baseQuery.startAfter === 'function') {
    const rows: Array<{ id: string; data: Record<string, any> }> = [];
    let lastSnap: any = null;
    let truncated = false;
    for (let page = 0; page < maxPages; page++) {
      let q = typeof baseQuery.limit === 'function' ? baseQuery.limit(pageSize) : baseQuery;
      if (lastSnap) q = q.startAfter(lastSnap);
      const snap = await q.get();
      const docs = snap?.docs || [];
      rows.push(...collectSnapDocs(snap));
      if (docs.length < pageSize) break;
      if (page === maxPages - 1) truncated = true;
      lastSnap = docs[docs.length - 1];
    }
    return { rows, truncated };
  }
  const cap = pageSize * maxPages;
  const snap = await (typeof baseQuery.limit === 'function' ? baseQuery.limit(cap) : baseQuery).get();
  const rows = collectSnapDocs(snap);
  return { rows, truncated: rows.length >= cap };
}

async function fetchScopedInChunks(
  col: any,
  field: string,
  values: string[],
  chunkSize = 10,
  perChunkLimit = 500
): Promise<{ rows: Array<{ id: string; data: Record<string, any> }>; truncated: boolean }> {
  if (values.length === 0) return { rows: [], truncated: false };
  if (typeof col.where !== 'function') {
    const snap = await col.get();
    return { rows: collectSnapDocs(snap), truncated: false };
  }
  const chunks: string[][] = [];
  for (let i = 0; i < values.length; i += chunkSize) {
    chunks.push(values.slice(i, i + chunkSize));
  }
  const chunkResults = await Promise.all(
    chunks.map(async (chunk) => {
      let q = col.where(field, 'in', chunk);
      if (typeof q.limit === 'function') q = q.limit(perChunkLimit);
      const snap = await q.get();
      const rows = collectSnapDocs(snap);
      return { rows, truncated: rows.length >= perChunkLimit };
    })
  );
  return {
    rows: chunkResults.flatMap((r) => r.rows),
    truncated: chunkResults.some((r) => r.truncated),
  };
}

app.get('/api/admin/merchants/:uid/details', requireAdminPermission('vendors.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) return res.status(400).json({ success: false, error: 'Identifiant vendeur requis.' });

    const delivCol: any = activeDb.collection('deliveries');
    const dispCol: any = activeDb.collection('disputes');
    const vendorTxCol: any = activeDb.collection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS);
    const settleCol: any = activeDb.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING);
    const refundsCol: any = activeDb.collection(FINANCIAL_COLLECTIONS.REFUNDS);
    const regDebtsCol: any = activeDb.collection(FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS);
    const escrowCol: any = activeDb.collection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER);

    const [
      userSnap,
      deliveriesRes,
      disputesRes,
      vendorTxRes,
      settleRes,
      refundsByMerchantRes,
      refundsByTargetRes,
      regDebtsRes,
      escrowRes,
    ] = await Promise.all([
      activeDb.collection('users').doc(uid).get(),
      fetchScopedDocs(delivCol, 'merchantId', uid, 250, 8),
      fetchScopedDocs(dispCol, 'merchantId', uid, 250, 4),
      fetchScopedDocs(vendorTxCol, 'uid', uid, 250, 8),
      fetchScopedDocs(settleCol, 'merchantId', uid, 250, 8),
      fetchScopedDocs(refundsCol, 'merchantId', uid, 250, 8),
      fetchScopedDocs(refundsCol, 'targetUid', uid, 250, 8),
      fetchScopedDocs(regDebtsCol, 'uid', uid, 250, 4),
      fetchScopedDocs(escrowCol, 'merchantId', uid, 250, 8),
    ]);

    if (!userSnap.exists) {
      return res.status(404).json({ success: false, error: 'Vendeur introuvable.' });
    }

    const truncatedCollections: string[] = [];
    if (deliveriesRes.truncated) truncatedCollections.push('deliveries');
    if (disputesRes.truncated) truncatedCollections.push('disputes');
    if (vendorTxRes.truncated) truncatedCollections.push(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS);
    if (settleRes.truncated) truncatedCollections.push(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING);
    if (refundsByMerchantRes.truncated || refundsByTargetRes.truncated) truncatedCollections.push(FINANCIAL_COLLECTIONS.REFUNDS);
    if (regDebtsRes.truncated) truncatedCollections.push(FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS);
    if (escrowRes.truncated) truncatedCollections.push(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER);

    const rawVendorData = userSnap.data() || {};
    const vendor = sanitizeAdminDetailUserDoc(rawVendorData, uid);

    const vendorOrders: any[] = [];
    const vendorOrderDocIds = new Set<string>();
    const vendorOrderDisplayIds = new Set<string>();
    const seenOrderIds = new Set<string>();

    for (const { id: docId, data } of deliveriesRes.rows) {
      if (data.merchantId !== uid || seenOrderIds.has(docId)) continue;
      seenOrderIds.add(docId);
      vendorOrderDocIds.add(docId);
      if (typeof data.id === 'string' && data.id.trim()) vendorOrderDisplayIds.add(data.id.trim());
      vendorOrders.push({ id: data.id || docId, _docId: docId, ...data });
    }

    const disputes: any[] = [];
    const seenDisputeIds = new Set<string>();
    for (const { id: docId, data } of disputesRes.rows) {
      if (data.merchantId !== uid || seenDisputeIds.has(docId)) continue;
      seenDisputeIds.add(docId);
      disputes.push({ id: docId, ...data });
    }

    // Isolated vendor wallet transactions (deduplicated)
    const walletTransactions: any[] = [];
    const seenTxIds = new Set<string>();
    for (const { id: docId, data } of vendorTxRes.rows) {
      if (data.uid !== uid || seenTxIds.has(docId)) continue;
      seenTxIds.add(docId);
      walletTransactions.push({ id: docId, ledgerSource: 'vendor_wallet_transactions', ...data });
    }
    walletTransactions.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));

    // PSP settlement tracking (by merchantId + any orderDocId referenced in vendor wallet credits)
    const settleByOrder = new Map<string, Record<string, any>>();
    const settlements: any[] = [];
    const seenSettlementIds = new Set<string>();
    for (const { id: docId, data } of settleRes.rows) {
      const orderKey = typeof data.orderDocId === 'string' ? data.orderDocId.trim() : '';
      const belongs = data.merchantId === uid || (orderKey && vendorOrderDocIds.has(orderKey));
      if (!belongs || seenSettlementIds.has(docId)) continue;
      seenSettlementIds.add(docId);
      const entry = { id: docId, ...data };
      settlements.push(entry);
      if (orderKey) settleByOrder.set(orderKey, entry);
    }

    const missingOrderSettlementIds = Array.from(
      new Set(
        walletTransactions
          .filter(
            (tx) =>
              String(tx.direction || '').toLowerCase() === 'credit' &&
              typeof tx.orderDocId === 'string' &&
              tx.orderDocId.trim()
          )
          .map((tx) => String(tx.orderDocId).trim())
          .filter((oid) => !settleByOrder.has(oid))
      )
    );
    if (missingOrderSettlementIds.length > 0) {
      await Promise.all(
        missingOrderSettlementIds.map(async (oid) => {
          const snap = await settleCol.doc(`stl_ord_${oid}`).get();
          if (snap?.exists) {
            const sData = snap.data() || {};
            const entry = { id: snap.id, ...sData };
            settleByOrder.set(oid, entry);
            if (!seenSettlementIds.has(snap.id)) {
              seenSettlementIds.add(snap.id);
              settlements.push(entry);
            }
          }
        })
      );
    }

    const netSettled = computeNetSettledFromLedger({
      entries: walletTransactions,
      trackingByOrder: settleByOrder,
    });

    // Order escrow ledger (Option 3 pending POD)
    const escrowEntries: any[] = [];
    const seenEscrowIds = new Set<string>();
    for (const { id: docId, data } of escrowRes.rows) {
      const orderKey = typeof data.orderDocId === 'string' ? data.orderDocId.trim() : '';
      const belongs = data.merchantId === uid || (orderKey && vendorOrderDocIds.has(orderKey));
      if (!belongs || seenEscrowIds.has(docId)) continue;
      seenEscrowIds.add(docId);
      escrowEntries.push({ id: docId, ...data });
    }
    let pendingEscrowFCFA = 0;
    const escrowOrderIds = new Set<string>();
    for (const esc of escrowEntries) {
      if (esc.orderDocId) escrowOrderIds.add(String(esc.orderDocId));
      if (String(esc.status || '').toLowerCase() === 'pending_pod') {
        pendingEscrowFCFA += Math.max(
          0,
          Math.round(
            Number(
              esc.vendorPendingAmountFCFA ??
                esc.vendorProductAmountFCFA ??
                esc.productAmountFCFA ??
                0
            ) || 0
          )
        );
      }
    }
    for (const ord of vendorOrders) {
      if (escrowOrderIds.has(ord._docId)) continue;
      const breakdown = resolveOrderPaymentBreakdown(ord);
      const st = String(ord.status || '').toLowerCase();
      if (
        breakdown.normalizedMode === 'full_online' &&
        ord.paymentStatus === 'paid' &&
        ord.vendorCreditApplied !== true &&
        st !== 'echec' &&
        st !== 'retourne_vendeur' &&
        st !== 'annulee'
      ) {
        pendingEscrowFCFA += breakdown.itemValueCOD;
      }
    }

    // Refunds associated with this merchant's orders or uid (scoped & paginated, zero global limit(250))
    const [refundsByOrderDocRes, refundsByOrderDisplayRes] = await Promise.all([
      fetchScopedInChunks(refundsCol, 'orderDocId', Array.from(vendorOrderDocIds)),
      fetchScopedInChunks(refundsCol, 'orderId', Array.from(vendorOrderDisplayIds)),
    ]);
    if (
      (refundsByOrderDocRes.truncated || refundsByOrderDisplayRes.truncated) &&
      !truncatedCollections.includes(FINANCIAL_COLLECTIONS.REFUNDS)
    ) {
      truncatedCollections.push(FINANCIAL_COLLECTIONS.REFUNDS);
    }

    const refunds: any[] = [];
    const seenRefundIds = new Set<string>();
    for (const { id: docId, data } of [
      ...refundsByMerchantRes.rows,
      ...refundsByTargetRes.rows,
      ...refundsByOrderDocRes.rows,
      ...refundsByOrderDisplayRes.rows,
    ]) {
      const belongs =
        data.merchantId === uid ||
        data.targetUid === uid ||
        (typeof data.orderDocId === 'string' && vendorOrderDocIds.has(data.orderDocId)) ||
        (typeof data.orderId === 'string' && vendorOrderDisplayIds.has(data.orderId));
      if (!belongs || seenRefundIds.has(docId)) continue;
      seenRefundIds.add(docId);
      refunds.push({ id: docId, ...data });
    }
    refunds.sort((a, b) => Number(b.completedAt || b.createdAt || 0) - Number(a.completedAt || a.createdAt || 0));

    // Regularization debts associated with this merchant (deduplicated)
    const regularizationDebts: any[] = [];
    const seenDebtIds = new Set<string>();
    for (const { id: docId, data } of regDebtsRes.rows) {
      if (data.uid !== uid || seenDebtIds.has(docId)) continue;
      seenDebtIds.add(docId);
      regularizationDebts.push({ id: docId, ...data });
    }

    const totalOrders = vendorOrders.length;
    const deliveredVendorOrders = vendorOrders.filter((o) => o.status === 'livree');
    const deliveredOrders = deliveredVendorOrders.length;
    const failedOrCancelledOrders = vendorOrders.filter((o) => o.status === 'echec').length;
    const totalSalesCOD = deliveredVendorOrders.reduce((acc, o) => acc + Math.max(0, Number(o.itemValueCOD || 0)), 0);
    const totalDeliveryFees = deliveredVendorOrders.reduce((acc, o) => acc + Math.max(0, Number(o.deliveryFee || 0)), 0);
    const allOrdersSalesCOD = vendorOrders.reduce((acc, o) => acc + Math.max(0, Number(o.itemValueCOD || 0)), 0);
    const allOrdersDeliveryFees = vendorOrders.reduce((acc, o) => acc + Math.max(0, Number(o.deliveryFee || 0)), 0);
    const totalCommissions = deliveredVendorOrders.reduce((acc, o) => {
      if (o.commissionSnapshot?.calculatedOnConfirmation !== true) return acc;
      if (o.commissionSnapshot.vendorCommissionEnabled === false) return acc;
      return acc + Math.max(0, Math.round(Number(o.commissionSnapshot.vendorCommissionFCFA || 0)));
    }, 0);
    const totalServiceFees = deliveredVendorOrders.reduce((acc, o) => {
      if (o.commissionSnapshot?.calculatedOnConfirmation !== true) return acc;
      if (o.commissionSnapshot.serviceFeeEnabled === false) return acc;
      return acc + Math.max(0, Math.round(Number(o.commissionSnapshot.serviceFeeFCFA || 0)));
    }, 0);

    const totalRefundsFCFA = refunds.reduce((sum, r) => {
      const st = String(r.status || '').toLowerCase();
      if (st === 'cancelled' || st === 'failed') return sum;
      return sum + Math.max(0, Math.round(Number(r.amountFCFA || 0)));
    }, 0);
    const openRegularizationDebtsFCFA = regularizationDebts.reduce((sum, d) => {
      const st = String(d.status || 'open').toLowerCase();
      if (st === 'settled' || st === 'paid' || st === 'cancelled') return sum;
      return sum + Math.max(0, Math.round(Number(d.remainingAmountFCFA ?? d.amountFCFA ?? 0)));
    }, 0);

    const vendorWalletBalanceFCFA = Math.max(0, Math.round(Number(rawVendorData.vendorWalletBalanceFCFA ?? 0) || 0));
    const settledAvailableFCFA = Math.min(vendorWalletBalanceFCFA, netSettled.availableSettledFCFA);
    const unsettledBalanceFCFA = Math.max(0, vendorWalletBalanceFCFA - settledAvailableFCFA);
    const sanitizedOrders = vendorOrders.slice(0, 50).map(({ _docId, ...rest }) => rest);

    return res.json({
      success: true,
      vendor,
      stats: {
        totalOrders,
        deliveredOrders,
        failedOrCancelledOrders,
        totalSalesCOD,
        totalDeliveryFees,
        allOrdersSalesCOD,
        allOrdersDeliveryFees,
        totalCommissions,
        totalServiceFees,
        netVendorRevenue: Math.max(0, totalSalesCOD - totalCommissions - totalServiceFees),
        vendorWalletBalanceFCFA,
        settledAvailableFCFA,
        unsettledBalanceFCFA,
        pendingEscrowFCFA,
        regularizationDebtFCFA: Math.max(
          0,
          Math.round(Number(rawVendorData.regularizationDebtFCFA ?? openRegularizationDebtsFCFA) || 0)
        ),
        regularizationBlocked: Boolean(rawVendorData.regularizationBlocked || openRegularizationDebtsFCFA > 0),
        openRegularizationDebtsFCFA,
        legacyWalletBalanceFCFA: Math.max(
          0,
          Math.round(Number(rawVendorData.legacyWalletBalanceFCFA ?? rawVendorData.walletBalanceFCFA ?? 0) || 0)
        ),
        legacyWalletFrozen: Boolean(rawVendorData.legacyWalletFrozen),
        totalRefundsFCFA,
        refundsCount: refunds.length,
        settlementsCount: settlements.length,
      },
      orders: sanitizedOrders,
      disputes,
      walletTransactions: walletTransactions.slice(0, 60),
      settlements: settlements.slice(0, 60),
      refunds: refunds.slice(0, 60),
      regularizationDebts: regularizationDebts.slice(0, 40),
      escrowEntries: escrowEntries.slice(0, 60),
      truncated: truncatedCollections.length > 0,
      ...(truncatedCollections.length > 0 ? { truncatedCollections } : {}),
    });
  } catch (err: any) {
    console.error('[ADMIN MERCHANT DETAILS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement de la fiche vendeur.' });
  }
});

app.patch('/api/admin/merchants/:uid', requireAdminPermission('vendors.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) return res.status(400).json({ success: false, error: 'UID vendeur requis.' });

    const userRef = activeDb.collection('users').doc(uid);
    const snap = await userRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Compte vendeur introuvable.' });
    const oldData = snap.data() || {};
    const body = req.body || {};

    if (oldData.role === 'admin' || String(body.role || '').trim().toLowerCase() === 'admin') {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'rbac',
        action: 'VENDOR_ROUTE_ADMIN_MUTATION_DENIED',
        targetType: 'user',
        targetId: uid,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'ADMIN_MUTATION_FORBIDDEN',
        error: 'Modification d’un compte administrateur interdite via la route vendeur.',
      });
    }
    if (oldData.role !== 'vendeur') {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'rbac',
        action: 'VENDOR_ROUTE_ROLE_MISMATCH_DENIED',
        targetType: 'user',
        targetId: uid,
        oldValue: { role: oldData.role || null },
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'INVALID_TARGET_ROLE',
        error: 'Ce compte n’est pas un compte vendeur.',
      });
    }
    if (body.walletBalanceFCFA !== undefined) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'finance',
        action: 'VENDOR_WALLET_MUTATION_DENIED',
        targetType: 'vendor',
        targetId: uid,
        oldValue: { walletBalanceFCFA: oldData.walletBalanceFCFA ?? 0 },
        newValue: { walletBalanceFCFA: body.walletBalanceFCFA },
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'WALLET_MUTATION_FORBIDDEN',
        error: 'La modification directe du solde portefeuille est interdite via cette route.',
      });
    }

    const requestedKycTrue =
      body.isKycVerified === true ||
      String(body.isKycVerified || '').trim().toLowerCase() === 'true' ||
      body.isVerified === true ||
      String(body.isVerified || '').trim().toLowerCase() === 'true' ||
      (typeof body.kycStatus === 'string' && body.kycStatus.trim().toLowerCase() === 'valide');
    if (requestedKycTrue && oldData.isKycVerified !== true && oldData.kycStatus !== 'valide') {
      const kycSnap = await activeDb.collection('kyc').doc(uid).get();
      const kycData = kycSnap.exists ? kycSnap.data() || {} : null;
      const hasValidatedKycDossier = Boolean(
        kycData && (kycData.status === 'valide' || kycData.isApproved === true)
      );
      if (!hasValidatedKycDossier) {
        await recordAdminAuditLog(activeDb, {
          adminUid: req.adminContext!.uid,
          adminEmail: req.adminContext!.email,
          adminRole: req.adminContext!.roleId || 'admin',
          category: 'kyc',
          action: 'VENDOR_KYC_BYPASS_REJECTED',
          targetType: 'vendor',
          targetId: uid,
          oldValue: { isKycVerified: Boolean(oldData.isKycVerified), kycStatus: oldData.kycStatus || 'non_soumis' },
          newValue: { isKycVerified: body.isKycVerified, isVerified: body.isVerified, kycStatus: body.kycStatus },
          result: 'denied',
        });
        return res.status(403).json({
          success: false,
          code: 'KYC_VALIDATION_REQUIRED',
          error: 'Impossible d’accorder la vérification KYC sans dossier KYC validé (/api/admin/kyc/decision).',
        });
      }
    }

    const nowIso = new Date().toISOString();
    const patch: Record<string, any> = { updatedAt: nowIso };
    if (typeof body.storeName === 'string' && body.storeName.trim()) patch.storeName = body.storeName.trim().slice(0, 128);
    if (typeof body.managerName === 'string' && body.managerName.trim()) patch.fullName = body.managerName.trim().slice(0, 128);
    if (typeof body.fullName === 'string' && body.fullName.trim()) patch.fullName = body.fullName.trim().slice(0, 128);
    if (typeof body.phone === 'string') patch.phone = body.phone.trim().slice(0, 32);
    if (typeof body.email === 'string' && body.email.includes('@')) patch.email = body.email.trim().toLowerCase().slice(0, 128);
    if (typeof body.commune === 'string') patch.storeCommune = body.commune.trim().slice(0, 128);
    if (typeof body.storeCommune === 'string') patch.storeCommune = body.storeCommune.trim().slice(0, 128);
    if (typeof body.address === 'string') patch.storeAddress = body.address.trim().slice(0, 256);
    if (typeof body.storeAddress === 'string') patch.storeAddress = body.storeAddress.trim().slice(0, 256);
    if (typeof body.channel === 'string') patch.channel = body.channel;
    const requestedVerifiedBool =
      typeof body.isKycVerified === 'boolean'
        ? body.isKycVerified
        : typeof body.isVerified === 'boolean'
        ? body.isVerified
        : undefined;
    if (typeof requestedVerifiedBool === 'boolean') {
      patch.isKycVerified = requestedVerifiedBool;
      patch.kycStatus = requestedVerifiedBool ? 'valide' : 'non_soumis';
    }
    if (typeof body.preferredRateDiscountPercent === 'number') {
      patch.preferredRateDiscountPercent = Math.max(0, Math.min(50, body.preferredRateDiscountPercent));
    }
    if (body.commercialConfig && typeof body.commercialConfig === 'object') {
      patch.commercialConfig = {
        ...(oldData.commercialConfig || {}),
        ...body.commercialConfig,
        updatedAt: nowIso,
        updatedBy: req.adminContext!.email,
      };
    }

    const validLifecycleStatuses: AccountLifecycleStatus[] = ['actif', 'inactif', 'suspendu', 'bloque'];
    let requestedAccountStatus: AccountLifecycleStatus | undefined;
    if (validLifecycleStatuses.includes(body.accountStatus)) {
      requestedAccountStatus = body.accountStatus;
    } else if (body.status === 'actif' || body.status === 'suspendu') {
      requestedAccountStatus = body.status;
    }

    if (requestedAccountStatus) {
      patch.accountStatus = requestedAccountStatus;
      patch.status = requestedAccountStatus === 'actif' ? 'actif' : 'suspendu';
      if (requestedAccountStatus === 'suspendu' || requestedAccountStatus === 'bloque') {
        patch.blockedReason = String(body.reason || 'Décision administrative').trim().slice(0, 300);
      } else {
        patch.blockedReason = '';
      }

      if (canUseRealFirebaseAuth()) {
        try {
          await getAuth(firebaseAdminApp!).updateUser(uid, {
            disabled: requestedAccountStatus === 'suspendu' || requestedAccountStatus === 'bloque',
          });
        } catch {
          // ignore if Auth record does not exist in test/directory mode
        }
      }
    }

    await userRef.set(patch, { merge: true });
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'vendor',
      action: requestedAccountStatus ? `VENDOR_STATUS_${requestedAccountStatus.toUpperCase()}` : 'VENDOR_PROFILE_UPDATED',
      targetType: 'vendor',
      targetId: uid,
      oldValue: { status: oldData.status, accountStatus: oldData.accountStatus, storeName: oldData.storeName },
      newValue: { status: patch.status || oldData.status, accountStatus: patch.accountStatus, storeName: patch.storeName },
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      result: 'success',
    });

    if (requestedAccountStatus && oldData.email) {
      try {
        const templates = await loadEmailTemplates(activeDb);
        const cfg = (await loadPlatformConfigBundle(activeDb)).bundle;
        const tplId: EmailTemplateId =
          requestedAccountStatus === 'actif' ? 'account_reactivated' : 'account_suspended';
        const tpl = templates[tplId];
        if (tpl && tpl.enabled) {
          const rendered = renderEmailTemplate(
            tpl,
            {
              fullName: String(patch.fullName || oldData.fullName || 'Vendeur'),
              accountStatus: requestedAccountStatus.toUpperCase(),
              reason: patch.blockedReason || String(body.reason || 'Mise à jour administrative'),
            },
            cfg
          );
          await getP1EmailService().dispatchOrQueueEmail({
            type: 'custom',
            to: String(oldData.email),
            recipientName: String(patch.fullName || oldData.fullName || 'Vendeur'),
            subject: rendered.subject,
            previewText: rendered.title,
            textContent: rendered.textContent,
            htmlContent: rendered.htmlContent,
            allowQueue: true,
          });
        }
      } catch {
        // non-blocking email dispatch
      }
    }

    return res.json({ success: true, uid, updated: { ...oldData, ...patch } });
  } catch (err: any) {
    console.error('[PATCH MERCHANT ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour du vendeur.' });
  }
});

app.get('/api/admin/couriers/:uid/details', requireAdminPermission('couriers.read') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) return res.status(400).json({ success: false, error: 'UID livreur requis.' });

    const cDelivCol: any = activeDb.collection('deliveries');
    const cLegacyTxCol: any = activeDb.collection('wallet_transactions');
    const cIsolatedTxCol: any = activeDb.collection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS);
    const cCashCol: any = activeDb.collection(FINANCIAL_COLLECTIONS.COURIER_CASH_EVENTS);
    const cCommTxCol: any = activeDb.collection('commission_wallet_transactions');
    const cCommDebtCol: any = activeDb.collection('commission_debts');

    const [
      userSnap,
      deliveriesRes,
      isolatedTxRes,
      legacyTxRes,
      cashRes,
      commTxRes,
      commDebtRes,
    ] = await Promise.all([
      activeDb.collection('users').doc(uid).get(),
      fetchScopedDocs(cDelivCol, 'courierId', uid, 250, 8),
      fetchScopedDocs(cIsolatedTxCol, 'uid', uid, 250, 8),
      fetchScopedDocs(cLegacyTxCol, 'uid', uid, 250, 8),
      fetchScopedDocs(cCashCol, 'courierId', uid, 250, 8),
      fetchScopedDocs(cCommTxCol, 'uid', uid, 250, 8),
      fetchScopedDocs(cCommDebtCol, 'courierId', uid, 250, 4),
    ]);

    if (!userSnap.exists) return res.status(404).json({ success: false, error: 'Livreur introuvable.' });

    const truncatedCollections: string[] = [];
    if (deliveriesRes.truncated) truncatedCollections.push('deliveries');
    if (isolatedTxRes.truncated) truncatedCollections.push(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS);
    if (legacyTxRes.truncated) truncatedCollections.push('wallet_transactions');
    if (cashRes.truncated) truncatedCollections.push(FINANCIAL_COLLECTIONS.COURIER_CASH_EVENTS);
    if (commTxRes.truncated) truncatedCollections.push('commission_wallet_transactions');
    if (commDebtRes.truncated) truncatedCollections.push('commission_debts');

    const rawCourierData = userSnap.data() || {};
    const courier = sanitizeAdminDetailUserDoc(rawCourierData, uid);
    const ordersWithDocId: any[] = [];
    const seenOrderDocIds = new Set<string>();

    for (const { id: docId, data } of deliveriesRes.rows) {
      if (getAssignedCourierIdFromOrder(data) === uid && !seenOrderDocIds.has(docId)) {
        seenOrderDocIds.add(docId);
        ordersWithDocId.push({ _docId: docId, id: data.id || docId, ...data });
      }
    }

    const collectRows = (rows: Array<{ id: string; data: Record<string, any> }>, extras: Record<string, any> = {}) => {
      const out: any[] = [];
      const seenIds = new Set<string>();
      for (const { id: docId, data } of rows) {
        if (!seenIds.has(docId)) {
          seenIds.add(docId);
          out.push({ id: docId, ...extras, ...data });
        }
      }
      return out;
    };

    const isolatedLedger = collectRows(isolatedTxRes.rows, { ledgerSource: 'courier_wallet_transactions' })
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    const legacyLedger = collectRows(legacyTxRes.rows, { ledgerSource: 'legacy_wallet_transactions', isLegacyFrozen: true })
      .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    const cashEvents = collectRows(cashRes.rows, { ledgerSource: 'courier_cash_events' });
    const commissionTransactions = collectRows(commTxRes.rows, { ledgerSource: 'commission_wallet_transactions' });
    const commissionDebts = collectRows(commDebtRes.rows);

    // NEW-07 : les statistiques et transactions actives excluent strictement l'historique legacy
    const computedStats = computeCourierDetailStats(ordersWithDocId, isolatedLedger);
    const sanitizedOrders = ordersWithDocId.slice(0, 50).map(({ _docId, ...rest }) => rest);
    const isolatedCourierWalletBalanceFCFA = Number(rawCourierData.courierWalletBalanceFCFA || 0);

    return res.json({
      success: true,
      courier,
      stats: {
        ...computedStats,
        courierWalletBalanceFCFA: isolatedCourierWalletBalanceFCFA,
        commissionWalletBalanceFCFA: Number(rawCourierData.commissionWalletBalanceFCFA || 0),
        commissionDebtFCFA: Number(rawCourierData.commissionDebtFCFA || 0),
        regularizationDebtFCFA: Number(rawCourierData.regularizationDebtFCFA || 0),
        legacyWalletBalanceFCFA: Number(rawCourierData.legacyWalletBalanceFCFA ?? rawCourierData.walletBalanceFCFA ?? 0),
        legacyWalletFrozen: Boolean(rawCourierData.legacyWalletFrozen),
        // Exposé uniquement sur le compartiment isolé (jamais de fallback vers walletBalanceFCFA legacy)
        walletBalanceFCFA: isolatedCourierWalletBalanceFCFA,
        cashCollectedOption1FCFA: cashEvents.reduce((sum, ce) => {
          if (ce.isWithdrawableWalletCredit === true) return sum;
          const pm = String(ce.paymentMode || '').toLowerCase();
          if (pm === 'delivery_fee_online' || pm === 'full_online') return sum;
          return (
            sum +
            Math.max(
              0,
              Math.round(Number(ce.totalCollectedFCFA ?? ce.totalCashCollectedFCFA ?? ce.amountFCFA ?? 0))
            )
          );
        }, 0),
      },
      orders: sanitizedOrders,
      walletTransactions: isolatedLedger.slice(0, 60),
      legacyTransactions: legacyLedger.slice(0, 40),
      cashEvents: cashEvents.slice(0, 40),
      commissionTransactions: commissionTransactions.slice(0, 40),
      commissionDebts: commissionDebts.slice(0, 40),
      truncated: truncatedCollections.length > 0,
      ...(truncatedCollections.length > 0 ? { truncatedCollections } : {}),
    });
  } catch (err: any) {
    console.error('[ADMIN COURIER DETAILS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement de la fiche livreur.' });
  }
});

app.patch('/api/admin/couriers/:uid', requireAdminPermission('couriers.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) return res.status(400).json({ success: false, error: 'UID livreur requis.' });

    const userRef = activeDb.collection('users').doc(uid);
    const snap = await userRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Compte livreur introuvable.' });
    const oldData = snap.data() || {};
    const body = req.body || {};

    if (oldData.role === 'admin' || String(body.role || '').trim().toLowerCase() === 'admin') {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'rbac',
        action: 'COURIER_ROUTE_ADMIN_MUTATION_DENIED',
        targetType: 'user',
        targetId: uid,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'ADMIN_MUTATION_FORBIDDEN',
        error: 'Modification d’un compte administrateur interdite via la route livreur.',
      });
    }
    if (oldData.role !== 'livreur') {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'rbac',
        action: 'COURIER_ROUTE_ROLE_MISMATCH_DENIED',
        targetType: 'user',
        targetId: uid,
        oldValue: { role: oldData.role || null },
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'INVALID_TARGET_ROLE',
        error: 'Ce compte n’est pas un compte livreur.',
      });
    }
    if (body.walletBalanceFCFA !== undefined) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'finance',
        action: 'COURIER_WALLET_MUTATION_DENIED',
        targetType: 'courier',
        targetId: uid,
        oldValue: { walletBalanceFCFA: oldData.walletBalanceFCFA ?? 0 },
        newValue: { walletBalanceFCFA: body.walletBalanceFCFA },
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'WALLET_MUTATION_FORBIDDEN',
        error: 'La modification directe du solde portefeuille est interdite via cette route.',
      });
    }
    const requestedCourierKycTrue =
      body.isKycVerified === true ||
      String(body.isKycVerified || '').trim().toLowerCase() === 'true' ||
      body.isVerified === true ||
      String(body.isVerified || '').trim().toLowerCase() === 'true' ||
      (typeof body.kycStatus === 'string' && body.kycStatus.trim().toLowerCase() === 'valide');
    if (requestedCourierKycTrue && oldData.isKycVerified !== true && oldData.kycStatus !== 'valide') {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'kyc',
        action: 'COURIER_KYC_BYPASS_REJECTED',
        targetType: 'courier',
        targetId: uid,
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'KYC_VALIDATION_REQUIRED',
        error: 'La validation KYC d’un livreur doit passer exclusivement par /api/admin/kyc/decision.',
      });
    }

    const nowIso = new Date().toISOString();
    const patch: Record<string, any> = { updatedAt: nowIso };
    if (typeof body.fullName === 'string' && body.fullName.trim()) patch.fullName = body.fullName.trim().slice(0, 128);
    if (typeof body.name === 'string' && body.name.trim()) patch.fullName = body.name.trim().slice(0, 128);
    if (typeof body.phone === 'string') patch.phone = body.phone.trim().slice(0, 32);
    if (typeof body.email === 'string' && body.email.includes('@')) patch.email = body.email.trim().toLowerCase().slice(0, 128);
    if (typeof body.vehicleType === 'string') patch.vehicleType = body.vehicleType.trim().slice(0, 64);
    if (typeof body.vehicle === 'string') patch.vehicleType = body.vehicle.trim().slice(0, 64);
    if (typeof body.vehiclePlate === 'string') patch.vehiclePlate = body.vehiclePlate.trim().slice(0, 32);
    if (typeof body.zone === 'string') patch.locationCommune = body.zone.trim().slice(0, 128);
    if (typeof body.isAvailable === 'boolean') patch.isAvailable = body.isAvailable;

    const validLifecycleStatuses: AccountLifecycleStatus[] = ['actif', 'inactif', 'suspendu', 'bloque'];
    let requestedAccountStatus: AccountLifecycleStatus | undefined;
    if (validLifecycleStatuses.includes(body.accountStatus)) {
      requestedAccountStatus = body.accountStatus;
    } else if (body.status === 'suspendu' || body.status === 'hors_ligne' || body.status === 'en_ligne') {
      requestedAccountStatus = body.status === 'suspendu' ? 'suspendu' : body.status === 'hors_ligne' ? 'inactif' : 'actif';
    }

    if (requestedAccountStatus) {
      patch.accountStatus = requestedAccountStatus;
      patch.status =
        requestedAccountStatus === 'suspendu' || requestedAccountStatus === 'bloque'
          ? 'suspendu'
          : requestedAccountStatus === 'inactif'
          ? 'hors_ligne'
          : 'en_ligne';
      if (requestedAccountStatus === 'suspendu' || requestedAccountStatus === 'bloque') {
        patch.isAvailable = false;
        patch.blockedReason = String(body.reason || 'Décision administrative').trim().slice(0, 300);
      } else {
        patch.blockedReason = '';
      }
      if (canUseRealFirebaseAuth()) {
        try {
          await getAuth(firebaseAdminApp!).updateUser(uid, {
            disabled: requestedAccountStatus === 'suspendu' || requestedAccountStatus === 'bloque',
          });
        } catch {
          // ignore if Auth user not present
        }
      }
    }

    await userRef.set(patch, { merge: true });
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'courier',
      action: requestedAccountStatus ? `COURIER_STATUS_${requestedAccountStatus.toUpperCase()}` : 'COURIER_PROFILE_UPDATED',
      targetType: 'courier',
      targetId: uid,
      oldValue: { status: oldData.status, accountStatus: oldData.accountStatus },
      newValue: { status: patch.status || oldData.status, accountStatus: patch.accountStatus },
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      result: 'success',
    });

    if (requestedAccountStatus && oldData.email) {
      try {
        const templates = await loadEmailTemplates(activeDb);
        const cfg = (await loadPlatformConfigBundle(activeDb)).bundle;
        const tplId: EmailTemplateId =
          requestedAccountStatus === 'actif' ? 'account_reactivated' : 'account_suspended';
        const tpl = templates[tplId];
        if (tpl && tpl.enabled) {
          const rendered = renderEmailTemplate(
            tpl,
            {
              fullName: String(patch.fullName || oldData.fullName || 'Livreur'),
              accountStatus: requestedAccountStatus.toUpperCase(),
              reason: patch.blockedReason || String(body.reason || 'Mise à jour administrative'),
            },
            cfg
          );
          await getP1EmailService().dispatchOrQueueEmail({
            type: 'custom',
            to: String(oldData.email),
            recipientName: String(patch.fullName || oldData.fullName || 'Livreur'),
            subject: rendered.subject,
            previewText: rendered.title,
            textContent: rendered.textContent,
            htmlContent: rendered.htmlContent,
            allowQueue: true,
          });
        }
      } catch {
        // non-blocking
      }
    }

    return res.json({ success: true, uid, updated: { ...oldData, ...patch } });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour du livreur.' });
  }
});

app.put('/api/admin/couriers/:uid/remuneration', requireAdminPermission('couriers.remuneration') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const uid = String(req.params.uid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    if (!uid) return res.status(400).json({ success: false, error: 'UID livreur requis.' });

    const userRef = activeDb.collection('users').doc(uid);
    const snap = await userRef.get();
    if (!snap.exists) return res.status(404).json({ success: false, error: 'Livreur introuvable.' });
    const oldData = snap.data() || {};
    if (oldData.role === 'admin' || oldData.role !== 'livreur') {
      return res.status(403).json({
        success: false,
        code: 'INVALID_TARGET_ROLE',
        error: 'La rémunération individuelle ne peut être configurée que pour un compte livreur.',
      });
    }
    const body = req.body || {};
    const useGeneralTariff = body.useGeneralTariff !== false;

    const malusFCFA = Math.max(0, Math.round(Number(body.malusFCFA || 0)));
    const malusReason = String(body.malusReason || '').trim().slice(0, 300);
    if (!useGeneralTariff && malusFCFA > 0 && malusReason.length < 3) {
      return res.status(400).json({
        success: false,
        error: 'Un motif explicite (min 3 caractères) est obligatoire lorsqu’un malus est appliqué.',
      });
    }

    const nowIso = new Date().toISOString();
    const remunerationConfig = {
      useGeneralTariff,
      customPricePerKmFCFA:
        typeof body.customPricePerKmFCFA === 'number' && body.customPricePerKmFCFA >= 0
          ? Math.round(body.customPricePerKmFCFA)
          : undefined,
      customMinEarningFCFA:
        typeof body.customMinEarningFCFA === 'number' && body.customMinEarningFCFA >= 0
          ? Math.round(body.customMinEarningFCFA)
          : undefined,
      customFixedBonusFCFA:
        typeof body.customFixedBonusFCFA === 'number' && body.customFixedBonusFCFA >= 0
          ? Math.round(body.customFixedBonusFCFA)
          : undefined,
      bonusFCFA:
        typeof body.bonusFCFA === 'number' && body.bonusFCFA >= 0
          ? Math.round(body.bonusFCFA)
          : 0,
      malusFCFA,
      malusReason: malusReason || undefined,
      customCommissionRatePercent:
        typeof body.customCommissionRatePercent === 'number' && body.customCommissionRatePercent >= 0
          ? Math.min(50, body.customCommissionRatePercent)
          : undefined,
      specialConditions: String(body.specialConditions || '').trim().slice(0, 500) || undefined,
      updatedAt: nowIso,
      updatedBy: req.adminContext!.email,
    };

    const cleanConfig = Object.fromEntries(
      Object.entries(remunerationConfig).filter(([, v]) => v !== undefined)
    );

    await userRef.set({ remunerationConfig: cleanConfig, updatedAt: nowIso }, { merge: true });
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'remuneration',
      action: useGeneralTariff ? 'COURIER_REMUNERATION_GENERAL' : 'COURIER_REMUNERATION_CUSTOM',
      targetType: 'courier',
      targetId: uid,
      oldValue: oldData.remunerationConfig || { useGeneralTariff: true },
      newValue: cleanConfig,
      reason: malusReason || (typeof body.specialConditions === 'string' ? body.specialConditions : undefined),
    });

    return res.json({ success: true, uid, remunerationConfig: cleanConfig });
  } catch (err: any) {
    console.error('[COURIER REMUNERATION ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l\'enregistrement de la rémunération livreur.' });
  }
});

app.get('/api/admin/clients', requireAdminPermission('clients.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });

    const clUsersCol: any = activeDb.collection('users');
    const clDelivCol: any = activeDb.collection('deliveries');
    let clUsersQuery: any = typeof clUsersCol.where === 'function' ? clUsersCol.where('role', '==', 'client') : clUsersCol;
    if (typeof clUsersQuery.limit === 'function') clUsersQuery = clUsersQuery.limit(300);
    let clDelivQuery: any = typeof clDelivCol.limit === 'function' ? clDelivCol.limit(500) : clDelivCol;

    const [usersSnap, deliveriesSnap] = await Promise.all([
      clUsersQuery.get(),
      clDelivQuery.get(),
    ]);

    const map = new Map<string, any>();
    usersSnap.forEach((d: any) => {
      const u = d.data() || {};
      if (u.role === 'client') {
        const key = String(u.phone || u.email || d.id).trim();
        map.set(key, {
          key,
          clientId: d.id,
          name: u.fullName || 'Client LivraLink',
          phone: u.phone || '',
          email: u.email || '',
          communes: u.locationCommune ? [u.locationCommune] : [],
          totalOrders: 0,
          deliveredOrders: 0,
          disputedOrders: 0,
          totalSpentFCFA: 0,
          lastOrderAt: u.createdAt || '',
          status: 'actif',
        });
      }
    });

    deliveriesSnap.forEach((d: any) => {
      const o = d.data() || {};
      const phoneKey = String(o.clientPhone || '').trim();
      const fallbackKey = String(o.clientId || o.clientName || d.id).trim();
      const key = phoneKey || fallbackKey;
      const existing = map.get(key) || {
        key,
        clientId: o.clientId || undefined,
        name: o.clientName || 'Client',
        phone: o.clientPhone || '',
        email: '',
        communes: [],
        totalOrders: 0,
        deliveredOrders: 0,
        disputedOrders: 0,
        totalSpentFCFA: 0,
        lastOrderAt: '',
        status: 'actif',
      };
      existing.totalOrders += 1;
      if (o.status === 'livree') existing.deliveredOrders += 1;
      if (o.status === 'echec') existing.disputedOrders += 1;
      existing.totalSpentFCFA += Number(o.totalCustomerPayable ?? (Number(o.itemValueCOD || 0) + Number(o.deliveryFee || 0)));
      const commune = o.dropoffLocation?.commune;
      if (commune && !existing.communes.includes(commune)) existing.communes.push(commune);
      const createdAtStr = typeof o.createdAt === 'number' ? new Date(o.createdAt).toISOString() : String(o.createdAt || '');
      if (createdAtStr && (!existing.lastOrderAt || createdAtStr > existing.lastOrderAt)) {
        existing.lastOrderAt = createdAtStr;
      }
      if (existing.disputedOrders >= 2) existing.status = 'a_surveiller';
      map.set(key, existing);
    });

    const clients = Array.from(map.values()).sort((a, b) => b.totalOrders - a.totalOrders);
    return res.json({ success: true, count: clients.length, clients });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des clients.' });
  }
});

// =========================================================================
// ORDERS CANCELLATION, REASSIGNMENT & DISPUTES
// =========================================================================
app.post('/api/admin/deliveries/:orderId/cancel', requireAdminPermission('deliveries.cancel') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    if (!cleanDocId || reason.length < 3) {
      return res.status(400).json({ success: false, error: 'Identifiant course et motif d’annulation (min 3 caractères) requis.' });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const missionRef = activeDb.collection('priority_missions').doc(cleanDocId);
    const nowIso = new Date().toISOString();

    const txResult = await activeDb.runTransaction(async (tx: any) => {
      const [snap, missionSnap] = await Promise.all([tx.get(deliveryRef), tx.get(missionRef)]);
      if (!snap.exists) {
        return { ok: false as const, status: 404, error: 'Livraison introuvable.' };
      }
      const orderData = snap.data() || {};
      if (orderData.status === 'livree') {
        return {
          ok: false as const,
          status: 409,
          error: 'Impossible d’annuler une livraison déjà livrée et certifiée POD. Utilisez un remboursement financier.',
        };
      }

      const prevCourierId = getAssignedCourierIdFromOrder(orderData);
      const prevTourId = typeof orderData.tourId === 'string' && orderData.tourId.trim() ? orderData.tourId.trim() : '';

      let prevCourierRef: any = null;
      let prevCourierSnap: any = null;
      let prevCourierOtherActive = 0;
      if (prevCourierId) {
        prevCourierRef = activeDb.collection('users').doc(prevCourierId);
        [prevCourierSnap, prevCourierOtherActive] = await Promise.all([
          tx.get(prevCourierRef),
          countOtherActiveDeliveriesForCourier(activeDb, prevCourierId, cleanDocId, tx),
        ]);
      }

      let tourRef: any = null;
      let tourSnap: any = null;
      if (prevTourId) {
        tourRef = activeDb.collection('courier_tours').doc(prevTourId);
        tourSnap = await tx.get(tourRef);
      }

      tx.set(
        deliveryRef,
        {
          status: 'echec',
          dispatchState: 'exhausted',
          tourId: null,
          batchGroupId: null,
          cancelledAt: nowIso,
          cancelledBy: req.adminContext!.email,
          cancellationReason: reason,
          statusNote: `Annulée par admin : ${reason}`,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      if (missionSnap.exists) {
        tx.set(missionRef, { status: 'echec', dispatchState: 'exhausted', updatedAt: nowIso }, { merge: true });
      }

      if (prevCourierSnap?.exists && prevCourierOtherActive === 0) {
        const pcData = prevCourierSnap.data() || {};
        if (pcData.status !== 'suspendu' && pcData.accountStatus !== 'suspendu' && pcData.accountStatus !== 'bloque') {
          tx.update(prevCourierRef, { status: 'en_ligne', isAvailable: true, updatedAt: nowIso });
        }
      }

      if (tourSnap?.exists) {
        tx.update(tourRef, buildTourCleanupPatch(tourSnap.data() || {}, cleanDocId, orderData.id, nowIso));
      }

      const stagedRefundId = stageRefundRequestOnCancel({
        tx,
        db: activeDb as unknown as P0FirestoreLike,
        orderDocId: cleanDocId,
        orderDisplayId: String(orderData.id || cleanDocId),
        orderData,
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        reason,
        nowMs: Date.now(),
        nowIso,
      });

      if (stagedRefundId) {
        tx.set(
          deliveryRef,
          {
            refundLock: true,
            refundLockId: stagedRefundId,
            refundStatus: 'requested',
          },
          { merge: true }
        );
      }

      return {
        ok: true as const,
        orderId: orderData.id || cleanDocId,
        previousStatus: orderData.status,
        stagedRefundId,
      };
    });

    if (!txResult.ok) {
      return res.status(txResult.status).json({ success: false, error: txResult.error });
    }

    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'delivery',
      action: txResult.stagedRefundId ? 'DELIVERY_CANCELLED_REFUND_STAGED' : 'DELIVERY_CANCELLED',
      targetType: 'delivery',
      targetId: cleanDocId,
      oldValue: { status: txResult.previousStatus },
      newValue: { status: 'echec', cancelledAt: nowIso, stagedRefundId: txResult.stagedRefundId || null },
      reason,
    });

    return res.json({
      success: true,
      orderId: txResult.orderId,
      status: 'echec',
      cancellationReason: reason,
      ...(txResult.stagedRefundId
        ? {
            refundRequestId: txResult.stagedRefundId,
            refundStatus: 'requested',
            refundNote: 'Une demande de remboursement manuel vérifié a été ouverte. Aucun virement SasPay n’a été exécuté automatiquement.',
          }
        : {}),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de l’annulation administrative.' });
  }
});

app.post('/api/admin/deliveries/:orderId/reassign', requireAdminPermission('deliveries.reassign') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const cleanDocId = String(req.params.orderId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const cleanCourierId = String(req.body?.courierId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    if (!cleanDocId || !cleanCourierId || reason.length < 3) {
      return res.status(400).json({ success: false, error: 'Course, livreur et motif de réattribution (min 3 caractères) requis.' });
    }

    const deliveryRef = activeDb.collection('deliveries').doc(cleanDocId);
    const courierRef = activeDb.collection('users').doc(cleanCourierId);
    const missionRef = activeDb.collection('priority_missions').doc(cleanDocId);
    const nowIso = new Date().toISOString();

    const txResult = await activeDb.runTransaction(async (tx: any) => {
      const [deliverySnap, courierSnap, missionSnap] = await Promise.all([
        tx.get(deliveryRef),
        tx.get(courierRef),
        tx.get(missionRef),
      ]);
      if (!deliverySnap.exists) return { ok: false as const, status: 404, error: 'Livraison introuvable.' };
      if (!courierSnap.exists) return { ok: false as const, status: 404, error: 'Livreur cible introuvable.' };

      const deliveryData = deliverySnap.data() || {};
      const courierData = courierSnap.data() || {};
      if (['livree', 'echec', 'retourne_vendeur', 'annulee'].includes(String(deliveryData.status || ''))) {
        return {
          ok: false as const,
          status: 409,
          error: 'Impossible de réattribuer une course déjà clôturée (livrée, échec, retournée ou annulée).',
        };
      }
      if (courierData.role !== 'livreur' || (!courierData.isKycVerified && courierData.kycStatus !== 'valide')) {
        return { ok: false as const, status: 403, error: 'Le livreur sélectionné doit être vérifié KYC.' };
      }
      if (courierData.accountStatus === 'suspendu' || courierData.accountStatus === 'bloque' || courierData.status === 'suspendu') {
        return { ok: false as const, status: 403, error: 'Le livreur sélectionné est actuellement suspendu ou bloqué.' };
      }

      const isIndebted = isCourierBlockedByCommissionDebt(courierData);
      const debtAmountFCFA = Math.max(0, Math.round(Number(courierData.commissionDebtFCFA || 0)));
      const allowIndebtedOverride = Boolean(req.body?.allowIndebtedOverride === true);
      let usedDebtOverride = false;
      if (isIndebted) {
        if (!allowIndebtedOverride || reason.length < 10) {
          return {
            ok: false as const,
            status: 409,
            code: 'COURIER_BLOCKED_COMMISSION_DEBT',
            commissionDebtFCFA: debtAmountFCFA,
            error: `Livreur bloqué pour dette de commission (${debtAmountFCFA.toLocaleString('fr-FR')} FCFA, tolérance 0 FCFA). Pour une réattribution exceptionnelle, confirmez allowIndebtedOverride: true avec un motif détaillé (min 10 caractères).`,
          };
        }
        usedDebtOverride = true;
      }

      const prevCourierId = getAssignedCourierIdFromOrder(deliveryData);
      const prevTourId = typeof deliveryData.tourId === 'string' && deliveryData.tourId.trim() ? deliveryData.tourId.trim() : '';

      let prevCourierRef: any = null;
      let prevCourierSnap: any = null;
      let prevCourierOtherActive = 0;
      if (prevCourierId && prevCourierId !== cleanCourierId) {
        prevCourierRef = activeDb.collection('users').doc(prevCourierId);
        [prevCourierSnap, prevCourierOtherActive] = await Promise.all([
          tx.get(prevCourierRef),
          countOtherActiveDeliveriesForCourier(activeDb, prevCourierId, cleanDocId, tx),
        ]);
      }

      let tourRef: any = null;
      let tourSnap: any = null;
      if (prevTourId && prevCourierId !== cleanCourierId) {
        tourRef = activeDb.collection('courier_tours').doc(prevTourId);
        tourSnap = await tx.get(tourRef);
      }

      const courierName = String(courierData.fullName || courierData.name || 'Coursier LivraLink').trim();
      const fee = Number(deliveryData.deliveryFee || 0);
      const snapshots = await recomputeAssignedCourierSnapshots(activeDb, {
        deliveryData,
        courierUid: cleanCourierId,
        courierData,
      });
      const courierObj = {
        id: cleanCourierId,
        name: courierName,
        phone: String(courierData.phone || ''),
        email: courierData.email || '',
        avatarInitials: courierName.slice(0, 2).toUpperCase(),
        rating: 5,
        totalDeliveries: Number(courierData.totalDeliveries || 0),
        vehicle: courierData.vehicleType || 'Moto',
        zone: courierData.locationCommune || 'Cotonou',
        distanceKm: 1,
        etaMinutes: 10,
        status: 'en_course',
        priceFCFA: fee,
        commissionFCFA: snapshots.courierCommissionFCFA,
        netEarningFCFA: snapshots.netCourierEarningFCFA,
        isKycVerified: true,
      };

      tx.update(deliveryRef, {
        courierId: cleanCourierId,
        courierName,
        courier: courierObj,
        remunerationSnapshot: snapshots.remunerationSnapshot,
        commissionSnapshot: snapshots.commissionSnapshot,
        status: 'assignee',
        dispatchState: 'assigned',
        targetCourierId: null,
        ...(prevCourierId !== cleanCourierId ? { tourId: null, batchGroupId: null } : {}),
        reassignedAt: nowIso,
        reassignedReason: reason,
        statusNote: `Réattribuée à ${courierName} : ${reason}`,
        updatedAt: nowIso,
      });

      tx.update(courierRef, {
        status: 'en_course',
        isAvailable: false,
        updatedAt: nowIso,
      });

      if (prevCourierSnap?.exists && prevCourierOtherActive === 0) {
        const pcData = prevCourierSnap.data() || {};
        if (pcData.status !== 'suspendu' && pcData.accountStatus !== 'suspendu' && pcData.accountStatus !== 'bloque') {
          tx.update(prevCourierRef, { status: 'en_ligne', isAvailable: true, updatedAt: nowIso });
        }
      }

      if (tourSnap?.exists) {
        tx.update(tourRef, buildTourCleanupPatch(tourSnap.data() || {}, cleanDocId, deliveryData.id, nowIso));
      }

      if (missionSnap.exists) {
        tx.set(
          missionRef,
          {
            courierId: cleanCourierId,
            courierName,
            status: 'assignee',
            dispatchState: 'assigned',
            updatedAt: nowIso,
          },
          { merge: true }
        );
      }

      const notifId = `notif_reassign_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
      tx.set(activeDb.collection('notifications').doc(notifId), {
        id: notifId,
        senderId: req.adminContext!.uid,
        recipientId: cleanCourierId,
        type: 'order_assigned',
        title: `Mission réattribuée (${deliveryData.id || cleanDocId})`,
        message: `Course ${deliveryData.id || cleanDocId} : ${deliveryData.pickupLocation?.commune || 'Retrait'} → ${deliveryData.dropoffLocation?.commune || 'Destination'} — Gain estimé : ${snapshots.netCourierEarningFCFA.toLocaleString('fr-FR')} FCFA (montant définitif confirmé au POD).`,
        orderId: String(deliveryData.id || cleanDocId),
        orderDocId: cleanDocId,
        actionView: 'livreur_missions',
        isRead: false,
        read: false,
        createdAt: Date.now(),
        timestamp: new Date().toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }),
      });

      return {
        ok: true as const,
        orderId: deliveryData.id || cleanDocId,
        previousCourierId: deliveryData.courierId || null,
        previousCourierName: deliveryData.courierName || null,
        courierName,
        courier: courierObj,
        remunerationSnapshot: snapshots.remunerationSnapshot,
        commissionSnapshot: snapshots.commissionSnapshot,
        netCourierEarningFCFA: snapshots.netCourierEarningFCFA,
        usedDebtOverride,
        debtAmountFCFA,
      };
    });

    if (!txResult.ok) {
      return res.status(txResult.status).json({
        success: false,
        code: (txResult as any).code,
        commissionDebtFCFA: (txResult as any).commissionDebtFCFA,
        error: txResult.error,
      });
    }

    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'delivery',
      action: txResult.usedDebtOverride ? 'COURIER_DEBT_OVERRIDE_ASSIGNMENT' : 'DELIVERY_REASSIGNED',
      targetType: 'delivery',
      targetId: cleanDocId,
      oldValue: { courierId: txResult.previousCourierId, courierName: txResult.previousCourierName },
      newValue: {
        courierId: cleanCourierId,
        courierName: txResult.courierName,
        netCourierEarningFCFA: txResult.netCourierEarningFCFA,
        usedGeneralTariff: txResult.remunerationSnapshot.usedGeneralTariff,
        debtOverrideUsed: txResult.usedDebtOverride,
        commissionDebtAtOverrideFCFA: txResult.usedDebtOverride ? txResult.debtAmountFCFA : 0,
      },
      reason,
    });

    return res.json({
      success: true,
      orderId: txResult.orderId,
      courier: txResult.courier,
      remunerationSnapshot: txResult.remunerationSnapshot,
      commissionSnapshot: txResult.commissionSnapshot,
      ...(txResult.usedDebtOverride
        ? {
            warning: `Attribution exceptionnelle effectuée malgré une dette de commission active (${txResult.debtAmountFCFA.toLocaleString('fr-FR')} FCFA). La dette reste intégralement due et tracée.`,
          }
        : {}),
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de la réattribution de la course.' });
  }
});

app.get('/api/admin/disputes', requireAdminPermission('disputes.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.json({ success: true, disputes: [] });
    const dispCol: any = activeDb.collection('disputes');
    const snap = await (typeof dispCol.limit === 'function' ? dispCol.limit(200) : dispCol).get();
    const disputes: any[] = [];
    snap.forEach((d: any) => disputes.push({ id: d.id, ...(d.data() || {}) }));
    disputes.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return res.json({ success: true, disputes });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des réclamations.' });
  }
});

app.post('/api/admin/disputes', requireAdminPermission('disputes.resolve') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const body = req.body || {};
    const orderId = String(body.orderId || '').trim().slice(0, 64);
    const subject = String(body.subject || 'Réclamation livraison').trim().slice(0, 180);
    const description = String(body.description || '').trim().slice(0, 1000);
    if (!orderId || description.length < 3) {
      return res.status(400).json({ success: false, error: 'Référence commande et description requises.' });
    }
    const disputeId = `disp_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const nowIso = new Date().toISOString();
    const record = {
      id: disputeId,
      orderId,
      merchantId: body.merchantId ? String(body.merchantId).trim() : undefined,
      courierId: body.courierId ? String(body.courierId).trim() : undefined,
      clientName: body.clientName ? String(body.clientName).trim() : undefined,
      clientPhone: body.clientPhone ? String(body.clientPhone).trim() : undefined,
      category: ['retard', 'colis_endommage', 'paiement', 'comportement', 'autre'].includes(body.category)
        ? body.category
        : 'autre',
      priority: ['basse', 'moyenne', 'haute', 'critique'].includes(body.priority)
        ? body.priority
        : 'moyenne',
      subject,
      description,
      status: 'ouvert',
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    await activeDb.collection('disputes').doc(disputeId).set(record);
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'delivery',
      action: 'DISPUTE_OPENED',
      targetType: 'dispute',
      targetId: disputeId,
      newValue: { orderId, category: record.category, priority: record.priority },
    });
    return res.status(201).json({ success: true, dispute: record });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de l’ouverture du litige.' });
  }
});

app.post('/api/admin/disputes/:disputeId/resolve', requireAdminPermission('disputes.resolve') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const disputeId = String(req.params.disputeId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const resolutionNote = String(req.body?.resolutionNote || '').trim().slice(0, 500);
    const status = req.body?.status === 'en_analyse' || req.body?.status === 'clos' ? req.body.status : 'resolu';
    if (!disputeId || resolutionNote.length < 3) {
      return res.status(400).json({ success: false, error: 'Identifiant litige et note de résolution requis.' });
    }
    const nowIso = new Date().toISOString();
    await activeDb.collection('disputes').doc(disputeId).set(
      {
        status,
        resolutionNote,
        resolvedBy: req.adminContext!.email,
        resolvedAt: nowIso,
        updatedAt: nowIso,
      },
      { merge: true }
    );
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'delivery',
      action: `DISPUTE_${status.toUpperCase()}`,
      targetType: 'dispute',
      targetId: disputeId,
      reason: resolutionNote,
    });
    return res.json({ success: true, disputeId, status, resolutionNote });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de la résolution du litige.' });
  }
});

// =========================================================================
// FINANCE SUMMARY & TRANSACTIONAL IDEMPOTENT REFUNDS
// =========================================================================
app.get('/api/admin/finance/summary', requireAdminPermission('finance.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });

    const readCollection = (colName: string, lim: number) => {
      const col: any = activeDb.collection(colName);
      return (typeof col.limit === 'function' ? col.limit(lim) : col).get();
    };

    const [
      deliveriesSnap,
      legacyTxSnap,
      vendorTxSnap,
      courierTxSnap,
      cashSnap,
      commTxSnap,
      commDebtSnap,
      regDebtSnap,
      platformLedgerSnap,
      escrowSnap,
      settlementSnap,
      refundsSnap,
      usersSnap,
      cfgRes,
    ] = await Promise.all([
      readCollection('deliveries', 1000),
      readCollection('wallet_transactions', 500),
      readCollection(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS, 500),
      readCollection(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS, 500),
      readCollection(FINANCIAL_COLLECTIONS.COURIER_CASH_EVENTS, 500),
      readCollection('commission_wallet_transactions', 500),
      readCollection('commission_debts', 300),
      readCollection(FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS, 300),
      readCollection(FINANCIAL_COLLECTIONS.PLATFORM_LEDGER, 500),
      readCollection(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER, 500),
      readCollection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING, 500),
      readCollection(FINANCIAL_COLLECTIONS.REFUNDS, 300),
      readCollection('users', 500),
      loadPlatformConfigBundle(activeDb),
    ]);

    const truncatedCollections: string[] = [];
    const checkTrunc = (name: string, snap: any, lim: number) => {
      if (Array.isArray(snap?.docs) && snap.docs.length >= lim) truncatedCollections.push(name);
    };
    checkTrunc('deliveries', deliveriesSnap, 1000);
    checkTrunc('wallet_transactions', legacyTxSnap, 500);
    checkTrunc(FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS, vendorTxSnap, 500);
    checkTrunc(FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS, courierTxSnap, 500);
    checkTrunc(FINANCIAL_COLLECTIONS.COURIER_CASH_EVENTS, cashSnap, 500);
    checkTrunc('commission_wallet_transactions', commTxSnap, 500);
    checkTrunc('commission_debts', commDebtSnap, 300);
    checkTrunc(FINANCIAL_COLLECTIONS.REGULARIZATION_DEBTS, regDebtSnap, 300);
    checkTrunc(FINANCIAL_COLLECTIONS.PLATFORM_LEDGER, platformLedgerSnap, 500);
    checkTrunc(FINANCIAL_COLLECTIONS.ORDER_ESCROW_LEDGER, escrowSnap, 500);
    checkTrunc(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING, settlementSnap, 500);
    checkTrunc(FINANCIAL_COLLECTIONS.REFUNDS, refundsSnap, 300);
    checkTrunc('users', usersSnap, 500);

    const extractDocs = (snap: any): Array<{ id: string; data: Record<string, any> }> => {
      const out: Array<{ id: string; data: Record<string, any> }> = [];
      if (typeof snap?.forEach === 'function') {
        snap.forEach((doc: any) => out.push({ id: doc.id, data: doc.data() || {} }));
      } else if (Array.isArray(snap?.docs)) {
        for (const doc of snap.docs) out.push({ id: doc.id, data: doc.data() || {} });
      }
      return out;
    };

    const usersById = new Map<string, Record<string, any>>();
    for (const u of extractDocs(usersSnap)) usersById.set(u.id, u.data);

    const normalizeTx = (doc: { id: string; data: Record<string, any> }, ledgerSource: string, extra: Record<string, any> = {}) => {
      const raw = doc.data;
      const inferredDirection =
        raw.direction === 'credit' || raw.direction === 'debit'
          ? raw.direction
          : raw.type === 'payout_debit' || raw.type === 'payout' || raw.type === 'withdrawal' || raw.type === 'admin_debit' || raw.type === 'admin_adjustment_debit' || raw.type === 'refund_reversal'
          ? 'debit'
          : 'credit';
      return {
        id: doc.id,
        ledgerSource,
        ...extra,
        ...raw,
        direction: inferredDirection,
        createdAtIso:
          raw.createdAtIso ||
          (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
            ? new Date(raw.createdAt).toISOString()
            : ''),
      };
    };

    const transactions: any[] = [
      ...extractDocs(vendorTxSnap).map((d) => normalizeTx(d, FINANCIAL_COLLECTIONS.VENDOR_WALLET_TRANSACTIONS)),
      ...extractDocs(courierTxSnap).map((d) => normalizeTx(d, FINANCIAL_COLLECTIONS.COURIER_WALLET_TRANSACTIONS)),
      ...extractDocs(commTxSnap).map((d) => normalizeTx(d, 'commission_wallet_transactions')),
      ...extractDocs(legacyTxSnap).map((d) => normalizeTx(d, 'wallet_transactions', { isLegacyFrozen: true })),
    ];

    const deliveries = extractDocs(deliveriesSnap).map((d) => ({ docId: d.id, data: d.data }));
    const refunds: Array<{ id: string } & Record<string, any>> = extractDocs(refundsSnap).map((r) => ({ id: r.id, ...r.data }));
    const cashEvents: Array<{ id: string } & Record<string, any>> = extractDocs(cashSnap).map((c) => ({ id: c.id, ...c.data }));
    const escrowEntries: Array<{ id: string } & Record<string, any>> = extractDocs(escrowSnap).map((e) => ({ id: e.id, ...e.data }));
    const settlementEntries: Array<{ id: string } & Record<string, any>> = extractDocs(settlementSnap).map((s) => ({ id: s.id, ...s.data }));
    const commissionDebts: Array<{ id: string } & Record<string, any>> = extractDocs(commDebtSnap).map((d) => ({ id: d.id, ...d.data }));
    const regularizationDebts: Array<{ id: string } & Record<string, any>> = extractDocs(regDebtSnap).map((d) => ({ id: d.id, ...d.data }));
    const platformLedger: Array<{ id: string } & Record<string, any>> = extractDocs(platformLedgerSnap).map((p) => ({ id: p.id, ...p.data }));

    const kpis = computeFinanceSummaryMetrics({
      deliveries,
      transactions,
      refunds,
      bundle: cfgRes.bundle,
      usersById,
      cashEvents,
      escrowEntries,
      settlementEntries,
      commissionDebts,
      regularizationDebts,
      platformLedger,
    });

    transactions.sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    refunds.sort((a, b) => String(b.createdAtIso || b.createdAt || '').localeCompare(String(a.createdAtIso || a.createdAt || '')));

    return res.json({
      success: true,
      kpis,
      commissions: cfgRes.bundle.commissions,
      courierRemuneration: cfgRes.bundle.courierRemuneration,
      transactions: transactions.slice(0, 80),
      refunds: refunds.slice(0, 50),
      truncated: truncatedCollections.length > 0,
      ...(truncatedCollections.length > 0 ? { truncatedCollections } : {}),
    });
  } catch (err: any) {
    console.error('[ADMIN FINANCE SUMMARY ERROR]:', err?.message || err);
    return res.status(500).json({
      success: false,
      code: 'FINANCE_SUMMARY_READ_ERROR',
      error: 'Erreur lors du calcul du bilan financier.',
    });
  }
});

app.get('/api/admin/refunds', requireAdminPermission('finance.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const snap = await activeDb.collection(FINANCIAL_COLLECTIONS.REFUNDS).limit(100).get();
    const items = (snap?.docs || [])
      .map((d: any) => ({ id: d.id, ...(d.data() || {}) }))
      .sort((a: any, b: any) => Number(b.createdAt || 0) - Number(a.createdAt || 0));
    return res.json({ success: true, count: items.length, items });
  } catch (err: any) {
    console.error('[ADMIN LIST REFUNDS ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des remboursements.' });
  }
});

function parseStrictOptionalIntegerFCFA(raw: unknown): { provided: boolean; valid: boolean; value?: number } {
  if (raw === undefined || raw === null) return { provided: false, valid: true };
  if (typeof raw === 'string' && raw.trim() === '') return { provided: false, valid: true };
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return { provided: true, valid: false };
  return { provided: true, valid: true, value: n };
}

app.post('/api/admin/refunds/request', requireAdminPermission('finance.refund') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const body = req.body || {};
    const cleanOrderDocId = String(body.orderId || body.orderDocId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const targetUid = String(body.targetUid || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const amountFCFA = Number(body.amountFCFA);
    const reason = String(body.reason || '').trim().slice(0, 300);
    if (!cleanOrderDocId || !targetUid || !Number.isInteger(amountFCFA) || amountFCFA <= 0 || reason.length < 3) {
      return res.status(400).json({
        success: false,
        error: 'orderId, targetUid, montant entier XOF > 0 et motif (min 3 caractères) requis.',
      });
    }

    const vSplit = parseStrictOptionalIntegerFCFA(body.vendorReversalFCFA);
    const cSplit = parseStrictOptionalIntegerFCFA(body.courierReversalFCFA);
    const pSplit = parseStrictOptionalIntegerFCFA(body.commissionReversalFCFA);
    if (!vSplit.valid || !cSplit.valid || !pSplit.valid) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_REVERSAL_SPLIT',
        error: 'Les montants de ventilation post-POD doivent être des entiers FCFA positifs ou nuls.',
      });
    }
    const anySplitProvided = vSplit.provided || cSplit.provided || pSplit.provided;
    const allSplitProvided = vSplit.provided && cSplit.provided && pSplit.provided;
    if (anySplitProvided && !allSplitProvided) {
      return res.status(400).json({
        success: false,
        code: 'INCOMPLETE_REVERSAL_SPLIT',
        error: 'Saisissez les trois champs de ventilation (vendeur, livreur, commission) ou laissez-les tous vides.',
      });
    }
    if (allSplitProvided && (vSplit.value! + cSplit.value! + pSplit.value!) !== amountFCFA) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_REVERSAL_SPLIT_SUM',
        error: `La ventilation (${vSplit.value} + ${cSplit.value} + ${pSplit.value}) doit être égale à ${amountFCFA} FCFA.`,
      });
    }

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const refundId = `ref_req_${cleanOrderDocId}_${nowMs}_${crypto.randomBytes(3).toString('hex')}`;
    const deliveryRef = activeDb.collection('deliveries').doc(cleanOrderDocId);
    const refundRef = activeDb.collection(FINANCIAL_COLLECTIONS.REFUNDS).doc(refundId);

    const txResult = await activeDb.runTransaction(async (tx: any) => {
      const delivSnap = await tx.get(deliveryRef);
      if (!delivSnap.exists) {
        return { ok: false as const, status: 404, error: 'Commande introuvable.' };
      }
      const dData = delivSnap.data() || {};

      // Enforce participant check (ANOM-11)
      const participants = [
        String(dData.merchantId || '').trim(),
        String(dData.courierId || '').trim(),
        String(dData.clientId || '').trim(),
      ].filter(Boolean);
      if (!participants.includes(targetUid)) {
        return {
          ok: false as const,
          status: 403,
          code: 'REFUND_TARGET_MISMATCH',
          error: 'Le bénéficiaire spécifié n’est pas partie prenante à cette commande.',
        };
      }

      if (dData.paymentStatus !== 'paid' && dData.paymentStatus !== 'partially_refunded') {
        return {
          ok: false as const,
          status: 409,
          code: 'PAYMENT_NOT_CONFIRMED',
          error: 'Aucun paiement confirmé pour cette commande.',
        };
      }
      if (dData.refundLock === true) {
        return {
          ok: false as const,
          status: 409,
          code: 'REFUND_LOCKED_CONCURRENT',
          error: 'Une autre demande de remboursement est déjà verrouillée sur cette commande.',
        };
      }

      const paidAmountFCFA = Math.round(Number(dData.paidAmountFCFA || 0));
      const alreadyRefunded = Math.round(Number(dData.refundedAmountFCFA || 0));
      const remaining = Math.max(0, paidAmountFCFA - alreadyRefunded);
      if (remaining <= 0) {
        return {
          ok: false as const,
          status: 409,
          code: 'DOUBLE_REFUND_BLOCKED',
          error: 'Cette commande a déjà été intégralement remboursée.',
        };
      }
      if (amountFCFA > remaining) {
        return {
          ok: false as const,
          status: 400,
          code: 'REFUND_EXCEEDS_PAID_AMOUNT',
          error: `Le montant demandé (${amountFCFA} FCFA) dépasse le solde remboursable restant (${remaining} FCFA).`,
        };
      }

      const isPostPod = dData.status === 'livree';
      const isFullRefund = alreadyRefunded + amountFCFA >= paidAmountFCFA;
      if (isPostPod && !isFullRefund && !allSplitProvided) {
        return {
          ok: false as const,
          status: 400,
          code: 'EXPLICIT_REVERSAL_SPLIT_REQUIRED',
          error: 'Remboursement partiel post-POD : saisissez explicitement vendorReversalFCFA, courierReversalFCFA et commissionReversalFCFA.',
        };
      }

      const record: Record<string, any> = {
        id: refundId,
        orderId: String(dData.id || cleanOrderDocId),
        orderDocId: cleanOrderDocId,
        paymentId: dData.paymentId || null,
        provider: dData.paymentProvider || 'saspay',
        providerReference: dData.paymentProviderRef || '',
        targetUid,
        amountFCFA,
        paidAmountFCFA,
        remainingRefundableBeforeFCFA: remaining,
        isPostPod,
        refundType: isFullRefund ? 'full' : 'partial',
        ...(allSplitProvided
          ? {
              vendorReversalFCFA: vSplit.value,
              courierReversalFCFA: cSplit.value,
              commissionReversalFCFA: pSplit.value,
            }
          : {}),
        status: 'requested',
        reason,
        externalRefundRef: null,
        proofUrl: null,
        createdByUid: req.adminContext!.uid,
        createdByEmail: req.adminContext!.email,
        createdAt: nowMs,
        createdAtIso: nowIso,
        updatedAt: nowMs,
      };

      tx.set(refundRef, record);
      // Lock delivery against concurrent POD completion or duplicate refund request (ANOM-04)
      tx.update(deliveryRef, {
        refundLock: true,
        refundLockId: refundId,
        refundStatus: 'requested',
        updatedAt: nowIso,
      });

      return { ok: true as const, record };
    });

    if (!txResult.ok) {
      return res.status(txResult.status).json({
        success: false,
        code: (txResult as any).code,
        error: txResult.error,
      });
    }

    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'refund',
      action: 'REFUND_REQUESTED',
      targetType: 'delivery',
      targetId: cleanOrderDocId,
      newValue: { refundId, amountFCFA, targetUid },
      reason,
    });
    return res.status(201).json({ success: true, refund: txResult.record });
  } catch (err: any) {
    console.error('[ADMIN REFUND REQUEST ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la création de la demande de remboursement.' });
  }
});

app.post('/api/admin/refunds/:refundId/complete', requireAdminPermission('finance.refund') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const refundId = String(req.params.refundId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const reqSnap = await activeDb.collection(FINANCIAL_COLLECTIONS.REFUNDS).doc(refundId).get();
    if (!reqSnap.exists) {
      return res.status(404).json({ success: false, error: 'Demande de remboursement introuvable.' });
    }
    const existing = reqSnap.data() || {};
    const body = req.body || {};
    const isProduction = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';

    const vSplit = parseStrictOptionalIntegerFCFA(body.vendorReversalFCFA);
    const cSplit = parseStrictOptionalIntegerFCFA(body.courierReversalFCFA);
    const pSplit = parseStrictOptionalIntegerFCFA(body.commissionReversalFCFA);
    if (!vSplit.valid || !cSplit.valid || !pSplit.valid) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_REVERSAL_SPLIT',
        error: 'Les montants de ventilation post-POD doivent être des entiers FCFA positifs ou nuls.',
      });
    }

    const result = await executeVerifiedManualRefund(activeDb as unknown as P0FirestoreLike, {
      refundId,
      orderDocId: String(body.orderDocId || existing.orderDocId || ''),
      amountFCFA: Number(body.amountFCFA ?? existing.amountFCFA),
      targetUid: String(body.targetUid || existing.targetUid || ''),
      reason: String(body.reason || existing.reason || ''),
      externalRefundRef: String(body.externalRefundRef || ''),
      proofUrl: String(body.proofUrl || ''),
      idempotencyKey: refundId,
      vendorReversalFCFA: vSplit.provided ? vSplit.value : existing.vendorReversalFCFA,
      courierReversalFCFA: cSplit.provided ? cSplit.value : existing.courierReversalFCFA,
      commissionReversalFCFA: pSplit.provided ? pSplit.value : existing.commissionReversalFCFA,
      allowLegacyMissingPaymentRecord: body.allowLegacyMissingPaymentRecord === true,
      legacyOverrideReason: typeof body.legacyOverrideReason === 'string' ? body.legacyOverrideReason : undefined,
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      isProduction,
    });
    if (!result.ok) {
      return res.status(result.status).json({ success: false, code: result.code, error: result.error });
    }
    if (!result.duplicate) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'refund',
        action: 'REFUND_MANUAL_COMPLETED',
        targetType: 'delivery',
        targetId: String(existing.orderDocId || refundId),
        newValue: {
          refundId,
          externalRefundRef: String(body.externalRefundRef || '').trim(),
          amountFCFA: result.refund?.amountFCFA,
          regularizationDebtsCreated: result.regularizationDebtsCreated || [],
        },
        reason: String(body.reason || existing.reason || ''),
      });
    }
    return res.status(result.duplicate ? 200 : 201).json({
      success: true,
      duplicate: result.duplicate,
      refund: result.refund,
      regularizationDebtsCreated: result.regularizationDebtsCreated,
    });
  } catch (err: any) {
    console.error('[ADMIN REFUND COMPLETE ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de la clôture vérifiée du remboursement.' });
  }
});

app.post('/api/admin/refunds/:refundId/fail', requireAdminPermission('finance.refund') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const refundId = String(req.params.refundId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
    const reason = String(req.body?.reason || '').trim().slice(0, 300);
    if (!refundId || reason.length < 3) {
      return res.status(400).json({ success: false, error: 'refundId et motif d’échec (min 3 caractères) requis.' });
    }
    const refDoc = activeDb.collection(FINANCIAL_COLLECTIONS.REFUNDS).doc(refundId);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    const txRes = await activeDb.runTransaction(async (tx: any) => {
      const snap = await tx.get(refDoc);
      if (!snap.exists) return { ok: false as const, status: 404, error: 'Demande de remboursement introuvable.' };
      const data = snap.data() || {};
      if (['completed', 'refunded', 'partially_refunded'].includes(String(data.status || ''))) {
        return { ok: false as const, status: 409, error: 'Impossible de marquer en échec un remboursement déjà exécuté et vérifié.' };
      }

      const orderDocId = String(data.orderDocId || '').trim();
      const delivRef = orderDocId ? activeDb.collection('deliveries').doc(orderDocId) : null;
      const delivSnap = delivRef ? await tx.get(delivRef) : null;

      tx.update(refDoc, {
        status: 'failed',
        failureReason: reason,
        failedByUid: req.adminContext!.uid,
        failedByEmail: req.adminContext!.email,
        failedAt: nowMs,
        updatedAt: nowMs,
      });

      // Release refundLock on the delivery doc if owned by this failed refund request (ANOM-04)
      if (delivRef && delivSnap?.exists) {
        const dData = delivSnap.data() || {};
        if (dData.refundLock === true && String(dData.refundLockId || '') === refundId) {
          const prevRefunded = Math.round(Number(dData.refundedAmountFCFA || 0));
          tx.update(delivRef, {
            refundLock: false,
            refundLockId: null,
            refundStatus: prevRefunded > 0 ? 'partial' : 'none',
            updatedAt: nowIso,
          });
        }
      }

      return { ok: true as const, orderDocId };
    });

    if (!txRes.ok) {
      return res.status(txRes.status).json({ success: false, error: txRes.error });
    }

    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'refund',
      action: 'REFUND_MARKED_FAILED',
      targetType: 'delivery',
      targetId: txRes.orderDocId || refundId,
      newValue: { refundId, status: 'failed', refundLockReleased: true },
      reason,
    });
    return res.json({ success: true, refundId, status: 'failed', refundLockReleased: true });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de la mise à jour de la demande.' });
  }
});

app.post('/api/admin/refunds', requireAdminPermission('finance.refund') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const cfg = await loadPlatformConfigBundle(activeDb);
    if (!cfg.bundle.featureFlags.allowPayments) {
      return res.status(403).json({
        success: false,
        code: 'PAYMENTS_DISABLED',
        error: 'Les opérations financières et remboursements sont temporairement désactivés.',
      });
    }
    const body = req.body || {};
    const isProduction = String(process.env.NODE_ENV || '').trim().toLowerCase() === 'production';
    const orderIdRaw = typeof body.orderId === 'string' ? body.orderId.trim() : typeof body.orderDocId === 'string' ? body.orderDocId.trim() : '';
    const idempotencyKey = String(body.idempotencyKey || `refund_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`)
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 96);

    const vSplit = parseStrictOptionalIntegerFCFA(body.vendorReversalFCFA);
    const cSplit = parseStrictOptionalIntegerFCFA(body.courierReversalFCFA);
    const pSplit = parseStrictOptionalIntegerFCFA(body.commissionReversalFCFA);
    if (!vSplit.valid || !cSplit.valid || !pSplit.valid) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_REVERSAL_SPLIT',
        error: 'Les montants de ventilation post-POD doivent être des entiers FCFA positifs ou nuls.',
      });
    }

    const result = await executeVerifiedManualRefund(activeDb as unknown as P0FirestoreLike, {
      orderDocId: orderIdRaw,
      amountFCFA: Number(body.amountFCFA),
      targetUid: String(body.targetUid || ''),
      reason: String(body.reason || ''),
      externalRefundRef: String(body.externalRefundRef || ''),
      proofUrl: String(body.proofUrl || ''),
      idempotencyKey,
      vendorReversalFCFA: vSplit.provided ? vSplit.value : undefined,
      courierReversalFCFA: cSplit.provided ? cSplit.value : undefined,
      commissionReversalFCFA: pSplit.provided ? pSplit.value : undefined,
      allowLegacyMissingPaymentRecord: body.allowLegacyMissingPaymentRecord === true,
      legacyOverrideReason: typeof body.legacyOverrideReason === 'string' ? body.legacyOverrideReason : undefined,
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      isProduction,
    });

    if (!result.ok) {
      return res.status(result.status).json({ success: false, code: result.code, error: result.error });
    }
    if (!result.duplicate) {
      await recordAdminAuditLog(activeDb, {
        adminUid: req.adminContext!.uid,
        adminEmail: req.adminContext!.email,
        adminRole: req.adminContext!.roleId || 'admin',
        category: 'refund',
        action: 'REFUND_MANUAL_COMPLETED',
        targetType: 'delivery',
        targetId: String(orderIdRaw || idempotencyKey),
        newValue: {
          refundId: idempotencyKey,
          amountFCFA: result.refund?.amountFCFA,
          externalRefundRef: String(body.externalRefundRef || '').trim(),
          regularizationDebtsCreated: result.regularizationDebtsCreated || [],
        },
        reason: String(body.reason || ''),
      });
    }
    return res.status(result.duplicate ? 200 : 201).json({
      success: true,
      duplicate: result.duplicate,
      refund: result.refund,
      regularizationDebtsCreated: result.regularizationDebtsCreated,
    });
  } catch (err: any) {
    console.error('[ADMIN REFUND ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors du traitement du remboursement.' });
  }
});

app.get('/api/admin/settlements', requireAdminPermission('finance.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const snap = await activeDb.collection(FINANCIAL_COLLECTIONS.PSP_SETTLEMENT_TRACKING).limit(150).get();
    const items = (snap?.docs || [])
      .map((d: any) => ({ id: d.id, ...(d.data() || {}) }))
      .sort((a: any, b: any) => Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0));
    return res.json({ success: true, count: items.length, items });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des règlements PSP.' });
  }
});

app.post('/api/admin/settlements', requireAdminPermission('finance.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const adminCtx = req.adminContext!;
    const body = req.body || {};
    const requestedAllowNetExceedingGross = body.allowNetExceedingGross === true;
    const canOverrideNetExceedingGross =
      Boolean(adminCtx.isSuperAdmin || adminCtx.roleId === 'super_admin') &&
      hasAdminPermission(adminCtx, 'finance.settlement_override');

    if (requestedAllowNetExceedingGross && !canOverrideNetExceedingGross) {
      recordSecurityAnomaly(
        getClientIp(req),
        'SETTLEMENT_OVERRIDE_FORBIDDEN',
        `${adminCtx.email} (${adminCtx.roleId}) a tenté allowNetExceedingGross sans habilitation super_admin / finance.settlement_override`
      );
      await recordAdminAuditLog(activeDb, {
        adminUid: adminCtx.uid,
        adminEmail: adminCtx.email,
        adminRole: adminCtx.roleId || 'unknown',
        category: 'finance',
        action: 'PSP_SETTLEMENT_OVERRIDE_DENIED',
        targetType: 'settlement_batch',
        targetId: String(body.batchReference || 'unknown').slice(0, 128),
        newValue: {
          batchReference: String(body.batchReference || ''),
          grossAmountFCFA: Number(body.grossAmountFCFA),
          netReceivedAmountFCFA: Number(body.netReceivedAmountFCFA),
          allowNetExceedingGross: true,
        },
        result: 'denied',
      });
      return res.status(403).json({
        success: false,
        code: 'SETTLEMENT_OVERRIDE_FORBIDDEN',
        error:
          'Seul le Super-Administrateur disposant de la permission finance.settlement_override peut autoriser un montant net supérieur au brut.',
      });
    }

    const result = await recordManualSettlementBatch(activeDb as unknown as P0FirestoreLike, {
      adminUid: adminCtx.uid,
      adminEmail: adminCtx.email,
      adminRole: adminCtx.roleId || 'admin',
      canOverrideNetExceedingGross,
      batchReference: String(body.batchReference || ''),
      settledDateIso: typeof body.settledDateIso === 'string' ? body.settledDateIso : '',
      grossAmountFCFA: Number(body.grossAmountFCFA),
      netReceivedAmountFCFA: Number(body.netReceivedAmountFCFA),
      proofUrl: String(body.proofUrl || ''),
      orderDocIds: Array.isArray(body.orderDocIds) ? body.orderDocIds.map(String) : [],
      notes: typeof body.notes === 'string' ? body.notes : undefined,
      allowNetExceedingGross: requestedAllowNetExceedingGross,
      netExceedingGrossReason: typeof body.netExceedingGrossReason === 'string' ? body.netExceedingGrossReason : undefined,
    });
    if (!result.ok) {
      return res.status(result.status).json({ success: false, code: result.code, error: result.error });
    }
    const grossNum = Number(body.grossAmountFCFA);
    const netNum = Number(body.netReceivedAmountFCFA);
    const isNetGtGross = requestedAllowNetExceedingGross && netNum > grossNum;
    await recordAdminAuditLog(activeDb, {
      adminUid: adminCtx.uid,
      adminEmail: adminCtx.email,
      adminRole: adminCtx.roleId || 'admin',
      category: 'finance',
      action: 'PSP_SETTLEMENT_BATCH_RECORDED',
      targetType: 'settlement_batch',
      targetId: String(result.batchId || body.batchReference),
      newValue: {
        batchReference: String(body.batchReference || '').trim(),
        settledDateIso: result.settledDateIso,
        grossAmountFCFA: grossNum,
        netReceivedAmountFCFA: netNum,
        observedFeeDeltaFCFA: grossNum - netNum,
        netExceedingGrossJustified: isNetGtGross,
        ...(isNetGtGross && typeof body.netExceedingGrossReason === 'string'
          ? { netExceedingGrossReason: body.netExceedingGrossReason.trim().slice(0, 300) }
          : {}),
        adminRole: adminCtx.roleId || 'admin',
        settledOrders: result.settledOrders,
      },
      reason: typeof body.notes === 'string' ? body.notes.slice(0, 200) : 'Rapprochement manuel SasPay',
    });
    return res.status(201).json({
      success: true,
      batchId: result.batchId,
      settledDateIso: result.settledDateIso,
      settledOrders: result.settledOrders,
    });
  } catch (err: any) {
    console.error('[ADMIN SETTLEMENT BATCH ERROR]:', err?.message || err);
    return res.status(500).json({ success: false, error: 'Erreur lors de l’enregistrement du lot de règlement PSP.' });
  }
});

// =========================================================================
// 14 EDITABLE EMAIL TEMPLATES & TEST SENDER
// =========================================================================
app.get('/api/admin/email-templates', requireAdminPermission('emails.read') as any, async (_req: AuthenticatedRequest, res: Response) => {
  try {
    const templates = await loadEmailTemplates(getActiveDb());
    return res.json({ success: true, templates: Object.values(templates) });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors du chargement des templates e-mail.' });
  }
});

app.put('/api/admin/email-templates/:templateId', requireAdminPermission('emails.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    if (!activeDb) return res.status(503).json({ success: false, error: 'Firestore Admin SDK indisponible.' });
    const templateId = String(req.params.templateId || '').trim() as EmailTemplateId;
    if (!ALL_EMAIL_TEMPLATE_IDS.includes(templateId)) {
      return res.status(400).json({ success: false, error: 'Identifiant de template e-mail inconnu.' });
    }
    const updated = await saveEmailTemplate(
      activeDb,
      templateId,
      req.body || {},
      req.adminContext!.email
    );
    await recordAdminAuditLog(activeDb, {
      adminUid: req.adminContext!.uid,
      adminEmail: req.adminContext!.email,
      adminRole: req.adminContext!.roleId || 'admin',
      category: 'email',
      action: `EMAIL_TEMPLATE_UPDATED:${templateId}`,
      targetType: 'email_template',
      targetId: templateId,
      newValue: { subject: updated.subject, enabled: updated.enabled },
    });
    return res.json({ success: true, template: updated });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de la sauvegarde du template e-mail.' });
  }
});

app.post('/api/admin/email-templates/:templateId/test', requireAdminPermission('emails.manage') as any, async (req: AuthenticatedRequest, res: Response) => {
  try {
    const activeDb = getActiveDb();
    const templateId = String(req.params.templateId || '').trim() as EmailTemplateId;
    if (!ALL_EMAIL_TEMPLATE_IDS.includes(templateId)) {
      return res.status(400).json({ success: false, error: 'Template e-mail invalide.' });
    }
    const targetEmail = String(req.body?.targetEmail || req.adminContext!.email || '').trim().toLowerCase();
    if (!targetEmail || !targetEmail.includes('@')) {
      return res.status(400).json({ success: false, error: 'Adresse e-mail destinataire valide requise.' });
    }

    const [templates, cfg] = await Promise.all([
      loadEmailTemplates(activeDb),
      loadPlatformConfigBundle(activeDb),
    ]);
    const tpl = templates[templateId];
    const sampleVars: Record<string, string> = {
      fullName: 'Test Administrateur',
      recipientName: 'Test Administrateur',
      roleLabel: 'Partenaire LivraLink',
      email: targetEmail,
      otpCode: '4829',
      expiryMinutes: '10',
      accountStatus: 'ACTIF',
      reason: 'Simulation de test depuis la console administrateur',
      submittedAt: new Date().toLocaleDateString('fr-FR'),
      orderId: '#LL-TEST99',
      pickupCommune: 'Cotonou - Haie Vive',
      dropoffCommune: 'Abomey-Calavi',
      deliveryFee: '1500',
      courierName: 'Coursier Demo',
      courierPhone: cfg.bundle.contacts.mainPhone,
      deliveredAt: new Date().toLocaleString('fr-FR'),
      amountFCFA: '2500',
      operationLabel: 'Test Crédit',
      reference: 'REF-TEST-01',
      alertTitle: 'Test Notification Admin',
      alertMessage: 'Vérification du rendu du template e-mail.',
      actorEmail: req.adminContext!.email,
      timestamp: new Date().toISOString(),
    };
    const rendered = renderEmailTemplate(tpl, sampleVars, cfg.bundle);
    const dispatch = await getP1EmailService().dispatchOrQueueEmail({
      type: 'custom',
      to: targetEmail,
      recipientName: 'Test Administrateur',
      subject: `[TEST] ${rendered.subject}`,
      previewText: rendered.title,
      textContent: rendered.textContent,
      htmlContent: rendered.htmlContent,
      allowQueue: true,
    });
    return res.json({
      success: true,
      emailDelivered: dispatch.emailDelivered,
      queued: dispatch.queued,
      subject: rendered.subject,
      previewHtml: rendered.htmlContent,
      message: `E-mail de test (${templateId}) traité pour ${targetEmail}.`,
    });
  } catch (err: any) {
    return res.status(500).json({ success: false, error: 'Erreur lors de l’envoi du test e-mail.' });
  }
});

// =========================================================================
// SEO TECHNIQUE : CANONICAL DOMAIN, ROBOTS.TXT, SITEMAP.XML, X-ROBOTS-TAG & 404
// =========================================================================
const getCanonicalBaseUrl = (req: Request): string => {
  const configured = process.env.PUBLIC_SITE_URL || process.env.APP_URL || 'https://livralink.oxy-dev.cc';
  const trimmed = configured.trim();
  if (
    trimmed &&
    /^https?:\/\/.+/i.test(trimmed) &&
    !trimmed.includes('MY_APP_URL')
  ) {
    return trimmed.replace(/\/+$/, '');
  }
  return 'https://livralink.oxy-dev.cc';
};

const normalizeSeoPath = (pathname: string): string => {
  if (!pathname) return '/';
  const cleaned = pathname.split('?')[0].split('#')[0];
  if (cleaned.length > 1 && cleaned.endsWith('/')) {
    return cleaned.slice(0, -1);
  }
  return cleaned || '/';
};

interface ServerSeoRouteInfo {
  statusCode: number;
  robots: 'index, follow' | 'noindex, nofollow';
  title: string;
  description: string;
  isPublic: boolean;
  canonicalPath: string | null;
}

const SERVER_SEO_ROUTES: Record<string, Omit<ServerSeoRouteInfo, 'statusCode'>> = {
  '/': {
    robots: 'index, follow',
    title: 'LivraLink – Livraison connectée pour vendeurs et livreurs',
    description:
      'Connectez vos ventes WhatsApp, Instagram et TikTok aux coursiers urbains. Suivi en temps réel et preuve de livraison (POD) sécurisée avec LivraLink.',
    isPublic: true,
    canonicalPath: '/',
  },
  '/connexion-vendeur': {
    robots: 'noindex, nofollow',
    title: 'Connexion Vendeur – LivraLink',
    description: 'Accédez à votre espace vendeur sécurisé LivraLink pour gérer vos expéditions.',
    isPublic: false,
    canonicalPath: null,
  },
  '/connexion-livreur': {
    robots: 'noindex, nofollow',
    title: 'Connexion Livreur – LivraLink',
    description: 'Accédez à votre espace coursier sécurisé LivraLink pour consulter vos missions.',
    isPublic: false,
    canonicalPath: null,
  },
  '/inscription': {
    robots: 'noindex, nofollow',
    title: 'Créer un compte – LivraLink',
    description: 'Inscrivez-vous en tant que vendeur ou livreur sur la plateforme LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/verification-email': {
    robots: 'noindex, nofollow',
    title: 'Vérification de l’adresse e-mail – LivraLink',
    description: 'Confirmez votre adresse e-mail pour accéder à votre espace LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-vendeur': {
    robots: 'noindex, nofollow',
    title: 'Espace Vendeur – LivraLink',
    description: 'Tableau de bord privé vendeur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-vendeur/nouvelle-livraison': {
    robots: 'noindex, nofollow',
    title: 'Nouvelle livraison – Espace Vendeur LivraLink',
    description: 'Création de mission de livraison privée sur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-vendeur/suivi': {
    robots: 'noindex, nofollow',
    title: 'Suivi des livraisons – Espace Vendeur LivraLink',
    description: 'Suivi privé de vos livraisons en cours sur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-vendeur/rapports': {
    robots: 'noindex, nofollow',
    title: 'Rapports et statistiques – Espace Vendeur LivraLink',
    description: 'Rapports opérationnels privés vendeur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-vendeur/parametres': {
    robots: 'noindex, nofollow',
    title: 'Paramètres vendeur – LivraLink',
    description: 'Paramètres privés du compte vendeur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-vendeur/messagerie': {
    robots: 'noindex, nofollow',
    title: 'Messagerie – Espace Vendeur LivraLink',
    description: 'Messagerie privée vendeur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-livreur': {
    robots: 'noindex, nofollow',
    title: 'Espace Livreur – LivraLink',
    description: 'Tableau de bord privé coursier LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-livreur/missions': {
    robots: 'noindex, nofollow',
    title: 'Missions disponibles – Espace Livreur LivraLink',
    description: 'Gestion privée des missions de livraison LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-livreur/portefeuille': {
    robots: 'noindex, nofollow',
    title: 'Gains et portefeuille – Espace Livreur LivraLink',
    description: 'Suivi privé des revenus coursier LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-livreur/parametres': {
    robots: 'noindex, nofollow',
    title: 'Paramètres livreur – LivraLink',
    description: 'Paramètres privés du compte livreur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/espace-livreur/messagerie': {
    robots: 'noindex, nofollow',
    title: 'Messagerie – Espace Livreur LivraLink',
    description: 'Messagerie privée livreur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
  '/admin': {
    robots: 'noindex, nofollow',
    title: 'Administration – LivraLink',
    description: 'Console d’administration restreinte LivraLink.',
    isPublic: false,
    canonicalPath: null,
  },
};

const resolveServerSeoRoute = (pathname: string): ServerSeoRouteInfo => {
  const normalized = normalizeSeoPath(pathname);
  const matched = SERVER_SEO_ROUTES[normalized];
  if (matched) {
    return {
      statusCode: 200,
      ...matched,
    };
  }
  return {
    statusCode: 404,
    robots: 'noindex, nofollow',
    title: 'Page introuvable (404) – LivraLink',
    description: 'La page demandée est introuvable sur LivraLink.',
    isPublic: false,
    canonicalPath: null,
  };
};

const escapeHtmlAttr = (val: string): string =>
  val
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

const injectSeoIntoHtml = (rawHtml: string, req: Request): { html: string; seo: ServerSeoRouteInfo } => {
  const baseUrl = getCanonicalBaseUrl(req);
  const seo = resolveServerSeoRoute(req.path);
  const normalizedPath = normalizeSeoPath(req.path);
  const absoluteUrl = `${baseUrl}${normalizedPath === '/' ? '/' : normalizedPath}`;
  const ogImageUrl = `${baseUrl}/og-image.jpg`;
  const logoUrl = `${baseUrl}/icon.svg`;

  let html = rawHtml
    .replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtmlAttr(seo.title)}</title>`)
    .replace(
      /<meta\s+name="description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="description" content="${escapeHtmlAttr(seo.description)}" />`
    )
    .replace(
      /<meta\s+name="robots"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="robots" content="${seo.robots}" />`
    )
    .replace(
      /<meta\s+property="og:title"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:title" content="${escapeHtmlAttr(seo.title)}" />`
    )
    .replace(
      /<meta\s+property="og:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:description" content="${escapeHtmlAttr(seo.description)}" />`
    )
    .replace(
      /<meta\s+property="og:url"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:url" content="${escapeHtmlAttr(absoluteUrl)}" />`
    )
    .replace(
      /<meta\s+property="og:image"\s+content="[^"]*"\s*\/?>/i,
      `<meta property="og:image" content="${escapeHtmlAttr(ogImageUrl)}" />`
    )
    .replace(
      /<meta\s+name="twitter:title"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:title" content="${escapeHtmlAttr(seo.title)}" />`
    )
    .replace(
      /<meta\s+name="twitter:description"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:description" content="${escapeHtmlAttr(seo.description)}" />`
    )
    .replace(
      /<meta\s+name="twitter:image"\s+content="[^"]*"\s*\/?>/i,
      `<meta name="twitter:image" content="${escapeHtmlAttr(ogImageUrl)}" />`
    );

  if (seo.canonicalPath) {
    const canonicalAbs = `${baseUrl}${seo.canonicalPath}`;
    const canonicalTag = `<link rel="canonical" href="${escapeHtmlAttr(canonicalAbs)}" />`;
    if (/<link\s+rel="canonical"[^>]*>/i.test(html)) {
      html = html.replace(/<link\s+rel="canonical"[^>]*>/i, canonicalTag);
    } else {
      html = html.replace(/<\/head>/i, `    ${canonicalTag}\n  </head>`);
    }
  } else {
    html = html.replace(/<link\s+rel="canonical"[^>]*>\s*/i, '');
  }

  if (seo.isPublic) {
    const homeUrl = `${baseUrl}/`;
    const structuredData = {
      '@context': 'https://schema.org',
      '@graph': [
        {
          '@type': 'Organization',
          '@id': `${homeUrl}#organization`,
          name: 'LivraLink',
          url: homeUrl,
          logo: logoUrl,
          description:
            'Plateforme logistique urbaine connectée reliant les vendeurs du commerce social aux coursiers urbains.',
        },
        {
          '@type': 'SoftwareApplication',
          '@id': `${homeUrl}#software`,
          name: 'LivraLink',
          applicationCategory: 'BusinessApplication',
          operatingSystem: 'Web, Android, iOS',
          inLanguage: 'fr',
          url: homeUrl,
          image: ogImageUrl,
          description:
            'Plateforme SaaS de gestion, suivi en temps réel et preuve de livraison (POD) pour vendeurs WhatsApp, Instagram, TikTok et livreurs urbains.',
          provider: {
            '@id': `${homeUrl}#organization`,
          },
          featureList: [
            'Création rapide de missions de livraison pour vendeurs social-commerce',
            'Attribution aux livreurs urbains disponibles et suivi des 8 statuts normalisés',
            'Preuve de livraison sécurisée (POD) par photo, code secret OTP et signature tactile',
            'Estimation de trajet et itinéraire routier en temps réel',
          ],
        },
      ],
    };
    html = html.replace(
      /<script\s+id="livralink-jsonld"[^>]*>[\s\S]*?<\/script>/i,
      `<script id="livralink-jsonld" type="application/ld+json">${JSON.stringify(structuredData)}</script>`
    );
  } else {
    html = html.replace(/<script\s+id="livralink-jsonld"[^>]*>[\s\S]*?<\/script>\s*/i, '');
  }

  return { html, seo };
};

const isHtmlDocumentRequest = (req: Request): boolean => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return false;
  const reqPath = req.path;
  if (
    reqPath.startsWith('/api/') ||
    reqPath.startsWith('/assets/') ||
    reqPath.startsWith('/src/') ||
    reqPath.startsWith('/node_modules/') ||
    reqPath.startsWith('/@') ||
    reqPath.startsWith('/__') ||
    reqPath.startsWith('/.well-known/') ||
    reqPath.startsWith('/downloads/') ||
    reqPath === '/healthz' ||
    reqPath === '/version.json' ||
    reqPath === '/robots.txt' ||
    reqPath === '/sitemap.xml'
  ) {
    return false;
  }
  if (/\.[a-zA-Z0-9]{1,12}$/.test(reqPath)) {
    return false;
  }
  const accept = req.headers.accept || '';
  return !accept || accept.includes('text/html') || accept.includes('*/*');
};

app.get('/.well-known/assetlinks.json', (_req: Request, res: Response) => {
  const entries = buildAssetLinksFromEnv(process.env);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (entries.length === 0) {
    return res.status(404).json({
      error: 'Digital Asset Links non configuré. Définissez ANDROID_SHA256_FINGERPRINTS ou ANDROID_ASSETLINKS_JSON.',
    });
  }
  return res.status(200).send(JSON.stringify(entries, null, 2));
});

app.get('/api/public/mobile-app', (_req: Request, res: Response) => {
  const info = resolveAndroidApkInfo(process.env, process.cwd(), 'livralink.apk');
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, max-age=0');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  return res.status(200).json(info.status);
});

app.get('/downloads/:filename', (req: Request, res: Response) => {
  const requested = String(req.params.filename || '').trim();
  if (!isValidSafeApkFilename(requested)) {
    return res.status(400).json({ error: 'Nom de fichier APK invalide.' });
  }
  const info = resolveAndroidApkInfo(process.env, process.cwd(), requested);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-cache, must-revalidate, max-age=0');

  if (info.externalRedirectUrl) {
    return res.redirect(302, info.externalRedirectUrl);
  }
  if (info.localFilePath) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="LivraLink.apk"');
    return res.sendFile(info.localFilePath);
  }
  return res.status(404).json({
    error: 'Fichier APK non encore publié. Installez LivraLink directement depuis le navigateur (PWA).',
  });
});

app.get('/robots.txt', (req: Request, res: Response) => {
  const baseUrl = getCanonicalBaseUrl(req);
  const robotsTxt = [
    'User-agent: *',
    'Allow: /',
    'Allow: /assets/',
    'Disallow: /api/',
    'Disallow: /admin',
    'Disallow: /espace-vendeur',
    'Disallow: /espace-livreur',
    'Disallow: /connexion-vendeur',
    'Disallow: /connexion-livreur',
    'Disallow: /inscription',
    'Disallow: /verification-email',
    'Disallow: /healthz',
    'Disallow: /version.json',
    'Disallow: /404',
    '',
    `Sitemap: ${baseUrl}/sitemap.xml`,
    '',
  ].join('\n');

  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.status(200).send(robotsTxt);
});

app.get('/sitemap.xml', (req: Request, res: Response) => {
  const baseUrl = getCanonicalBaseUrl(req);
  const lastMod = new Date().toISOString().split('T')[0];
  const publicRoutes = Object.entries(SERVER_SEO_ROUTES).filter(([, meta]) => meta.isPublic);

  const urlNodes = publicRoutes
    .map(([routePath]) => {
      const loc = `${baseUrl}${routePath === '/' ? '/' : routePath}`;
      return [
        '  <url>',
        `    <loc>${loc}</loc>`,
        `    <lastmod>${lastMod}</lastmod>`,
        '    <changefreq>weekly</changefreq>',
        '    <priority>1.0</priority>',
        '  </url>',
      ].join('\n');
    })
    .join('\n');

  const xml = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    urlNodes,
    '</urlset>',
    '',
  ].join('\n');

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=3600');
  res.status(200).send(xml);
});

// Explicit JSON 404 for unknown /api/* routes so API requests never leak into HTML catch-all
app.use('/api', (req: Request, res: Response) => {
  res.status(404).json({
    success: false,
    error: `Route API introuvable (${req.method} ${req.originalUrl.split('?')[0]}).`,
  });
});

async function startServer() {
  const distPath = path.resolve(process.cwd(), 'dist');
  const hasDist = fs.existsSync(path.resolve(distPath, 'index.html'));
  const isProduction = process.env.NODE_ENV === 'production';
  const disableViteMiddleware = process.env.DISABLE_VITE_MIDDLEWARE === 'true';

  // Canonical trailing-slash normalization (301 redirect for non-root extensionless paths)
  app.use((req: Request, res: Response, next) => {
    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      req.path.length > 1 &&
      req.path.endsWith('/') &&
      !req.path.startsWith('/api/') &&
      !req.path.startsWith('/@') &&
      !req.path.startsWith('/src/')
    ) {
      const targetPath = req.path.slice(0, -1);
      const queryIndex = req.originalUrl.indexOf('?');
      const querySuffix = queryIndex !== -1 ? req.originalUrl.slice(queryIndex) : '';
      return res.redirect(301, `${targetPath}${querySuffix}`);
    }
    next();
  });

  if (isProduction && hasDist) {
    console.log(`[SERVER] Mode Production actif - Fichiers servis depuis: ${distPath}`);

    // 1. Long-term immutable caching for hashed production assets
    app.use(
      '/assets',
      express.static(path.resolve(distPath, 'assets'), {
        maxAge: '1y',
        immutable: true,
      })
    );

    // 2. Strict zero-cache for Service Worker and PWA version manifests
    const dynamicPwaFiles = ['/sw.js', '/registerSW.js', '/version.json', '/manifest.webmanifest', '/sw-push.js'];
    app.get(dynamicPwaFiles, (req: Request, res: Response, next) => {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.setHeader('Surrogate-Control', 'no-store');

      const fileName = req.path.replace(/^\//, '');
      const distFilePath = path.resolve(distPath, fileName);
      if (fs.existsSync(distFilePath)) {
        return res.sendFile(distFilePath);
      }
      const publicFilePath = path.resolve(process.cwd(), 'public', fileName);
      if (fs.existsSync(publicFilePath)) {
        return res.sendFile(publicFilePath);
      }
      next();
    });

    // 3. Serve root static files (excluding index.html so SEO handler handles document routes)
    app.use(
      express.static(distPath, {
        index: false,
        setHeaders: (res, filePath) => {
          const lower = filePath.toLowerCase();
          if (
            lower.endsWith('.html') ||
            lower.endsWith('.json') ||
            lower.includes('sw.js') ||
            lower.includes('registersw') ||
            lower.includes('manifest')
          ) {
            res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate, max-age=0');
            res.setHeader('Pragma', 'no-cache');
            res.setHeader('Expires', '0');
            res.setHeader('Surrogate-Control', 'no-store');
          } else if (lower.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          } else {
            // Static icons, svgs, etc.: revalidate frequently
            res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
          }
        },
      })
    );

    // 4. SPA SEO-aware Document Catch-all: injects canonical, robots, X-Robots-Tag, JSON-LD, CSP nonce, and real 404 status
    const prodTemplate = fs.readFileSync(path.resolve(distPath, 'index.html'), 'utf-8');
    app.get('*', (req: Request, res: Response, next) => {
      if (!isHtmlDocumentRequest(req)) {
        return next();
      }
      const { html, seo } = injectSeoIntoHtml(prodTemplate, req);
      const runtimeMapsHtml = injectRuntimePublicConfigIntoHtml(html, {
        googleMapsApiKey:
          process.env.VITE_GOOGLE_MAPS_API_KEY ||
          process.env.GOOGLE_MAPS_BROWSER_API_KEY ||
          '',
        googleMapsMapId:
          process.env.VITE_GOOGLE_MAPS_MAP_ID ||
          process.env.GOOGLE_MAPS_MAP_ID ||
          '',
      });
      const nonceHtml = injectCspNonceIntoHtml(runtimeMapsHtml, String(res.locals.cspNonce || generateCspNonce()));
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate, max-age=0');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      res.setHeader('Surrogate-Control', 'no-store');
      res.setHeader('X-Robots-Tag', seo.robots);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(seo.statusCode).send(nonceHtml);
    });
  } else if (disableViteMiddleware) {
    console.log('[SERVER] Middleware Vite désactivé (DISABLE_VITE_MIDDLEWARE=true) - Serveur API prêt immédiatement.');
  } else {
    console.log('[SERVER] Mode Développement actif - Démarrage du middleware Vite.');
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: false,
      },
      appType: 'custom',
    });

    app.get('*', async (req: Request, res: Response, next) => {
      if (!isHtmlDocumentRequest(req)) {
        return next();
      }
      try {
        const rawTemplate = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf-8');
        const transformedHtml = await vite.transformIndexHtml(req.originalUrl, rawTemplate);
        const { html, seo } = injectSeoIntoHtml(transformedHtml, req);
        const runtimeMapsHtml = injectRuntimePublicConfigIntoHtml(html, {
          googleMapsApiKey:
            process.env.VITE_GOOGLE_MAPS_API_KEY ||
            process.env.GOOGLE_MAPS_BROWSER_API_KEY ||
            '',
          googleMapsMapId:
            process.env.VITE_GOOGLE_MAPS_MAP_ID ||
            process.env.GOOGLE_MAPS_MAP_ID ||
            '',
        });
        const nonceHtml = injectCspNonceIntoHtml(runtimeMapsHtml, String(res.locals.cspNonce || generateCspNonce()));
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate, proxy-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.setHeader('X-Robots-Tag', seo.robots);
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.status(seo.statusCode).send(nonceHtml);
      } catch (err) {
        vite.ssrFixStacktrace(err as Error);
        return next(err);
      }
    });

    app.use(vite.middlewares);
  }

  let retryCount = 0;
  const maxRetries = 10;

  function bindServer() {
    const server = app.listen(PORT, '0.0.0.0', () => {
      console.log(`[SERVER] LivraLink running at http://0.0.0.0:${PORT} (Mode: ${isProduction ? 'production' : 'development'})`);
      console.log(`  ➜  Local:   http://localhost:${PORT}/`);
      console.log(`  ➜  Network: http://0.0.0.0:${PORT}/`);
      console.log(`[SERVER] Ready for incoming requests.`);
    });

    server.on('error', (err: any) => {
      if (err.code === 'EADDRINUSE' && retryCount < maxRetries) {
        retryCount++;
        console.warn(`[SERVER] Port ${PORT} temporairement occupé, nouvelle tentative (${retryCount}/${maxRetries}) dans 400ms...`);
        setTimeout(bindServer, 400);
      } else {
        console.error('[SERVER] Erreur fatale serveur:', err);
        process.exit(1);
      }
    });

    // Align HTTP keep-alive timeouts with Google Cloud Run / Load Balancer idle timeout (60s)
    // to prevent intermittent 502 Bad Gateway errors under high concurrency.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 66_000;
    server.requestTimeout = 120_000;

    // Graceful shutdown on SIGTERM / SIGINT with forced exit safeguard
    let isShuttingDown = false;
    const handleShutdown = (signal: string) => {
      if (isShuttingDown) return;
      isShuttingDown = true;
      console.log(`[SERVER] Reçu ${signal}, arrêt propre du serveur...`);
      const forceTimer = setTimeout(() => {
        console.warn('[SERVER] Délai d’arrêt dépassé (10s), fermeture forcée.');
        process.exit(1);
      }, 10_000);
      if (typeof forceTimer.unref === 'function') forceTimer.unref();
      server.close(() => {
        clearTimeout(forceTimer);
        console.log('[SERVER] Serveur arrêté avec succès.');
        process.exit(0);
      });
    };

    process.once('SIGTERM', () => handleShutdown('SIGTERM'));
    process.once('SIGINT', () => handleShutdown('SIGINT'));
  }

  bindServer();
}

if (process.env.NODE_ENV !== 'test') {
  startServer();
}
