/**
 * LivraLink — Réconciliation & Gel Additif des Anciens Portefeuilles (`walletBalanceFCFA`)
 * ---------------------------------------------------------------------------------------
 * Base Firestore ciblée : ai-studio-livralink-f9d2844b-bf6d-492f-9504-2721bd1820b6
 *
 * GARANTIES DE SÉCURITÉ (Lot P0-E) :
 * - Mode `--dry-run` PAR DÉFAUT (aucune écriture Firestore, lecture seule stricte).
 * - Mode `--apply` explicitement requis pour exécuter le gel additif et réversible.
 * - NE TRANSFORME JAMAIS automatiquement `walletBalanceFCFA` en solde vendeur ou livreur retirable.
 * - NE SUPPRIME JAMAIS `walletBalanceFCFA` ni aucune écriture dans `wallet_transactions`.
 * - Crée un instantané local JSON + rapport de réconciliation avant toute écriture `--apply`.
 * - Toute divergence de réconciliation produit un statut `manual_review_required`.
 *
 * Usage :
 *   npx tsx scripts/reconcile-legacy-wallets.ts --help
 *   npx tsx scripts/reconcile-legacy-wallets.ts --dry-run
 *   npx tsx scripts/reconcile-legacy-wallets.ts --apply
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applicationDefault, cert, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';

const NAMED_DATABASE_ID = 'ai-studio-livralink-f9d2844b-bf6d-492f-9504-2721bd1820b6';

export type LegacyClassificationCategory =
  | 'confirmed_electronic_vendor'
  | 'confirmed_electronic_courier'
  | 'cash_option1_non_withdrawable'
  | 'ambiguous_or_unreconciled';

export interface LegacyTransactionInput {
  id: string;
  uid: string;
  type?: string;
  direction?: 'credit' | 'debit' | string;
  amountFCFA?: number;
  amount?: number;
  status?: string;
  orderId?: string;
  orderDocId?: string;
  customerPaymentMode?: string;
  paymentStatus?: string;
  note?: string;
  createdAt?: number;
  providerReference?: string;
}

export interface LegacyOrderInput {
  id: string;
  orderId?: string;
  customerPaymentMode?: string;
  paymentStatus?: string;
  merchantId?: string;
  vendorId?: string;
  courierId?: string;
  itemValueCOD?: number;
  deliveryFee?: number;
  courierNetEarningFCFA?: number;
  status?: string;
}

export interface LegacyCategorySummary {
  category: LegacyClassificationCategory;
  count: number;
  grossCreditFCFA: number;
  grossDebitFCFA: number;
  netFCFA: number;
  transactionIds: string[];
}

export interface LegacyUserReconciliationReport {
  uid: string;
  role: string;
  email: string;
  legacyWalletBalanceFCFA: number;
  existingVendorBalanceFCFA: number;
  existingCourierBalanceFCFA: number;
  alreadyFrozen: boolean;
  ledgerComputedNetFCFA: number;
  discrepancyFCFA: number;
  reconciliationStatus: 'matched' | 'discrepancy_manual_review' | 'empty';
  categories: Record<LegacyClassificationCategory, LegacyCategorySummary>;
  plannedAction: 'freeze_only_no_transfer' | 'already_frozen_skip' | 'no_legacy_balance';
  warnings: string[];
}

export interface GlobalReconciliationSummary {
  databaseId: string;
  mode: 'dry-run' | 'apply';
  generatedAt: string;
  usersScanned: number;
  usersWithLegacyBalance: number;
  usersAlreadyFrozen: number;
  usersWithDiscrepancy: number;
  totalLegacyBalanceFCFA: number;
  totalsByCategory: Record<LegacyClassificationCategory, number>;
  reports: LegacyUserReconciliationReport[];
  appliedCount: number;
  backupFile?: string;
  reportFile?: string;
}

function emptyCategorySummary(category: LegacyClassificationCategory): LegacyCategorySummary {
  return {
    category,
    count: 0,
    grossCreditFCFA: 0,
    grossDebitFCFA: 0,
    netFCFA: 0,
    transactionIds: [],
  };
}

function safeInt(val: unknown): number {
  const n = Number(val ?? 0);
  if (!Number.isFinite(n)) return 0;
  return Math.trunc(n);
}

/**
 * Classifie les écritures historiques d'un utilisateur dans les 4 catégories
 * obligatoires sans jamais convertir ni créditer un solde retirable.
 * Fonction pure exportable et testable unitairement.
 */
export function classifyLegacyWalletTransactions(params: {
  uid: string;
  role?: string;
  email?: string;
  storedWalletBalanceFCFA: number;
  existingVendorBalanceFCFA?: number;
  existingCourierBalanceFCFA?: number;
  legacyWalletFrozen?: boolean;
  transactions: LegacyTransactionInput[];
  ordersById?: Map<string, LegacyOrderInput>;
}): LegacyUserReconciliationReport {
  const categories: Record<LegacyClassificationCategory, LegacyCategorySummary> = {
    confirmed_electronic_vendor: emptyCategorySummary('confirmed_electronic_vendor'),
    confirmed_electronic_courier: emptyCategorySummary('confirmed_electronic_courier'),
    cash_option1_non_withdrawable: emptyCategorySummary('cash_option1_non_withdrawable'),
    ambiguous_or_unreconciled: emptyCategorySummary('ambiguous_or_unreconciled'),
  };

  const warnings: string[] = [];
  const ordersById = params.ordersById || new Map<string, LegacyOrderInput>();
  const legacyBal = safeInt(params.storedWalletBalanceFCFA);

  let ledgerComputedNetFCFA = 0;

  for (const tx of params.transactions) {
    const status = String(tx.status || 'committed').toLowerCase();
    // Les tentatives échouées/rejetées/en attente ne doivent pas gonfler le net calculé.
    const countsInNet = status === 'committed' || status === 'completed' || status === 'settled' || status === 'paid';
    const rawAmt = safeInt(tx.amountFCFA ?? tx.amount ?? 0);
    const absAmt = Math.abs(rawAmt);
    const typeLower = String(tx.type || '').toLowerCase();
    const noteLower = String(tx.note || '').toLowerCase();

    let direction: 'credit' | 'debit' = 'credit';
    if (tx.direction === 'debit' || tx.direction === 'credit') {
      direction = tx.direction;
    } else if (
      rawAmt < 0 ||
      typeLower.includes('payout') ||
      typeLower.includes('withdraw') ||
      typeLower.includes('debit') ||
      typeLower.includes('retrait')
    ) {
      direction = 'debit';
    }
    if (typeLower.includes('reversal_credit')) {
      direction = 'credit';
    }

    const signed = direction === 'credit' ? absAmt : -absAmt;
    if (countsInNet) {
      ledgerComputedNetFCFA += signed;
    }

    const orderLookupKey =
      (typeof tx.orderDocId === 'string' && tx.orderDocId.trim()) ||
      (typeof tx.orderId === 'string' && tx.orderId.trim()) ||
      '';
    const linkedOrder =
      (tx.orderDocId && ordersById.get(tx.orderDocId)) ||
      (tx.orderId && (ordersById.get(tx.orderId) || Array.from(ordersById.values()).find((o) => o.orderId === tx.orderId))) ||
      undefined;
    const isSimulatedRef = /^SIM_LLP_/i.test(String(tx.providerReference || ''));
    const isDeletedOrder = Boolean(orderLookupKey && !linkedOrder);

    const effectiveMode = String(tx.customerPaymentMode || linkedOrder?.customerPaymentMode || '').toLowerCase();
    const effectivePayStatus = String(tx.paymentStatus || linkedOrder?.paymentStatus || '').toLowerCase();
    const orderMerchantId = String(linkedOrder?.merchantId || linkedOrder?.vendorId || '').trim();

    let category: LegacyClassificationCategory = 'ambiguous_or_unreconciled';

    if (isSimulatedRef) {
      category = 'ambiguous_or_unreconciled';
      warnings.push(`tx:${tx.id} référence simulée détectée (${tx.providerReference})`);
    } else if (isDeletedOrder) {
      category = 'ambiguous_or_unreconciled';
      warnings.push(`tx:${tx.id} commande liée introuvable/supprimée (${orderLookupKey})`);
    } else if (!countsInNet) {
      category = 'ambiguous_or_unreconciled';
      warnings.push(`tx:${tx.id} statut non final (${status})`);
    } else if (
      effectiveMode === 'cash_on_delivery' ||
      noteLower.includes('cash') ||
      noteLower.includes('espèces') ||
      noteLower.includes('main à main') ||
      noteLower.includes('option 1')
    ) {
      category = 'cash_option1_non_withdrawable';
    } else if (
      effectiveMode === 'full_online' &&
      effectivePayStatus === 'paid' &&
      (typeLower.includes('vendor') || (orderMerchantId && orderMerchantId === params.uid))
    ) {
      category = 'confirmed_electronic_vendor';
    } else if (
      (effectiveMode === 'delivery_fee_online' || effectiveMode === 'full_online') &&
      effectivePayStatus === 'paid' &&
      (typeLower.includes('pod') ||
        typeLower.includes('courier') ||
        typeLower.includes('delivery_earning') ||
        (linkedOrder?.courierId && linkedOrder.courierId === params.uid && !typeLower.includes('vendor')))
    ) {
      category = 'confirmed_electronic_courier';
    } else {
      category = 'ambiguous_or_unreconciled';
    }

    const bucket = categories[category];
    bucket.count += 1;
    if (countsInNet) {
      if (direction === 'credit') {
        bucket.grossCreditFCFA += absAmt;
      } else {
        bucket.grossDebitFCFA += absAmt;
      }
      bucket.netFCFA += signed;
    }
    bucket.transactionIds.push(tx.id);
  }

  const discrepancyFCFA = legacyBal - ledgerComputedNetFCFA;
  let reconciliationStatus: LegacyUserReconciliationReport['reconciliationStatus'] = 'empty';
  if (legacyBal !== 0 || params.transactions.length > 0) {
    reconciliationStatus = discrepancyFCFA === 0 ? 'matched' : 'discrepancy_manual_review';
  }
  if (discrepancyFCFA !== 0) {
    warnings.push(
      `Écart détecté : walletBalanceFCFA=${legacyBal} vs net journal=${ledgerComputedNetFCFA} (diff=${discrepancyFCFA} FCFA)`
    );
  }
  if (categories.cash_option1_non_withdrawable.netFCFA > 0) {
    warnings.push(
      `Présence d'encaissements espèces Option 1 non retirables (${categories.cash_option1_non_withdrawable.netFCFA} FCFA).`
    );
  }
  if (categories.ambiguous_or_unreconciled.count > 0) {
    warnings.push(
      `${categories.ambiguous_or_unreconciled.count} écriture(s) ambiguë(s) ou non réconciliée(s) nécessitant une revue manuelle.`
    );
  }

  let plannedAction: LegacyUserReconciliationReport['plannedAction'] = 'no_legacy_balance';
  if (params.legacyWalletFrozen) {
    plannedAction = 'already_frozen_skip';
  } else if (legacyBal !== 0 || params.transactions.length > 0) {
    plannedAction = 'freeze_only_no_transfer';
  }

  return {
    uid: params.uid,
    role: String(params.role || 'unknown'),
    email: String(params.email || ''),
    legacyWalletBalanceFCFA: legacyBal,
    existingVendorBalanceFCFA: safeInt(params.existingVendorBalanceFCFA),
    existingCourierBalanceFCFA: safeInt(params.existingCourierBalanceFCFA),
    alreadyFrozen: Boolean(params.legacyWalletFrozen),
    ledgerComputedNetFCFA,
    discrepancyFCFA,
    reconciliationStatus,
    categories,
    plannedAction,
    warnings,
  };
}

function loadDatabaseConfig(rootDir: string): { projectId: string; databaseId: string } {
  const cfgPath = path.join(rootDir, 'firebase-applet-config.json');
  if (fs.existsSync(cfgPath)) {
    const raw = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    return {
      projectId: raw.projectId || process.env.VITE_FIREBASE_PROJECT_ID || 'gen-lang-client-0654978401',
      databaseId: raw.firestoreDatabaseId || process.env.FIREBASE_DATABASE_ID || NAMED_DATABASE_ID,
    };
  }
  return {
    projectId: process.env.VITE_FIREBASE_PROJECT_ID || 'gen-lang-client-0654978401',
    databaseId: process.env.FIREBASE_DATABASE_ID || NAMED_DATABASE_ID,
  };
}

function initAdminFirestore(projectId: string, databaseId: string) {
  if (!getApps().length) {
    const saRaw = process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
    if (saRaw) {
      initializeApp({ credential: cert(JSON.parse(saRaw)), projectId });
    } else {
      initializeApp({ credential: applicationDefault(), projectId });
    }
  }
  return getFirestore(getApps()[0], databaseId);
}

function printHelp() {
  console.log(`
LivraLink — Réconciliation & Gel Additif des Anciens Portefeuilles (Lot P0-E)

Base cible : ${NAMED_DATABASE_ID}

Options :
  --dry-run   (Par défaut) Audit et rapport JSON en lecture seule, ZÉRO écriture Firestore.
  --apply     Gèle walletBalanceFCFA -> legacyWalletBalanceFCFA + archive (réversible, sans transfert).
  --help      Affiche cette aide.

IMPORTANT : Aucun montant n'est jamais transféré vers vendorWalletBalanceFCFA ou courierWalletBalanceFCFA.
`);
}

async function runCli() {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    printHelp();
    process.exit(0);
  }

  const __filename = fileURLToPath(import.meta.url);
  const __dirname = path.dirname(__filename);
  const rootDir = path.resolve(__dirname, '..');

  const isApply = args.includes('--apply');
  const mode: 'dry-run' | 'apply' = isApply ? 'apply' : 'dry-run';
  const { projectId, databaseId } = loadDatabaseConfig(rootDir);

  console.log(`[Legacy Reconciliation] Mode=${mode.toUpperCase()} | Project=${projectId} | DB=${databaseId}`);

  const db = initAdminFirestore(projectId, databaseId);

  const [usersSnap, txSnap, deliveriesSnap] = await Promise.all([
    db.collection('users').get(),
    db.collection('wallet_transactions').get(),
    db.collection('deliveries').get(),
  ]);

  const txByUid = new Map<string, LegacyTransactionInput[]>();
  for (const d of txSnap.docs) {
    const data = d.data() || {};
    const uid = String(data.uid || data.userId || '').trim();
    if (!uid) continue;
    const list = txByUid.get(uid) || [];
    list.push({ id: d.id, uid, ...data });
    txByUid.set(uid, list);
  }

  const ordersById = new Map<string, LegacyOrderInput>();
  for (const d of deliveriesSnap.docs) {
    const data = d.data() || {};
    ordersById.set(d.id, { id: d.id, ...data });
  }

  const reports: LegacyUserReconciliationReport[] = [];
  const totalsByCategory: Record<LegacyClassificationCategory, number> = {
    confirmed_electronic_vendor: 0,
    confirmed_electronic_courier: 0,
    cash_option1_non_withdrawable: 0,
    ambiguous_or_unreconciled: 0,
  };

  let usersWithLegacyBalance = 0;
  let usersAlreadyFrozen = 0;
  let usersWithDiscrepancy = 0;
  let totalLegacyBalanceFCFA = 0;

  for (const u of usersSnap.docs) {
    const d = u.data() || {};
    const stored = safeInt(d.walletBalanceFCFA ?? 0);
    const txs = txByUid.get(u.id) || [];
    if (stored === 0 && txs.length === 0 && !d.legacyWalletFrozen) continue;

    const report = classifyLegacyWalletTransactions({
      uid: u.id,
      role: d.role,
      email: d.email,
      storedWalletBalanceFCFA: stored,
      existingVendorBalanceFCFA: safeInt(d.vendorWalletBalanceFCFA ?? 0),
      existingCourierBalanceFCFA: safeInt(d.courierWalletBalanceFCFA ?? 0),
      legacyWalletFrozen: Boolean(d.legacyWalletFrozen),
      transactions: txs,
      ordersById,
    });
    reports.push(report);

    if (stored !== 0) {
      usersWithLegacyBalance += 1;
      totalLegacyBalanceFCFA += stored;
    }
    if (report.alreadyFrozen) usersAlreadyFrozen += 1;
    if (report.reconciliationStatus === 'discrepancy_manual_review') usersWithDiscrepancy += 1;

    totalsByCategory.confirmed_electronic_vendor += report.categories.confirmed_electronic_vendor.netFCFA;
    totalsByCategory.confirmed_electronic_courier += report.categories.confirmed_electronic_courier.netFCFA;
    totalsByCategory.cash_option1_non_withdrawable += report.categories.cash_option1_non_withdrawable.netFCFA;
    totalsByCategory.ambiguous_or_unreconciled += report.categories.ambiguous_or_unreconciled.netFCFA;
  }

  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = path.join(rootDir, 'reports');
  fs.mkdirSync(outDir, { recursive: true });
  const reportFile = path.join(outDir, `legacy-wallet-reconciliation-${timestamp}.json`);

  const summary: GlobalReconciliationSummary = {
    databaseId,
    mode,
    generatedAt: new Date().toISOString(),
    usersScanned: usersSnap.size,
    usersWithLegacyBalance,
    usersAlreadyFrozen,
    usersWithDiscrepancy,
    totalLegacyBalanceFCFA,
    totalsByCategory,
    reports,
    appliedCount: 0,
    reportFile,
  };

  if (mode === 'apply') {
    const existingArchivesSnap = await db.collection('legacy_wallet_archives').get().catch(() => ({ docs: [] as any[] }));
    const existingArchivesByUid = new Map<string, Record<string, any>>();
    for (const adoc of existingArchivesSnap.docs || []) {
      existingArchivesByUid.set(adoc.id, adoc.data() || {});
    }
    const rawUserByUid = new Map<string, Record<string, any>>();
    for (const udoc of usersSnap.docs) {
      rawUserByUid.set(udoc.id, udoc.data() || {});
    }

    const backupFile = path.join(outDir, `legacy-wallet-backup-before-freeze-${timestamp}.json`);
    const backupPayload = reports.map((r) => {
      const uRaw = rawUserByUid.get(r.uid) || {};
      return {
        uid: r.uid,
        before: {
          walletBalanceFCFA: r.legacyWalletBalanceFCFA,
          legacyWalletBalanceFCFA: uRaw.legacyWalletBalanceFCFA ?? null,
          legacyWalletFrozen: Boolean(uRaw.legacyWalletFrozen),
          legacyWalletFrozenAt: uRaw.legacyWalletFrozenAt ?? null,
          legacyWalletReconciliationStatus: uRaw.legacyWalletReconciliationStatus ?? null,
          vendorWalletBalanceFCFA: uRaw.vendorWalletBalanceFCFA ?? null,
          courierWalletBalanceFCFA: uRaw.courierWalletBalanceFCFA ?? null,
        },
        existingArchive: existingArchivesByUid.get(r.uid) ?? null,
      };
    });
    fs.writeFileSync(backupFile, JSON.stringify(backupPayload, null, 2), 'utf8');
    summary.backupFile = backupFile;

    const now = Date.now();
    const batchSize = 150;
    const toFreeze = reports.filter((r) => r.plannedAction === 'freeze_only_no_transfer');
    for (let i = 0; i < toFreeze.length; i += batchSize) {
      const chunk = toFreeze.slice(i, i + batchSize);
      const batch = db.batch();
      for (const r of chunk) {
        const userRef = db.collection('users').doc(r.uid);
        const archiveRef = db.collection('legacy_wallet_archives').doc(r.uid);
        // Additif et réversible : aucun champ existant n'est supprimé ni converti.
        batch.set(
          userRef,
          {
            legacyWalletBalanceFCFA: r.legacyWalletBalanceFCFA,
            legacyWalletFrozen: true,
            legacyWalletFrozenAt: now,
            legacyWalletReconciliationStatus: r.reconciliationStatus,
            updatedAt: now,
          },
          { merge: true }
        );
        batch.set(archiveRef, {
          uid: r.uid,
          role: r.role,
          email: r.email,
          frozenWalletBalanceFCFA: r.legacyWalletBalanceFCFA,
          ledgerComputedNetFCFA: r.ledgerComputedNetFCFA,
          discrepancyFCFA: r.discrepancyFCFA,
          reconciliationStatus: r.reconciliationStatus,
          categories: r.categories,
          warnings: r.warnings,
          frozenAt: now,
          frozenAtIso: new Date(now).toISOString(),
          autoTransferredToWithdrawable: false,
          sourceScript: 'scripts/reconcile-legacy-wallets.ts',
        });
        summary.appliedCount += 1;
      }
      await batch.commit();
    }
  }

  fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`[Legacy Reconciliation] Terminé. Rapport écrit dans : ${reportFile}`);
  console.log(
    JSON.stringify(
      {
        mode,
        usersScanned: summary.usersScanned,
        usersWithLegacyBalance: summary.usersWithLegacyBalance,
        usersWithDiscrepancy: summary.usersWithDiscrepancy,
        totalLegacyBalanceFCFA: summary.totalLegacyBalanceFCFA,
        totalsByCategory: summary.totalsByCategory,
        appliedCount: summary.appliedCount,
      },
      null,
      2
    )
  );
}

// Exécution CLI uniquement lorsque appelé directement.
const isDirectExecution =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectExecution) {
  runCli().catch((err) => {
    console.error('[Legacy Reconciliation] ERREUR :', err?.message || err);
    process.exit(1);
  });
}
