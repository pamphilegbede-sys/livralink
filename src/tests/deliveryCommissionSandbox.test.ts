import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_COMMISSIONS_CONFIG,
  DEFAULT_PLATFORM_CONFIG_BUNDLE,
  calculateCommissionBreakdown,
  calculateCourierRemuneration,
  calculatePostDeliveryCommission,
  resolveConfirmedCourierCommissionFCFA,
  resolveConfirmedCourierEarningFCFA,
  resolveEffectiveCourierCommissionRate,
} from '../utils/pricingCalculator';
import { buildMerchantReportSummaries } from '../utils/adminReconciliation';
import { applyStatusPatchToOrder, executeDeliveryStatusSync } from '../utils/deliveryStatusSync';
import { executeAdminDirectoryMutation } from '../utils/adminDirectorySync';
import {
  URGENT_PREVIEW_DISTANCE_KM,
  buildUrgentOfferEstimate,
  formatCourierDirectoryTariffLabel,
} from '../utils/urgentOfferEstimate';
import { VENDEUR_FAQ_DATA } from '../components/vendeur/VendeurFAQSection';
import { buildVendorFaq2Content } from '../utils/vendorFaqPricing';
import { respondToDeliveryOffer, startOrRelaunchDeliveryDispatch } from '../server/dispatchService';
import { computeCourierDetailStats, computeFinanceSummaryMetrics } from '../server/financeSummaryHelper';
import {
  createP0SecurityService,
  P0CollectionRef,
  P0DocumentRef,
  P0DocumentSnapshot,
  P0FirestoreLike,
  P0Query,
  P0Transaction,
  P0WriteBatch,
} from '../server/p0Security';
import {
  loadPlatformConfigBundle,
  invalidatePlatformConfigCache,
  mergePlatformConfigBundle,
  extractPublicPlatformConfig,
} from '../server/platformConfigService';
import { computeAuthoritativeOrderFinancials } from '../server/pricingEngine';

process.env.NODE_ENV = 'test';

const TEST_HMAC_SECRET = 'livralink-commission-sandbox-hmac-secret-0123456789abcdef';

/**
 * Sandbox-only in-memory Firestore mock.
 * NEVER touches production Firestore, real wallets, or payment providers.
 */
class CommissionSandboxFirestore implements P0FirestoreLike {
  public docs = new Map<string, Record<string, any>>();
  private txChain: Promise<any> = Promise.resolve();

  private makeSnap(docPath: string, data: Record<string, any> | undefined): P0DocumentSnapshot {
    const id = docPath.split('/').pop() || '';
    const cloned = data ? structuredClone(data) : undefined;
    return {
      exists: Boolean(cloned),
      id,
      data: () => (cloned ? structuredClone(cloned) : undefined),
    };
  }

  private makeDocRef(docPath: string): P0DocumentRef {
    const self = this;
    const id = docPath.split('/').pop() || '';
    return {
      id,
      path: docPath,
      collection(subName: string) {
        return self.makeCollectionRef(`${docPath}/${subName}`);
      },
      async get() {
        return self.makeSnap(docPath, self.docs.get(docPath));
      },
      async set(data: Record<string, any>, options?: { merge?: boolean }) {
        const prev = self.docs.get(docPath);
        if (options?.merge && prev) {
          self.docs.set(docPath, { ...structuredClone(prev), ...structuredClone(data) });
        } else {
          self.docs.set(docPath, structuredClone(data));
        }
      },
      async update(data: Record<string, any>) {
        const prev = self.docs.get(docPath);
        if (!prev) throw new Error(`Missing doc: ${docPath}`);
        self.docs.set(docPath, { ...structuredClone(prev), ...structuredClone(data) });
      },
      async delete() {
        self.docs.delete(docPath);
      },
    };
  }

  private makeCollectionRef(
    basePath: string
  ): P0CollectionRef & {
    orderBy: (f: string, d?: 'asc' | 'desc') => any;
    get: () => Promise<{ forEach: (cb: (s: P0DocumentSnapshot) => void) => void; docs: P0DocumentSnapshot[]; empty: boolean; size: number }>;
  } {
    const self = this;
    const buildQuery = (
      filters: Array<{ field: string; op: string; value: any }> = [],
      sortField?: string,
      sortDir: 'asc' | 'desc' = 'asc',
      maxLimit?: number
    ): any => ({
      where(field: string, op: string, value: any) {
        return buildQuery([...filters, { field, op, value }], sortField, sortDir, maxLimit);
      },
      orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
        return buildQuery(filters, field, dir, maxLimit);
      },
      limit(n: number) {
        return buildQuery(filters, sortField, sortDir, n);
      },
      async get() {
        const prefix = `${basePath}/`;
        let matched: Array<{ path: string; data: Record<string, any> }> = [];
        for (const [docPath, data] of self.docs.entries()) {
          if (!docPath.startsWith(prefix)) continue;
          const rest = docPath.slice(prefix.length);
          if (rest.includes('/')) continue;
          const passes = filters.every(({ field, op, value }) => {
            const v = data[field];
            if (op === '==') return v === value;
            if (op === '<') return typeof v === 'number' && v < value;
            if (op === '<=') return typeof v === 'number' && v <= value;
            return false;
          });
          if (passes) matched.push({ path: docPath, data });
        }
        if (sortField) {
          matched.sort((a, b) => {
            const av = a.data[sortField] ?? '';
            const bv = b.data[sortField] ?? '';
            const cmp = av < bv ? -1 : av > bv ? 1 : 0;
            return sortDir === 'desc' ? -cmp : cmp;
          });
        }
        if (maxLimit && maxLimit > 0) matched = matched.slice(0, maxLimit);
        const docs = matched.map((m) => self.makeSnap(m.path, m.data));
        return {
          empty: docs.length === 0,
          size: docs.length,
          docs,
          forEach(cb: (s: P0DocumentSnapshot) => void) {
            docs.forEach(cb);
          },
        };
      },
    });

    return {
      doc(id: string) {
        return self.makeDocRef(`${basePath}/${id}`);
      },
      where(field: string, op: string, value: any): P0Query {
        return buildQuery([{ field, op, value }]);
      },
      orderBy(field: string, dir: 'asc' | 'desc' = 'asc') {
        return buildQuery([], field, dir);
      },
      limit(n: number): P0Query {
        return buildQuery([], undefined, 'asc', n);
      },
      async get() {
        return buildQuery([]).get();
      },
    };
  }

  collection(name: string) {
    return this.makeCollectionRef(name);
  }

  async runTransaction<T>(updateFunction: (tx: P0Transaction) => Promise<T>): Promise<T> {
    const exec = async () => {
      await Promise.resolve();
      const staging = new Map<string, Record<string, any> | null>();
      const tx: P0Transaction = {
        get: async (ref: P0DocumentRef) => {
          if (staging.has(ref.path)) {
            const val = staging.get(ref.path);
            return this.makeSnap(ref.path, val === null ? undefined : val);
          }
          return this.makeSnap(ref.path, this.docs.get(ref.path));
        },
        set: (ref: P0DocumentRef, data: Record<string, any>, options?: { merge?: boolean }) => {
          const base = staging.has(ref.path) ? staging.get(ref.path) : this.docs.get(ref.path);
          if (options?.merge && base) {
            staging.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
          } else {
            staging.set(ref.path, structuredClone(data));
          }
        },
        update: (ref: P0DocumentRef, data: Record<string, any>) => {
          const base = staging.has(ref.path) ? staging.get(ref.path) : this.docs.get(ref.path);
          if (!base) throw new Error(`Missing doc in tx: ${ref.path}`);
          staging.set(ref.path, { ...structuredClone(base), ...structuredClone(data) });
        },
        delete: (ref: P0DocumentRef) => {
          staging.set(ref.path, null);
        },
      };
      const result = await updateFunction(tx);
      for (const [docPath, val] of staging.entries()) {
        if (val === null) this.docs.delete(docPath);
        else this.docs.set(docPath, val);
      }
      return result;
    };
    const next = this.txChain.then(exec, exec);
    this.txChain = next.catch(() => {});
    return next;
  }

  batch(): P0WriteBatch {
    const ops: Array<() => void> = [];
    return {
      set: (ref, data, options) => {
        ops.push(() => {
          const prev = this.docs.get(ref.path);
          this.docs.set(ref.path, options?.merge && prev ? { ...prev, ...data } : structuredClone(data));
        });
      },
      update: (ref, data) => {
        ops.push(() => {
          const prev = this.docs.get(ref.path);
          if (!prev) throw new Error(`Missing doc: ${ref.path}`);
          this.docs.set(ref.path, { ...prev, ...data });
        });
      },
      delete: (ref) => {
        ops.push(() => this.docs.delete(ref.path));
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  }
}

async function startSandboxServer(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const { app } = await import('../../server');
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

test('Commission 5% Post-Livraison (Sandbox Isolée, Désactivée par Défaut)', async (t) => {
  await t.test('1. Défauts sécurisés : commission désactivée en production tant que non validée, taux 5% prêt', () => {
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);

    const offCalc = calculatePostDeliveryCommission({
      deliveryFeeFCFA: 1500,
      commissionsConfig: DEFAULT_COMMISSIONS_CONFIG,
    });
    assert.equal(offCalc.commissionEnabled, false);
    assert.equal(offCalc.ratePercent, 0);
    assert.equal(offCalc.commissionFCFA, 0);
    assert.equal(offCalc.netCourierFCFA, 1500);

    const onCalc = calculatePostDeliveryCommission({
      deliveryFeeFCFA: 1500,
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(onCalc.commissionEnabled, true);
    assert.equal(onCalc.ratePercent, 5);
    assert.equal(onCalc.commissionFCFA, 75);
    assert.equal(onCalc.netCourierFCFA, 1425);

    const zeroFeeCalc = calculatePostDeliveryCommission({
      deliveryFeeFCFA: 0,
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(zeroFeeCalc.commissionFCFA, 0);
    assert.equal(zeroFeeCalc.netCourierFCFA, 0);

    const remunOff = calculateCourierRemuneration({
      deliveryFeeFCFA: 1000,
      distanceKm: 4,
      commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    assert.equal(remunOff.platformCommissionFCFA, 0);
    assert.equal(remunOff.netCourierEarningFCFA, 1000);

    const remunOn = calculateCourierRemuneration({
      deliveryFeeFCFA: 1000,
      distanceKm: 4,
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(remunOn.platformCommissionFCFA, 50);
    assert.equal(remunOn.netCourierEarningFCFA, 950);

    const breakdownOff = calculateCommissionBreakdown({
      deliveryFeeFCFA: 1000,
      commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    assert.equal(breakdownOff.platformCommissionFCFA, 0);
    assert.equal(breakdownOff.totalPlatformRevenueFCFA, 0);

    const breakdownOn = calculateCommissionBreakdown({
      deliveryFeeFCFA: 1000,
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(breakdownOn.platformCommissionFCFA, 50);
    assert.equal(breakdownOn.totalPlatformRevenueFCFA, 50);
  });

  await t.test('2. Transaction P0 POD : calcule 5% uniquement après confirmation livrée et respecte le switch ON/OFF sans double crédit', async () => {
    const db = new CommissionSandboxFirestore();
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => TEST_HMAC_SECRET,
      now: () => 1_785_000_000_000,
    });

    await db.collection('users').doc('courier_sb_1').set({
      uid: 'courier_sb_1',
      role: 'livreur',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      isAvailable: false,
      courierWalletBalanceFCFA: 1000,
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
    });

    // A) Avec commission désactivée (OFF) — Option 2 payée en ligne
    await db.collection('system_config').doc('platform_settings').set({
      commissions: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    await db.collection('deliveries').doc('LL-SB-OFF').set({
      id: '#LL-SB-OFF',
      merchantId: 'vendor_sb_1',
      courierId: 'courier_sb_1',
      clientName: 'Client Sandbox OFF',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 1000,
      deliveryFee: 1000,
      itemValueCOD: 20000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1000,
        courierGrossEarningFCFA: 1000,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 1000,
      },
    });
    await db.collection('deliveries').doc('LL-SB-OFF').collection('private').doc('otp').set({ otpCode: '1111' });

    const resOff = await svc.completeDeliveryPod({
      cleanDocId: 'LL-SB-OFF',
      callerUid: 'courier_sb_1',
      isAdmin: false,
      otpCode: '1111',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-SB-OFF%2Fsig.png',
      signedByName: 'Client OFF',
    });
    assert.equal(resOff.ok, true);
    if (!resOff.ok) return;
    assert.equal(resOff.commissionEnabled, false);
    assert.equal(resOff.commissionApplied, false);
    assert.equal(resOff.commissionAmountFCFA, 0);
    assert.equal(resOff.walletCreditAmountFCFA, 1000);
    assert.equal(resOff.walletBalanceAfterFCFA, 2000);
    assert.equal((await db.collection('platform_ledger').doc('pl_comm_LL-SB-OFF').get()).exists, false);

    // B) Admin active la commission à 5% avant la confirmation d'une course Option 2 existante
    await db.collection('system_config').doc('platform_settings').set({
      commissions: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    await db.collection('deliveries').doc('LL-SB-ON').set({
      id: '#LL-SB-ON',
      merchantId: 'vendor_sb_1',
      courierId: 'courier_sb_1',
      clientName: 'Client Sandbox ON',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 1500,
      deliveryFee: 1500,
      itemValueCOD: 35000,
      // Même si la course avait été estimée à 0% à la création, le calcul final se fait à la confirmation
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1500,
        courierGrossEarningFCFA: 1500,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 1500,
        usedGeneralTariff: true,
      },
    });
    await db.collection('deliveries').doc('LL-SB-ON').collection('private').doc('otp').set({ otpCode: '2222' });

    const resOn = await svc.completeDeliveryPod({
      cleanDocId: 'LL-SB-ON',
      callerUid: 'courier_sb_1',
      isAdmin: false,
      otpCode: '2222',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-SB-ON%2Fsig.png',
      signedByName: 'Client ON',
    });
    assert.equal(resOn.ok, true);
    if (!resOn.ok) return;
    assert.equal(resOn.commissionEnabled, true);
    assert.equal(resOn.commissionApplied, true);
    assert.equal(resOn.commissionRatePercent, 5);
    assert.equal(resOn.commissionAmountFCFA, 75); // 5% de 1500 FCFA
    assert.equal(resOn.walletCreditAmountFCFA, 1425); // 1500 - 75 FCFA
    assert.equal(resOn.walletBalanceAfterFCFA, 3425); // 2000 + 1425 FCFA

    const delivOn = (await db.collection('deliveries').doc('LL-SB-ON').get()).data()!;
    assert.equal(delivOn.status, 'livree');
    assert.equal(delivOn.commissionSnapshot.calculatedOnConfirmation, true);
    assert.equal(delivOn.commissionSnapshot.platformCommissionFCFA, 75);
    assert.equal(delivOn.remunerationSnapshot.netCourierEarningFCFA, 1425);

    const commTx = (await db.collection('platform_ledger').doc('pl_comm_LL-SB-ON').get()).data()!;
    assert.equal(commTx.type, 'platform_commission');
    assert.equal(commTx.uid, 'platform');
    assert.equal(commTx.amountFCFA, 75);
    assert.equal(commTx.ratePercent, 5);
    assert.equal(commTx.idempotencyKey, 'pod_commission_LL-SB-ON');

    // Tentative de rejeu bloquée -> aucun double prélèvement
    const retryOn = await svc.completeDeliveryPod({
      cleanDocId: 'LL-SB-ON',
      callerUid: 'courier_sb_1',
      isAdmin: false,
      otpCode: '2222',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-SB-ON%2Fsig.png',
      signedByName: 'Client ON',
    });
    assert.equal(retryOn.ok, false);
    assert.equal((await db.collection('users').doc('courier_sb_1').get()).data()!.courierWalletBalanceFCFA, 3425);

    // C) Option 1 (cash_on_delivery) : AUCUN crédit électronique retirable, événement espèces enregistré
    await db.collection('deliveries').doc('LL-SB-CASH').set({
      id: '#LL-SB-CASH',
      merchantId: 'vendor_sb_1',
      courierId: 'courier_sb_1',
      clientName: 'Client Sandbox Cash',
      status: 'en_cours',
      customerPaymentMode: 'cash_on_delivery',
      deliveryFee: 2000,
      itemValueCOD: 15000,
    });
    await db.collection('deliveries').doc('LL-SB-CASH').collection('private').doc('otp').set({ otpCode: '3334' });
    const resCash = await svc.completeDeliveryPod({
      cleanDocId: 'LL-SB-CASH',
      callerUid: 'courier_sb_1',
      isAdmin: false,
      otpCode: '3334',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-SB-CASH%2Fsig.png',
      signedByName: 'Client Cash',
    });
    assert.equal(resCash.ok, true);
    if (resCash.ok) {
      assert.equal(resCash.walletCreditApplied, false);
      assert.equal(resCash.walletCreditAmountFCFA, 0);
      assert.equal(resCash.cashEventRecorded, true);
    }
    assert.equal((await db.collection('users').doc('courier_sb_1').get()).data()!.courierWalletBalanceFCFA, 3425);
    assert.equal((await db.collection('courier_cash_events').doc('cash_LL-SB-CASH').get()).exists, true);
  });

  await t.test('3. Routes API Admin & Sandbox : bascule ON/OFF, sécurité RBAC, journal d’audit et bilan financier', async (tApi) => {
    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    invalidatePlatformConfigCache(db as any);

    db.docs.set('users/vendor_api_1', {
      uid: 'vendor_api_1',
      role: 'vendeur',
      fullName: 'Boutique Sandbox',
      storeName: 'Boutique Sandbox',
      email: 'vendor-sb@livralink.bj',
      phone: '+22997001122',
      accountStatus: 'actif',
    });
    db.docs.set('users/courier_api_1', {
      uid: 'courier_api_1',
      role: 'livreur',
      fullName: 'Livreur Sandbox',
      email: 'courier-sb@livralink.bj',
      phone: '+22997003344',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
    });
    // Une course en attente NE DOIT PAS compter dans les commissions encaissées
    db.docs.set('deliveries/LL-PENDING-0', {
      id: '#LL-PENDING-0',
      merchantId: 'vendor_api_1',
      status: 'en_attente',
      deliveryFee: 2000,
      itemValueCOD: 10000,
    });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'admin-tok') return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      if (tok === 'vendor-tok') return { uid: 'vendor_api_1', email: 'vendor-sb@livralink.bj', email_verified: true };
      if (tok === 'courier-tok') return { uid: 'courier_api_1', email: 'courier-sb@livralink.bj', email_verified: true };
      throw new Error('Unauthorized');
    });

    const prevSalt = process.env.OTP_SECRET_SALT;
    process.env.OTP_SECRET_SALT = TEST_HMAC_SECRET;

    tApi.after(async () => {
      if (prevSalt === undefined) delete process.env.OTP_SECRET_SALT;
      else process.env.OTP_SECRET_SALT = prevSalt;
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    // Par défaut sans config Firestore, commissionEnabled = false
    const defaultBundle = await loadPlatformConfigBundle(db as any, { bypassCache: true });
    assert.equal(defaultBundle.bundle.commissions.commissionEnabled, false);
    assert.equal(defaultBundle.bundle.commissions.platformCommissionPercent, 5);

    // Un non-admin ne peut pas activer/désactiver la commission (403)
    const vendorToggleRes = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer vendor-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: true, platformCommissionPercent: 5 } }),
    });
    assert.equal(vendorToggleRes.status, 403);

    // Validation stricte des bornes et du booléen (400)
    const badBoolRes = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: 'yes' } }),
    });
    assert.equal(badBoolRes.status, 400);

    const badPctRes = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: true, platformCommissionPercent: 95 } }),
    });
    assert.equal(badPctRes.status, 400);

    // Admin active la commission à 5%
    const enableRes = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: true, platformCommissionPercent: 5 } }),
    });
    assert.equal(enableRes.status, 200);
    const enableBody = await enableRes.json();
    assert.equal(enableBody.bundle.commissions.commissionEnabled, true);
    assert.equal(enableBody.bundle.commissions.platformCommissionPercent, 5);
    assert.equal(enableBody.pricingRules.commissionRatePercent, 5);

    // GET /api/public/config reflète l'état sans exposer de secrets
    const pubRes = await fetch(`${baseUrl}/api/public/config`);
    assert.equal(pubRes.status, 200);
    const pubBody = await pubRes.json();
    assert.equal(pubBody.config.commissions.commissionEnabled, true);
    assert.equal(pubBody.config.commissions.platformCommissionPercent, 5);

    // Création course sandbox Option 2 payée à 2000 F -> Confirmation POD -> 5% = 100 F commission / 1900 F livreur
    db.docs.set('deliveries/LL-API-ON', {
      id: '#LL-API-ON',
      merchantId: 'vendor_api_1',
      courierId: 'courier_api_1',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      itemValueCOD: 25000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 2000,
        courierGrossEarningFCFA: 1900,
        platformCommissionFCFA: 100,
        netCourierEarningFCFA: 1900,
        usedGeneralTariff: true,
      },
    });
    db.docs.set('deliveries/LL-API-ON/private/otp', { otpCode: '4545', merchantId: 'vendor_api_1' });

    const podApiRes = await fetch(`${baseUrl}/api/deliveries/LL-API-ON/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer courier-tok' },
      body: JSON.stringify({
        otpCode: '4545',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-API-ON%2Fsig.png',
        signedByName: 'Client API',
      }),
    });
    assert.equal(podApiRes.status, 200);
    const podApiBody = await podApiRes.json();
    assert.equal(podApiBody.commissionApplied, true);
    assert.equal(podApiBody.commissionAmountFCFA, 100);
    assert.equal(podApiBody.walletCreditAmountFCFA, 1900);

    // Bilan financier admin : seule la course livrée compte (100 F), pas LL-PENDING-0
    const finRes = await fetch(`${baseUrl}/api/admin/finance/summary`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(finRes.status, 200);
    const finBody = await finRes.json();
    assert.equal(finBody.kpis.deliveredCount, 1);
    assert.equal(finBody.kpis.totalPlatformCommissions, 100);
    assert.equal(finBody.kpis.totalCourierEarnings, 1900);

    // Admin désactive ensuite la commission -> le taux de 5% est conservé mais 0% appliqué
    const disableRes = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: false, platformCommissionPercent: 5 } }),
    });
    assert.equal(disableRes.status, 200);
    const disableBody = await disableRes.json();
    assert.equal(disableBody.bundle.commissions.commissionEnabled, false);
    assert.equal(disableBody.bundle.commissions.platformCommissionPercent, 5);
    assert.equal(disableBody.pricingRules.commissionRatePercent, 0);

    // L'audit log trace bien l'activation et la désactivation
    const auditEntries = Array.from(db.docs.entries())
      .filter(([k]) => k.startsWith('admin_audit_logs/'))
      .map(([, v]) => v);
    assert.ok(auditEntries.some((l) => l.action === 'CONFIG_UPDATED:commissions' && l.newValue?.commissionEnabled === true));
    assert.ok(auditEntries.some((l) => l.action === 'CONFIG_UPDATED:commissions' && l.newValue?.commissionEnabled === false));
  });

  await t.test('4. Tarifs individuels, per_km_plus_base, bonus/malus et plancher minEarningFCFA (hors bonus)', async () => {
    const db = new CommissionSandboxFirestore();
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => TEST_HMAC_SECRET,
      now: () => 1_785_000_500_000,
    });

    // A) Calculateur : mode per_km_plus_base + bonus + malus + plancher
    const perKmOn = calculateCourierRemuneration({
      deliveryFeeFCFA: 2000,
      distanceKm: 6,
      generalConfig: {
        mode: 'per_km_plus_base',
        courierSharePercent: 100,
        perKmFCFA: 150,
        baseFixedFCFA: 200,
        minEarningFCFA: 500,
        peakBonusFCFA: 100,
      },
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    // Base éligible = 200 + 6*150 = 1100; Commission 5% sur 1100 = 55; Bonus peak = 100 (non commissionné) -> net = 1100 - 55 + 100 = 1145
    assert.equal(perKmOn.eligibleBasePayFCFA, 1100);
    assert.equal(perKmOn.platformCommissionFCFA, 55);
    assert.equal(perKmOn.bonusFCFA, 100);
    assert.equal(perKmOn.netCourierEarningFCFA, 1145);

    // Tarif individuel au-dessus du plancher : 4 km * 200 F = 800 F >= 600 F -> 5% = 40 F, net base 760 + 200 + 100 - 50 = 1010
    const indivOn = calculateCourierRemuneration({
      deliveryFeeFCFA: 1200,
      distanceKm: 4,
      courierId: 'courier_indiv_1',
      individualConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 200,
        customMinEarningFCFA: 600,
        customCommissionRatePercent: 5,
        customFixedBonusFCFA: 200, // hors assiette commission
        bonusFCFA: 100, // hors assiette commission
        malusFCFA: 50,
      },
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(indivOn.usedGeneralTariff, false);
    assert.equal(indivOn.eligibleBasePayFCFA, 800);
    assert.equal(indivOn.platformCommissionFCFA, 40);
    assert.equal(indivOn.netCourierEarningFCFA, 1010);

    // Protection du plancher minEarningFCFA : 2 km * 100 F = 200 < plancher 600 -> base 600 garantie sans entamer le plancher
    const indivFloor = calculateCourierRemuneration({
      deliveryFeeFCFA: 1200,
      distanceKm: 2,
      courierId: 'courier_indiv_1',
      individualConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 100,
        customMinEarningFCFA: 600,
        customCommissionRatePercent: 5,
        customFixedBonusFCFA: 200,
        bonusFCFA: 100,
        malusFCFA: 50,
      },
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(indivFloor.eligibleBasePayFCFA, 600);
    assert.equal(indivFloor.platformCommissionFCFA, 0);
    assert.equal(indivFloor.netCourierEarningFCFA, 850); // 600 + 200 + 100 - 50

    // Sans frais (0 F) => aucune commission fantôme
    const zeroIndiv = calculateCourierRemuneration({
      deliveryFeeFCFA: 0,
      distanceKm: 0,
      courierId: 'courier_indiv_1',
      individualConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 100,
        customMinEarningFCFA: 500,
        customCommissionRatePercent: 5,
        customFixedBonusFCFA: 0,
        bonusFCFA: 0,
        malusFCFA: 0,
      },
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(zeroIndiv.platformCommissionFCFA, 0);

    // B) Transaction completeDeliveryPod avec tarif individuel + per_km_plus_base et config Firestore ON
    await db.collection('system_config').doc('platform_settings').set({
      courierRemuneration: {
        mode: 'per_km_plus_base',
        courierSharePercent: 100,
        perKmFCFA: 150,
        baseFixedFCFA: 200,
        minEarningFCFA: 500,
        peakBonusFCFA: 0,
      },
      commissions: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    await db.collection('users').doc('courier_indiv_tx').set({
      uid: 'courier_indiv_tx',
      role: 'livreur',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
      remunerationConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 250,
        customMinEarningFCFA: 700,
        customCommissionRatePercent: 5,
        customFixedBonusFCFA: 300,
        bonusFCFA: 0,
        malusFCFA: 100,
      },
    });
    await db.collection('deliveries').doc('LL-INDIV-TX').set({
      id: '#LL-INDIV-TX',
      merchantId: 'vendor_sb_1',
      courierId: 'courier_indiv_tx',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 1600,
      distanceKm: 4, // 4 * 250 = 1000 (>= 700)
      deliveryFee: 1600,
      itemValueCOD: 12000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1600,
        courierGrossEarningFCFA: 1000,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 1200,
        usedGeneralTariff: false,
      },
    });
    await db.collection('deliveries').doc('LL-INDIV-TX').collection('private').doc('otp').set({ otpCode: '3333' });

    const txRes = await svc.completeDeliveryPod({
      cleanDocId: 'LL-INDIV-TX',
      callerUid: 'courier_indiv_tx',
      isAdmin: false,
      otpCode: '3333',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-INDIV-TX%2Fsig.png',
      signedByName: 'Client Indiv',
    });
    assert.equal(txRes.ok, true);
    if (!txRes.ok) return;
    // Eligible base = 1000 -> 5% = 50 -> +300 bonus -100 malus = 1150 net
    assert.equal(txRes.commissionAmountFCFA, 50);
    assert.equal(txRes.walletCreditAmountFCFA, 1150);
    assert.equal(txRes.remunerationSnapshot?.netCourierEarningFCFA, 1150);
    assert.equal(txRes.remunerationSnapshot?.platformCommissionFCFA, 50);
    assert.equal(txRes.commissionSnapshot?.platformCommissionFCFA, 50);

    const wtxPod = (await db.collection('courier_wallet_transactions').doc('crwt_pod_LL-INDIV-TX').get()).data()!;
    const wtxComm = (await db.collection('platform_ledger').doc('pl_comm_LL-INDIV-TX').get()).data()!;
    assert.equal(wtxPod.amountFCFA, 1150);
    assert.equal(wtxComm.amountFCFA, 50);
    assert.equal(txRes.walletCreditAmountFCFA, wtxPod.amountFCFA);
    assert.equal(txRes.commissionAmountFCFA, wtxComm.amountFCFA);
  });

  await t.test('5. Concurrence double validation POD & bascule ON/OFF pendant transit', async () => {
    const db = new CommissionSandboxFirestore();
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => TEST_HMAC_SECRET,
      now: () => 1_785_001_000_000,
    });

    await db.collection('users').doc('courier_conc').set({
      uid: 'courier_conc',
      role: 'livreur',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      courierWalletBalanceFCFA: 500,
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
    });

    // Commande créée pendant que la commission était OFF, puis admin active ON avant POD
    await db.collection('system_config').doc('platform_settings').set({
      commissions: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    await db.collection('deliveries').doc('LL-CONC-1').set({
      id: '#LL-CONC-1',
      merchantId: 'vendor_1',
      courierId: 'courier_conc',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      itemValueCOD: 10000,
      commissionSnapshot: { commissionEnabled: false, platformCommissionFCFA: 0 },
      remunerationSnapshot: { grossDeliveryFeeFCFA: 2000, courierGrossEarningFCFA: 2000, platformCommissionFCFA: 0, netCourierEarningFCFA: 2000 },
    });
    await db.collection('deliveries').doc('LL-CONC-1').collection('private').doc('otp').set({ otpCode: '5555' });

    const [r1, r2] = await Promise.all([
      svc.completeDeliveryPod({
        cleanDocId: 'LL-CONC-1',
        callerUid: 'courier_conc',
        isAdmin: false,
        otpCode: '5555',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-CONC-1%2Fsig.png',
        signedByName: 'Client Conc',
      }),
      svc.completeDeliveryPod({
        cleanDocId: 'LL-CONC-1',
        callerUid: 'courier_conc',
        isAdmin: false,
        otpCode: '5555',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-CONC-1%2Fsig.png',
        signedByName: 'Client Conc',
      }),
    ]);

    const okCount = [r1, r2].filter((r) => r.ok).length;
    assert.equal(okCount, 1);
    const courierAfter = (await db.collection('users').doc('courier_conc').get()).data()!;
    assert.equal(courierAfter.courierWalletBalanceFCFA, 500 + 1900);
    const commTxs = Array.from(db.docs.keys()).filter((k) => k.startsWith('platform_ledger/pl_comm_LL-CONC-1'));
    assert.equal(commTxs.length, 1);

    // Commande créée pendant que la commission était ON, puis admin bascule OFF avant POD -> 0% appliqué
    await db.collection('system_config').doc('platform_settings').set({
      commissions: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    await db.collection('deliveries').doc('LL-OFF-AT-POD').set({
      id: '#LL-OFF-AT-POD',
      merchantId: 'vendor_1',
      courierId: 'courier_conc',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      itemValueCOD: 5000,
      commissionSnapshot: { commissionEnabled: true, platformCommissionFCFA: 100 },
      remunerationSnapshot: { grossDeliveryFeeFCFA: 2000, courierGrossEarningFCFA: 2000, platformCommissionFCFA: 100, netCourierEarningFCFA: 1900 },
    });
    await db.collection('deliveries').doc('LL-OFF-AT-POD').collection('private').doc('otp').set({ otpCode: '6666' });

    const offAtPod = await svc.completeDeliveryPod({
      cleanDocId: 'LL-OFF-AT-POD',
      callerUid: 'courier_conc',
      isAdmin: false,
      otpCode: '6666',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-OFF-AT-POD%2Fsig.png',
      signedByName: 'Client OFF POD',
    });
    assert.equal(offAtPod.ok, true);
    if (!offAtPod.ok) return;
    assert.equal(offAtPod.commissionApplied, false);
    assert.equal(offAtPod.commissionAmountFCFA, 0);
    assert.equal(offAtPod.walletCreditAmountFCFA, 2000);
  });

  await t.test('6. Anti-rétroactivité, KPIs Admin COD/frais livrés, exclusions échec/attente, et verrouillage PATCH livree', async (tPost) => {
    const serverMod = await import('../../server');
    const { normalizeFinanceSummary } = await import('../utils/financeSummaryNormalizer');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    invalidatePlatformConfigCache(db as any);

    // Config active à 5%
    db.docs.set('system_config/platform_settings', {
      commissions: { commissionEnabled: true, platformCommissionPercent: 5 },
    });

    db.docs.set('users/vendor_post_1', {
      uid: 'vendor_post_1',
      role: 'vendeur',
      fullName: 'Boutique PostAudit',
      storeName: 'Boutique PostAudit',
      email: 'vendor-post@livralink.bj',
      phone: '+22997001199',
      accountStatus: 'actif',
    });
    db.docs.set('users/courier_post_1', {
      uid: 'courier_post_1',
      role: 'livreur',
      fullName: 'Livreur PostAudit',
      email: 'courier-post@livralink.bj',
      phone: '+22997003399',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      walletBalanceFCFA: 0,
      totalDeliveries: 1,
    });

    // 1) Ancienne course livrée AVANT la fonctionnalité commission (sans commissionSnapshot ni ledger)
    db.docs.set('deliveries/LL-LEGACY-1', {
      id: '#LL-LEGACY-1',
      merchantId: 'vendor_post_1',
      courierId: 'courier_post_1',
      clientName: 'Client Legacy',
      clientPhone: '+22997000001',
      itemDescription: 'Colis Legacy',
      pickupLocation: { name: 'Shop', commune: 'Cotonou - Haie Vive', address: 'Rue 1', coordinates: [6.365, 2.418] },
      dropoffLocation: { name: 'Client', commune: 'Cotonou - Cadjehoun', address: 'Rue 2', coordinates: [6.357, 2.388] },
      status: 'livree',
      deliveryFee: 2000,
      itemValueCOD: 15000,
    });

    // 2) Ancienne course livrée quand commission était désactivée (commissionEnabled: false -> 0 FCFA)
    db.docs.set('deliveries/LL-BEFORE-ACT', {
      id: '#LL-BEFORE-ACT',
      merchantId: 'vendor_post_1',
      courierId: 'courier_post_1',
      status: 'livree',
      deliveryFee: 1000,
      itemValueCOD: 5000,
      commissionSnapshot: { calculatedOnConfirmation: true, commissionEnabled: false, platformCommissionFCFA: 0 },
      remunerationSnapshot: { grossDeliveryFeeFCFA: 1000, platformCommissionFCFA: 0, netCourierEarningFCFA: 1000 },
    });

    // 3) Course échouée (echec) -> exclue du CA COD livré, des frais livrés et des commissions
    db.docs.set('deliveries/LL-FAILED-1', {
      id: '#LL-FAILED-1',
      merchantId: 'vendor_post_1',
      courierId: 'courier_post_1',
      status: 'echec',
      deliveryFee: 3000,
      itemValueCOD: 40000,
    });

    // 4) Course en cours Option 2 payée -> exclue des revenus encaissés, comptée uniquement dans estimatedPlatformCommissions
    db.docs.set('deliveries/LL-ACTIVE-1', {
      id: '#LL-ACTIVE-1',
      merchantId: 'vendor_post_1',
      courierId: 'courier_post_1',
      clientName: 'Client Actif',
      clientPhone: '+22997000002',
      itemDescription: 'Colis Actif',
      pickupLocation: { name: 'Shop', commune: 'Cotonou - Haie Vive', address: 'Rue 1', coordinates: [6.365, 2.418] },
      dropoffLocation: { name: 'Client', commune: 'Cotonou - Cadjehoun', address: 'Rue 2', coordinates: [6.357, 2.388] },
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      itemValueCOD: 25000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 2000,
        courierGrossEarningFCFA: 2000,
        platformCommissionFCFA: 100,
        netCourierEarningFCFA: 1900,
        usedGeneralTariff: true,
      },
    });
    db.docs.set('deliveries/LL-ACTIVE-1/private/otp', { otpCode: '7777', merchantId: 'vendor_post_1' });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'admin-tok') return { uid: 'admin_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      if (tok === 'vendor-tok') return { uid: 'vendor_post_1', email: 'vendor-post@livralink.bj', email_verified: true };
      if (tok === 'courier-tok') return { uid: 'courier_post_1', email: 'courier-post@livralink.bj', email_verified: true };
      throw new Error('Unauthorized');
    });

    const prevSalt = process.env.OTP_SECRET_SALT;
    process.env.OTP_SECRET_SALT = TEST_HMAC_SECRET;

    tPost.after(async () => {
      if (prevSalt === undefined) delete process.env.OTP_SECRET_SALT;
      else process.env.OTP_SECRET_SALT = prevSalt;
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    // A) PATCH /api/deliveries/:orderId ne peut JAMAIS contourner /complete-pod (admin ni vendeur)
    const adminBypassPatch = await fetch(`${baseUrl}/api/deliveries/LL-ACTIVE-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ status: 'livree' }),
    });
    assert.equal(adminBypassPatch.status, 409);
    const adminBypassBody = await adminBypassPatch.json();
    assert.equal(adminBypassBody.code, 'POD_ENDPOINT_REQUIRED');
    assert.equal(db.docs.get('deliveries/LL-ACTIVE-1')!.status, 'en_cours');
    assert.equal(db.docs.get('users/courier_post_1')!.walletBalanceFCFA, 0);

    // Verrouillage des champs financiers sur une livraison déjà livrée
    const lockedPatch = await fetch(`${baseUrl}/api/deliveries/LL-LEGACY-1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ deliveryFee: 9999 }),
    });
    assert.equal(lockedPatch.status, 409);
    const lockedBody = await lockedPatch.json();
    assert.equal(lockedBody.code, 'DELIVERY_ALREADY_COMPLETED');

    // B) Avant POD de LL-ACTIVE-1 : aucune commission rétroactive sur LL-LEGACY-1 ni LL-BEFORE-ACT !
    const finBefore = await (await fetch(`${baseUrl}/api/admin/finance/summary`, {
      headers: { Authorization: 'Bearer admin-tok' },
    })).json();
    assert.equal(finBefore.kpis.deliveredCount, 2); // LL-LEGACY-1 + LL-BEFORE-ACT
    assert.equal(finBefore.kpis.totalTurnoverCOD, 20000); // 15000 + 5000 (exclut LL-FAILED-1 40k et LL-ACTIVE-1 25k)
    assert.equal(finBefore.kpis.totalDeliveryFees, 3000); // 2000 + 1000 (exclut LL-FAILED-1 3000 et LL-ACTIVE-1 2000)
    assert.equal(finBefore.kpis.totalPlatformCommissions, 0); // ZERO rétroactivité !
    assert.equal(finBefore.kpis.estimatedPlatformCommissions, 100); // 5% estimé sur LL-ACTIVE-1 (2000 F)

    // C) Confirmation POD de LL-ACTIVE-1 -> 5% (100 F) encaissés, 1900 F crédités
    const podActive = await fetch(`${baseUrl}/api/deliveries/LL-ACTIVE-1/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer courier-tok' },
      body: JSON.stringify({
        otpCode: '7777',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-ACTIVE-1%2Fsig.png',
        signedByName: 'Client Actif',
      }),
    });
    assert.equal(podActive.status, 200);
    const podActiveBody = await podActive.json();
    assert.equal(podActiveBody.commissionAmountFCFA, 100);
    assert.equal(podActiveBody.walletCreditAmountFCFA, 1900);
    assert.equal(podActiveBody.walletBalanceAfterFCFA, 1900);

    // D) Bilan financier après POD + normalizer UI
    const finAfter = await (await fetch(`${baseUrl}/api/admin/finance/summary`, {
      headers: { Authorization: 'Bearer admin-tok' },
    })).json();
    assert.equal(finAfter.kpis.deliveredCount, 3);
    assert.equal(finAfter.kpis.totalTurnoverCOD, 45000); // 15000 + 5000 + 25000
    assert.equal(finAfter.kpis.totalDeliveryFees, 5000); // 2000 + 1000 + 2000
    assert.equal(finAfter.kpis.totalPlatformCommissions, 100); // Uniquement LL-ACTIVE-1
    assert.equal(finAfter.kpis.estimatedPlatformCommissions, 0); // Plus aucune course active
    assert.equal(finAfter.kpis.totalCourierEarnings, 4900); // 2000 + 1000 + 1900

    const normalized = normalizeFinanceSummary(finAfter)!;
    assert.equal(normalized.kpis.totalPlatformCommissions, 100);
    assert.equal(normalized.kpis.estimatedPlatformCommissions, 0);
    assert.equal(normalized.kpis.totalTurnoverCOD, 45000);

    // E) Défaut production toujours intact : commissionEnabled = false et taux = 5%
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);
  });

  await t.test('7. Cohérence OFF sur per_km_plus_base / tarif individuel, blocage PATCH vendeur et parité calcul UI/CSV', async (tExtra) => {
    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    invalidatePlatformConfigCache(db as any);

    db.docs.set('users/vendor_ui_1', {
      uid: 'vendor_ui_1',
      role: 'vendeur',
      email: 'vendor-ui@livralink.bj',
      accountStatus: 'actif',
    });
    db.docs.set('deliveries/LL-VENDOR-PATCH', {
      id: '#LL-VENDOR-PATCH',
      merchantId: 'vendor_ui_1',
      status: 'en_attente',
      deliveryFee: 1500,
      itemValueCOD: 8000,
      pickupLocation: { name: 'Boutique', commune: 'Cotonou - Haie Vive', address: 'Rue 1', coordinates: [6.365, 2.418] },
      dropoffLocation: { name: 'Client', commune: 'Cotonou - Cadjehoun', address: 'Rue 2', coordinates: [6.357, 2.388] },
    });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'vendor-tok') return { uid: 'vendor_ui_1', email: 'vendor-ui@livralink.bj', email_verified: true };
      throw new Error('Unauthorized');
    });

    tExtra.after(async () => {
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    // Vendeur ne peut pas forcer status: 'livree' via PATCH
    const vendorPatch = await fetch(`${baseUrl}/api/deliveries/LL-VENDOR-PATCH`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer vendor-tok' },
      body: JSON.stringify({ status: 'livree' }),
    });
    assert.equal(vendorPatch.status, 403);
    assert.equal(db.docs.get('deliveries/LL-VENDOR-PATCH')!.status, 'en_attente');

    // per_km_plus_base avec commission OFF -> 0 commission, net = base + bonus
    const perKmOff = calculateCourierRemuneration({
      deliveryFeeFCFA: 2000,
      distanceKm: 6,
      generalConfig: {
        mode: 'per_km_plus_base',
        courierSharePercent: 100,
        perKmFCFA: 150,
        baseFixedFCFA: 200,
        minEarningFCFA: 500,
        peakBonusFCFA: 100,
      },
      commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    assert.equal(perKmOff.platformCommissionFCFA, 0);
    assert.equal(perKmOff.netCourierEarningFCFA, 1200);

    // Tarif individuel avec commission OFF -> 0 commission, net = base + bonus - malus
    const indivOff = calculateCourierRemuneration({
      deliveryFeeFCFA: 1200,
      distanceKm: 4,
      courierId: 'courier_indiv_1',
      individualConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 200,
        customMinEarningFCFA: 600,
        customCommissionRatePercent: 5,
        customFixedBonusFCFA: 200,
        bonusFCFA: 100,
        malusFCFA: 50,
      },
      commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    assert.equal(indivOff.platformCommissionFCFA, 0);
    assert.equal(indivOff.netCourierEarningFCFA, 1050);

    // Parité résolution UI/CSV : livraison avec snapshot confirmé vs ancienne livraison sans snapshot (aucune déduction rétroactive)
    const resolveConfirmedNet = (o: any) => {
      const comm =
        o.commissionSnapshot?.calculatedOnConfirmation === true
          ? o.commissionSnapshot.commissionEnabled === false
            ? 0
            : Number(o.commissionSnapshot.platformCommissionFCFA || 0)
          : o.commissionApplied === true && typeof o.commissionAmountFCFA === 'number'
          ? Number(o.commissionAmountFCFA || 0)
          : 0;
      const net = o.remunerationSnapshot?.netCourierEarningFCFA ?? o.walletCreditAmountFCFA ?? Math.max(0, (o.deliveryFee || 0) - comm);
      return { comm, net };
    };

    const legacyUi = resolveConfirmedNet({ status: 'livree', deliveryFee: 2000 });
    assert.deepEqual(legacyUi, { comm: 0, net: 2000 });

    const confirmedOnUi = resolveConfirmedNet({
      status: 'livree',
      deliveryFee: 2000,
      commissionSnapshot: { calculatedOnConfirmation: true, commissionEnabled: true, platformCommissionFCFA: 100 },
      remunerationSnapshot: { netCourierEarningFCFA: 1900 },
    });
    assert.deepEqual(confirmedOnUi, { comm: 100, net: 1900 });
  });

  await t.test('8. Anomalie 1 : buildMerchantReportSummaries exclut en_attente/en_cours/echec du CA COD livré et des frais livrés', () => {
    const merchant: any = {
      id: 'vendor_anom1',
      storeName: 'Boutique Anom1',
      managerName: 'Gérant',
      phone: '+22997001122',
      email: 'anom1@livralink.bj',
      commune: 'Cotonou',
      address: 'Haie Vive',
      channel: 'WhatsApp',
      totalOrders: 0,
      totalVolumeFCFA: 0,
      rating: 5,
      status: 'actif',
      isVerified: true,
      createdAt: new Date().toISOString(),
    };
    const orders: any[] = [
      { id: '#A1-LIV', merchantId: 'vendor_anom1', status: 'livree', itemValueCOD: 12000, deliveryFee: 1500 },
      { id: '#A1-ATT', merchantId: 'vendor_anom1', status: 'en_attente', itemValueCOD: 30000, deliveryFee: 2000 },
      { id: '#A1-ENC', merchantId: 'vendor_anom1', status: 'en_cours', itemValueCOD: 15000, deliveryFee: 1000 },
      { id: '#A1-ECH', merchantId: 'vendor_anom1', status: 'echec', itemValueCOD: 25000, deliveryFee: 2500 },
    ];

    const [summary] = buildMerchantReportSummaries([merchant], orders);
    assert.equal(summary.totalOrders, 4);
    assert.equal(summary.deliveredOrders, 1);
    assert.equal(summary.failedOrders, 1);
    assert.equal(summary.pendingOrders, 2);
    assert.equal(summary.totalVolumeCOD, 12000);
    assert.equal(summary.totalDeliveryFees, 1500);
    assert.equal(summary.allOrdersVolumeCOD, 82000);
    assert.equal(summary.allOrdersDeliveryFees, 7000);
  });

  await t.test('9. Anomalie 2 : parité resolveConfirmedCourierEarningFCFA pour cartes, filtre amountMin, tri et CSV', () => {
    const legacyOrder: any = { id: '#H-LEGACY', status: 'livree', deliveryFee: 2000 };
    const walletCreditOnlyOrder: any = {
      id: '#H-WALLET',
      status: 'livree',
      deliveryFee: 2000,
      walletCreditAmountFCFA: 1900,
      commissionApplied: true,
      commissionAmountFCFA: 100,
    };
    const snapshotOrder: any = {
      id: '#H-SNAP',
      status: 'livree',
      deliveryFee: 1500,
      commissionSnapshot: { calculatedOnConfirmation: true, commissionEnabled: true, platformCommissionFCFA: 75 },
      remunerationSnapshot: { netCourierEarningFCFA: 1425 },
    };

    assert.equal(resolveConfirmedCourierCommissionFCFA(legacyOrder), 0);
    assert.equal(resolveConfirmedCourierEarningFCFA(legacyOrder), 2000);
    assert.equal(resolveConfirmedCourierCommissionFCFA(walletCreditOnlyOrder), 100);
    assert.equal(resolveConfirmedCourierEarningFCFA(walletCreditOnlyOrder), 1900);
    assert.equal(resolveConfirmedCourierCommissionFCFA(snapshotOrder), 75);
    assert.equal(resolveConfirmedCourierEarningFCFA(snapshotOrder), 1425);

    const amountMin = 1950;
    const filtered = [legacyOrder, walletCreditOnlyOrder, snapshotOrder].filter(
      (o) => resolveConfirmedCourierEarningFCFA(o) >= amountMin
    );
    assert.deepEqual(
      filtered.map((o) => o.id),
      ['#H-LEGACY']
    );

    const sortedDesc = [snapshotOrder, walletCreditOnlyOrder, legacyOrder].sort(
      (a, b) => resolveConfirmedCourierEarningFCFA(b) - resolveConfirmedCourierEarningFCFA(a)
    );
    assert.deepEqual(
      sortedDesc.map((o) => o.id),
      ['#H-LEGACY', '#H-WALLET', '#H-SNAP']
    );
  });

  await t.test('10. Anomalie 3 : bouton Accepter de LivreurDashboard affiche le gain net estimé cohérent', () => {
    const dashSource = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/LivreurDashboard.tsx'), 'utf8');
    assert.equal(dashSource.includes('Accepter (~{estimatedNet.toLocaleString(\'fr-FR\')} F net est.)'), true);
    assert.equal(dashSource.includes('Accepter ({price.toLocaleString(\'fr-FR\')} F)'), false);

    const estOn = calculatePostDeliveryCommission({
      deliveryFeeFCFA: 1000,
      commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    assert.equal(estOn.netCourierFCFA, 950);
    const estOff = calculatePostDeliveryCommission({
      deliveryFeeFCFA: 1000,
      commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    assert.equal(estOff.netCourierFCFA, 1000);
  });

  await t.test('11. Anomalie 4 : vendorCommissionFCFA et serviceFeeFCFA suivent la config officielle à la POD sans défaut à 5% ni double écriture', async () => {
    const db = new CommissionSandboxFirestore();
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => TEST_HMAC_SECRET,
      now: () => 1_785_100_000_000,
    });

    await db.collection('users').doc('courier_anom4').set({
      uid: 'courier_anom4',
      role: 'livreur',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
    });
    await db.collection('users').doc('vendor_anom4_std').set({
      uid: 'vendor_anom4_std',
      role: 'vendeur',
      accountStatus: 'actif',
    });
    await db.collection('users').doc('vendor_anom4_custom').set({
      uid: 'vendor_anom4_custom',
      role: 'vendeur',
      accountStatus: 'actif',
      commercialConfig: { customCommissionRatePercent: 3, serviceFeePercent: 2, fixedOrderFeeFCFA: 25 },
    });

    // A) Création avec commissionEnabled: false, puis activation avant POD avec défauts vendeur (0% / 0%)
    await db.collection('system_config').doc('platform_settings').set({
      commissions: {
        commissionEnabled: true,
        platformCommissionPercent: 5,
        vendorCommissionPercent: 0,
        serviceFeePercent: 0,
      },
    });
    await db.collection('deliveries').doc('LL-ANOM4-STD').set({
      id: '#LL-ANOM4-STD',
      merchantId: 'vendor_anom4_std',
      courierId: 'courier_anom4',
      clientName: 'Client Std',
      status: 'en_cours',
      deliveryFee: 1000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1000,
        courierGrossEarningFCFA: 1000,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 1000,
      },
      commissionSnapshot: {
        confirmationStatus: 'disabled',
        commissionEnabled: false,
        platformCommissionFCFA: 0,
        vendorCommissionFCFA: 0,
        serviceFeeFCFA: 0,
        totalPlatformRevenueFCFA: 0,
      },
    });
    await db.collection('deliveries').doc('LL-ANOM4-STD').collection('private').doc('otp').set({ otpCode: '4444' });

    const resStd = await svc.completeDeliveryPod({
      cleanDocId: 'LL-ANOM4-STD',
      callerUid: 'courier_anom4',
      isAdmin: false,
      otpCode: '4444',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-ANOM4-STD%2Fsig.png',
      signedByName: 'Client Std',
    });
    assert.equal(resStd.ok, true);
    if (!resStd.ok) return;
    // Jamais de 5% appliqué aux vendeurs si vendorCommissionPercent = 0
    assert.equal(resStd.commissionSnapshot?.vendorCommissionFCFA, 0);
    assert.equal(resStd.commissionSnapshot?.serviceFeeFCFA, 0);
    assert.equal(resStd.commissionSnapshot?.platformCommissionFCFA, 50);
    assert.equal(resStd.commissionSnapshot?.totalPlatformRevenueFCFA, 50);

    // B) Vendeur avec commercialConfig créé quand OFF puis switch commissionEnabled uniquement ON -> 0% vendeur & 0% service tant que vendorCommissionEnabled / serviceFeeEnabled restent false
    await db.collection('deliveries').doc('LL-ANOM4-CUSTOM').set({
      id: '#LL-ANOM4-CUSTOM',
      merchantId: 'vendor_anom4_custom',
      courierId: 'courier_anom4',
      clientName: 'Client Custom',
      status: 'en_cours',
      deliveryFee: 1000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1000,
        courierGrossEarningFCFA: 1000,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 1000,
      },
      commissionSnapshot: {
        confirmationStatus: 'disabled',
        commissionEnabled: false,
        vendorCommissionEnabled: false,
        serviceFeeEnabled: false,
        platformCommissionFCFA: 0,
        vendorCommissionFCFA: 0,
        serviceFeeFCFA: 0,
        totalPlatformRevenueFCFA: 0,
      },
    });
    await db.collection('deliveries').doc('LL-ANOM4-CUSTOM').collection('private').doc('otp').set({ otpCode: '5555' });

    const resCustomDecoupled = await svc.completeDeliveryPod({
      cleanDocId: 'LL-ANOM4-CUSTOM',
      callerUid: 'courier_anom4',
      isAdmin: false,
      otpCode: '5555',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-ANOM4-CUSTOM%2Fsig.png',
      signedByName: 'Client Custom',
    });
    assert.equal(resCustomDecoupled.ok, true);
    if (!resCustomDecoupled.ok) return;
    // Découplage strict : commissionEnabled=true ne doit jamais déclencher les frais vendeur ni les frais de service
    assert.equal(resCustomDecoupled.commissionSnapshot?.vendorCommissionEnabled, false);
    assert.equal(resCustomDecoupled.commissionSnapshot?.serviceFeeEnabled, false);
    assert.equal(resCustomDecoupled.commissionSnapshot?.vendorCommissionFCFA, 0);
    assert.equal(resCustomDecoupled.commissionSnapshot?.serviceFeeFCFA, 0);
    assert.equal(resCustomDecoupled.commissionSnapshot?.platformCommissionFCFA, 50);
    assert.equal(resCustomDecoupled.commissionSnapshot?.totalPlatformRevenueFCFA, 50);
    // Le commercialConfig stocké sur le vendeur reste préservé intact
    assert.deepEqual(db.docs.get('users/vendor_anom4_custom')?.commercialConfig, {
      customCommissionRatePercent: 3,
      serviceFeePercent: 2,
      fixedOrderFeeFCFA: 25,
    });

    // C) Politique verrouillée (P0-B) : même si la config tente d'activer vendorCommissionEnabled & serviceFeeEnabled, ils restent verrouillés à false / 0%
    await db.collection('system_config').doc('platform_settings').set({
      commissions: {
        commissionEnabled: true,
        platformCommissionPercent: 5,
        vendorCommissionEnabled: true,
        vendorCommissionPercent: 0,
        serviceFeeEnabled: true,
        serviceFeePercent: 0,
      },
    });
    await db.collection('deliveries').doc('LL-ANOM4-CUSTOM-ON').set({
      id: '#LL-ANOM4-CUSTOM-ON',
      merchantId: 'vendor_anom4_custom',
      courierId: 'courier_anom4',
      clientName: 'Client Custom Enabled',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 1000,
      deliveryFee: 1000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1000,
        courierGrossEarningFCFA: 1000,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 1000,
      },
    });
    await db.collection('deliveries').doc('LL-ANOM4-CUSTOM-ON').collection('private').doc('otp').set({ otpCode: '5556' });

    const resCustomEnabled = await svc.completeDeliveryPod({
      cleanDocId: 'LL-ANOM4-CUSTOM-ON',
      callerUid: 'courier_anom4',
      isAdmin: false,
      otpCode: '5556',
      signatureDataUrl: '/api/pod/media?path=pod%2FLL-ANOM4-CUSTOM-ON%2Fsig.png',
      signedByName: 'Client Custom Enabled',
    });
    assert.equal(resCustomEnabled.ok, true);
    if (!resCustomEnabled.ok) return;
    assert.equal(resCustomEnabled.commissionSnapshot?.vendorCommissionEnabled, false);
    assert.equal(resCustomEnabled.commissionSnapshot?.serviceFeeEnabled, false);
    assert.equal(resCustomEnabled.commissionSnapshot?.vendorCommissionFCFA, 0);
    assert.equal(resCustomEnabled.commissionSnapshot?.serviceFeeFCFA, 0);
    assert.equal(resCustomEnabled.commissionSnapshot?.platformCommissionFCFA, 50);
    assert.equal(resCustomEnabled.commissionSnapshot?.totalPlatformRevenueFCFA, 50);

    // Aucun double prélèvement dans platform_ledger (3 courses -> 3 écritures pl_comm_*)
    const plKeys = Array.from(db.docs.keys()).filter((k) => k.startsWith('platform_ledger/'));
    assert.equal(plKeys.length, 3);
    // Seule LL-ANOM4-CUSTOM-ON (Option 2 payée) crédite le wallet électronique livreur (950 F)
    assert.equal(db.docs.get('users/courier_anom4')?.courierWalletBalanceFCFA, 950);
    assert.equal(Array.from(db.docs.keys()).filter((k) => k.startsWith('courier_cash_events/')).length, 2);
  });

  await t.test('12. Anomalie 5 : updateDeliveryStatus/POD sans statut livree optimiste ni fallback setDoc, avec rollback et synchro complète', async () => {
    const initialOrder: any = {
      id: '#LL-SYNC-1',
      clientName: 'Client Sync',
      clientPhone: '+22997000099',
      itemDescription: 'Colis',
      itemValueCOD: 10000,
      deliveryFee: 1000,
      status: 'en_cours',
      courierId: 'courier_sync_1',
      courier: { id: 'courier_sync_1', name: 'Ali' },
      pickupLocation: { name: 'Shop', commune: 'Cotonou', address: 'Rue 1' },
      dropoffLocation: { name: 'Client', commune: 'Cotonou', address: 'Rue 2' },
      createdAt: '10:00',
      timeline: [{ stepNumber: 1, title: 'Créée', description: '', status: 'completed' }],
    };

    // A) Échec serveur sur complete-pod -> aucun setDoc livree, état restauré à en_cours
    let deliveriesState: any[] = [structuredClone(initialOrder)];
    let selectedState: any = structuredClone(initialOrder);
    let couriersState: any[] = [{ id: 'courier_sync_1', courierWalletBalanceFCFA: 500, walletBalanceFCFA: 500, totalDeliveries: 1, completedDeliveries: 1, status: 'en_course' }];
    let setDocCalledForLivree = false;
    const toasts: Array<{ msg: string; type: string }> = [];

    const failRes = await executeDeliveryStatusSync({
      orderId: '#LL-SYNC-1',
      cleanDocId: 'LL-SYNC-1',
      newStatus: 'livree',
      isSupervisory: true,
      previousOrder: initialOrder,
      previousSelectedDelivery: initialOrder,
      completePodEndpoint: async () => ({
        ok: false,
        status: 403,
        data: { success: false, error: 'OTP invalide côté serveur' },
      }),
      persistNonPodStatus: async () => {
        setDocCalledForLivree = true;
      },
      setDeliveries: (u) => {
        deliveriesState = u(deliveriesState);
      },
      setSelectedDelivery: (u) => {
        selectedState = u(selectedState);
      },
      setCouriers: (u) => {
        couriersState = u(couriersState);
      },
      showToast: (msg, type) => toasts.push({ msg, type }),
    });

    assert.equal(failRes.ok, false);
    assert.equal(setDocCalledForLivree, false);
    assert.equal(deliveriesState[0].status, 'en_cours');
    assert.equal(selectedState.status, 'en_cours');
    assert.equal(couriersState[0].walletBalanceFCFA, 500);
    assert.equal(toasts[0]?.type, 'error');

    // B) Succès serveur sur complete-pod -> synchro deliveries, selectedDelivery, couriers, userProfile et courierSettings
    let userProfileState: any = { uid: 'courier_sync_1', courierWalletBalanceFCFA: 500, walletBalanceFCFA: 500 };
    let courierSettingsState: any = { isAvailable: false };
    let missionSynced = false;

    const okRes = await executeDeliveryStatusSync({
      orderId: '#LL-SYNC-1',
      cleanDocId: 'LL-SYNC-1',
      newStatus: 'livree',
      isSupervisory: true,
      previousOrder: initialOrder,
      previousSelectedDelivery: initialOrder,
      currentUserProfileUid: 'courier_sync_1',
      completePodEndpoint: async () => ({
        ok: true,
        status: 200,
        data: {
          success: true,
          statusNote: 'Livrée avec succès',
          walletCreditApplied: true,
          walletCreditAmountFCFA: 950,
          walletBalanceAfterFCFA: 1450,
          courierWalletBalanceAfterFCFA: 1450,
          commissionApplied: true,
          commissionAmountFCFA: 50,
          commissionRatePercent: 5,
          commissionEnabled: true,
          courierReleasedOnline: true,
          commissionSnapshot: {
            calculatedOnConfirmation: true,
            commissionEnabled: true,
            platformCommissionFCFA: 50,
            vendorCommissionFCFA: 0,
            serviceFeeFCFA: 0,
          } as any,
          remunerationSnapshot: { netCourierEarningFCFA: 950 } as any,
        },
      }),
      persistNonPodStatus: async () => {
        throw new Error('Ne doit pas appeler persistNonPodStatus pour livree');
      },
      persistMissionDeliveredBestEffort: async () => {
        missionSynced = true;
      },
      setDeliveries: (u) => {
        deliveriesState = u(deliveriesState);
      },
      setSelectedDelivery: (u) => {
        selectedState = u(selectedState);
      },
      setCouriers: (u) => {
        couriersState = u(couriersState);
      },
      setUserProfile: (u) => {
        userProfileState = u(userProfileState);
      },
      setCourierSettings: (u) => {
        courierSettingsState = u(courierSettingsState);
      },
      showToast: (msg, type) => toasts.push({ msg, type }),
    });

    assert.equal(okRes.ok, true);
    assert.equal(missionSynced, true);
    assert.equal(deliveriesState[0].status, 'livree');
    assert.equal(selectedState.status, 'livree');
    assert.equal(selectedState.walletCreditAmountFCFA, 950);
    assert.equal(couriersState[0].courierWalletBalanceFCFA, 1450);
    assert.equal(couriersState[0].walletBalanceFCFA, 500);
    assert.equal(couriersState[0].status, 'en_ligne');
    assert.equal(userProfileState.courierWalletBalanceFCFA, 1450);
    assert.equal(userProfileState.walletBalanceFCFA, 500);
    assert.equal(courierSettingsState.isAvailable, true);

    // C) Transition non-POD (colis_recupere) : rollback si Firestore échoue
    let nonPodDeliveries = [applyStatusPatchToOrder(structuredClone(initialOrder), 'colis_recupere', 'Récupéré')];
    let nonPodSelected = applyStatusPatchToOrder(structuredClone(initialOrder), 'colis_recupere', 'Récupéré');
    const nonPodFail = await executeDeliveryStatusSync({
      orderId: '#LL-SYNC-1',
      cleanDocId: 'LL-SYNC-1',
      newStatus: 'colis_recupere',
      note: 'Récupéré',
      isSupervisory: false,
      previousOrder: initialOrder,
      previousSelectedDelivery: initialOrder,
      completePodEndpoint: async () => ({ ok: false, status: 500, data: null }),
      persistNonPodStatus: async () => {
        throw new Error('Firestore permission denied');
      },
      setDeliveries: (u) => {
        nonPodDeliveries = u(nonPodDeliveries);
      },
      setSelectedDelivery: (u) => {
        nonPodSelected = u(nonPodSelected) as any;
      },
      setCouriers: () => {},
      showToast: () => {},
    });
    assert.equal(nonPodFail.ok, false);
    assert.equal(nonPodDeliveries[0].status, 'en_cours');
    assert.equal(nonPodSelected.status, 'en_cours');
  });

  await t.test('13. Anomalie 6 : cohérence des textes LandingPage (POD sans photo) et VENDEUR_FAQ_DATA', () => {
    const landingSource = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/LandingPage.tsx'), 'utf8');
    assert.equal(landingSource.includes('Photo du client avec colis'), false);
    assert.equal(landingSource.includes('Code OTP, signature tactile client et géolocalisation certifiée'), true);

    const faq2 = VENDEUR_FAQ_DATA.find((item) => item.id === 'faq-2');
    assert.ok(faq2);
    assert.equal(faq2.keyPoints?.some((kp) => kp.includes('0% de commission')), false);
  });

  await t.test('14. Matrice complète des 8 combinaisons ON/OFF de découplage (livreur / vendeur / service)', async () => {
    const db = new CommissionSandboxFirestore();
    const svc = createP0SecurityService(db, {
      getSecretSalt: () => TEST_HMAC_SECRET,
      now: () => 1_785_200_000_000,
    });

    await db.collection('users').doc('vendor_matrix').set({
      uid: 'vendor_matrix',
      role: 'vendeur',
      accountStatus: 'actif',
    });

    const combos: Array<{
      label: string;
      commissionEnabled: boolean;
      vendorCommissionEnabled: boolean;
      serviceFeeEnabled: boolean;
    }> = [
      { label: 'OFF_OFF_OFF', commissionEnabled: false, vendorCommissionEnabled: false, serviceFeeEnabled: false },
      { label: 'ON_OFF_OFF', commissionEnabled: true, vendorCommissionEnabled: false, serviceFeeEnabled: false },
      { label: 'OFF_ON_OFF', commissionEnabled: false, vendorCommissionEnabled: true, serviceFeeEnabled: false },
      { label: 'OFF_OFF_ON', commissionEnabled: false, vendorCommissionEnabled: false, serviceFeeEnabled: true },
      { label: 'ON_ON_OFF', commissionEnabled: true, vendorCommissionEnabled: true, serviceFeeEnabled: false },
      { label: 'ON_OFF_ON', commissionEnabled: true, vendorCommissionEnabled: false, serviceFeeEnabled: true },
      { label: 'OFF_ON_ON', commissionEnabled: false, vendorCommissionEnabled: true, serviceFeeEnabled: true },
      { label: 'ON_ON_ON', commissionEnabled: true, vendorCommissionEnabled: true, serviceFeeEnabled: true },
    ];

    for (let i = 0; i < combos.length; i += 1) {
      const c = combos[i];
      const deliveryFee = 2000;
      const expectedPlatformComm = c.commissionEnabled ? 100 : 0; // 5% de 2000
      const expectedCourierNet = deliveryFee - expectedPlatformComm;
      // Politique métier figée : commission vendeur et frais de service verrouillés à false / 0%
      const expectedVendorComm = 0;
      const expectedServiceFee = 0;
      const expectedTotalPlatform = expectedPlatformComm;

      const commissionsConfig = {
        commissionEnabled: c.commissionEnabled,
        platformCommissionPercent: 5,
        vendorCommissionEnabled: c.vendorCommissionEnabled,
        vendorCommissionPercent: 10,
        serviceFeeEnabled: c.serviceFeeEnabled,
        serviceFeePercent: 4,
      };

      // A) Vérification calcul pur calculateCommissionBreakdown (vendeur/service toujours verrouillés à 0%)
      const pure = calculateCommissionBreakdown({
        deliveryFeeFCFA: deliveryFee,
        commissionsConfig,
      });
      assert.equal(pure.commissionEnabled, c.commissionEnabled, `${c.label} pure.commissionEnabled`);
      assert.equal(pure.vendorCommissionEnabled, false, `${c.label} pure.vendorCommissionEnabled`);
      assert.equal(pure.serviceFeeEnabled, false, `${c.label} pure.serviceFeeEnabled`);
      assert.equal(pure.platformCommissionFCFA, expectedPlatformComm, `${c.label} pure.platformCommissionFCFA`);
      assert.equal(pure.vendorCommissionFCFA, expectedVendorComm, `${c.label} pure.vendorCommissionFCFA`);
      assert.equal(pure.serviceFeeFCFA, expectedServiceFee, `${c.label} pure.serviceFeeFCFA`);
      assert.equal(pure.totalPlatformRevenueFCFA, expectedTotalPlatform, `${c.label} pure.totalPlatformRevenueFCFA`);

      // B) Vérification transaction atomique POD Option 2 payée dans Firestore sandbox
      const courierId = `courier_mx_${i}`;
      const orderId = `LL-MX-${i}`;
      const otpCode = String(1000 + i);

      await db.collection('users').doc(courierId).set({
        uid: courierId,
        role: 'livreur',
        isKycVerified: true,
        kycStatus: 'valide',
        status: 'en_course',
        courierWalletBalanceFCFA: 0,
        walletBalanceFCFA: 0,
        totalDeliveries: 0,
      });
      await db.collection('system_config').doc('platform_settings').set({
        commissions: commissionsConfig,
      });
      await db.collection('deliveries').doc(orderId).set({
        id: `#${orderId}`,
        merchantId: 'vendor_matrix',
        courierId,
        clientName: `Client ${c.label}`,
        status: 'en_cours',
        customerPaymentMode: 'delivery_fee_online',
        paymentStatus: 'paid',
        paidAmountFCFA: deliveryFee,
        deliveryFee,
        itemValueCOD: 10000,
        remunerationSnapshot: {
          grossDeliveryFeeFCFA: deliveryFee,
          courierGrossEarningFCFA: deliveryFee,
          platformCommissionFCFA: 0,
          netCourierEarningFCFA: deliveryFee,
        },
      });
      await db.collection('deliveries').doc(orderId).collection('private').doc('otp').set({ otpCode });

      const podRes = await svc.completeDeliveryPod({
        cleanDocId: orderId,
        callerUid: courierId,
        isAdmin: false,
        otpCode,
        signatureDataUrl: `/api/pod/media?path=pod%2F${orderId}%2Fsig.png`,
        signedByName: `Client ${c.label}`,
      });
      assert.equal(podRes.ok, true, `${c.label} POD ok`);
      if (!podRes.ok) continue;

      assert.equal(podRes.commissionApplied, c.commissionEnabled, `${c.label} commissionApplied`);
      assert.equal(podRes.commissionAmountFCFA, expectedPlatformComm, `${c.label} commissionAmountFCFA`);
      assert.equal(podRes.walletCreditAmountFCFA, expectedCourierNet, `${c.label} walletCreditAmountFCFA`);
      assert.equal(podRes.commissionSnapshot?.commissionEnabled, c.commissionEnabled, `${c.label} snap.commissionEnabled`);
      assert.equal(podRes.commissionSnapshot?.vendorCommissionEnabled, false, `${c.label} snap.vendorCommissionEnabled`);
      assert.equal(podRes.commissionSnapshot?.serviceFeeEnabled, false, `${c.label} snap.serviceFeeEnabled`);
      assert.equal(podRes.commissionSnapshot?.platformCommissionFCFA, expectedPlatformComm, `${c.label} snap.platformCommissionFCFA`);
      assert.equal(podRes.commissionSnapshot?.vendorCommissionFCFA, expectedVendorComm, `${c.label} snap.vendorCommissionFCFA`);
      assert.equal(podRes.commissionSnapshot?.serviceFeeFCFA, expectedServiceFee, `${c.label} snap.serviceFeeFCFA`);
      assert.equal(podRes.commissionSnapshot?.totalPlatformRevenueFCFA, expectedTotalPlatform, `${c.label} snap.totalPlatformRevenueFCFA`);

      const wtxPod = (await db.collection('courier_wallet_transactions').doc(`crwt_pod_${orderId}`).get()).data()!;
      assert.equal(wtxPod.amountFCFA, expectedCourierNet, `${c.label} crwt_pod`);
      const wtxCommSnap = await db.collection('platform_ledger').doc(`pl_comm_${orderId}`).get();
      assert.equal(wtxCommSnap.exists, c.commissionEnabled, `${c.label} pl_comm exists`);
      if (wtxCommSnap.exists) {
        assert.equal(wtxCommSnap.data()!.amountFCFA, expectedPlatformComm, `${c.label} pl_comm amount`);
      }
      assert.equal(db.docs.get(`users/${courierId}`)?.courierWalletBalanceFCFA, expectedCourierNet, `${c.label} courier wallet`);
    }
  });

  await t.test('15. Compatibilité legacy, bascules indépendantes POST /api/platform/config, transition création->POD, remboursements, finance summary, fiche vendeur et défauts prod', async (tFull) => {
    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    invalidatePlatformConfigCache(db as any);

    // 1) Compatibilité ascendante : ancien document Firestore sans vendorCommissionEnabled ni serviceFeeEnabled
    db.docs.set('system_config/platform_settings', {
      commissions: {
        commissionEnabled: false,
        platformCommissionPercent: 5,
        vendorCommissionPercent: 4,
        serviceFeePercent: 2,
      },
    });
    const legacyMerged = await loadPlatformConfigBundle(db as any, { bypassCache: true });
    assert.equal(legacyMerged.bundle.commissions.commissionEnabled, false);
    assert.equal(legacyMerged.bundle.commissions.platformCommissionPercent, 5);
    assert.equal(legacyMerged.bundle.commissions.vendorCommissionEnabled, false);
    assert.equal(legacyMerged.bundle.commissions.vendorCommissionPercent, 0); // verrouillé à 0% (P0-B)
    assert.equal(legacyMerged.bundle.commissions.serviceFeeEnabled, false);
    assert.equal(legacyMerged.bundle.commissions.serviceFeePercent, 0); // verrouillé à 0% (P0-B)
    const publicLegacy = extractPublicPlatformConfig(legacyMerged.bundle);
    assert.equal(publicLegacy.commissions.commissionEnabled, false);
    assert.equal(publicLegacy.commissions.vendorCommissionEnabled, false);
    assert.equal(publicLegacy.commissions.serviceFeeEnabled, false);

    // Remise à zéro propre avec défauts neutres pour tester les endpoints admin
    db.docs.set('system_config/platform_settings', structuredClone(DEFAULT_PLATFORM_CONFIG_BUNDLE));
    invalidatePlatformConfigCache(db as any);

    db.docs.set('users/vendor_dec_1', {
      uid: 'vendor_dec_1',
      role: 'vendeur',
      fullName: 'Boutique Découplée',
      storeName: 'Boutique Découplée',
      email: 'vendor-dec@livralink.bj',
      phone: '+22997004400',
      accountStatus: 'actif',
      vendorWalletBalanceFCFA: 0,
      commercialConfig: { customCommissionRatePercent: 8, serviceFeePercent: 3, fixedOrderFeeFCFA: 0 },
    });
    db.docs.set('users/courier_dec_1', {
      uid: 'courier_dec_1',
      role: 'livreur',
      fullName: 'Coursier Découplé',
      email: 'courier-dec@livralink.bj',
      phone: '+22997005500',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_course',
      courierWalletBalanceFCFA: 0,
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
    });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'admin-tok') return { uid: 'admin_dec', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      if (tok === 'vendor-tok') return { uid: 'vendor_dec_1', email: 'vendor-dec@livralink.bj', email_verified: true };
      if (tok === 'courier-tok') return { uid: 'courier_dec_1', email: 'courier-dec@livralink.bj', email_verified: true };
      throw new Error('Unauthorized');
    });

    const prevSalt = process.env.OTP_SECRET_SALT;
    process.env.OTP_SECRET_SALT = TEST_HMAC_SECRET;

    tFull.after(async () => {
      if (prevSalt === undefined) delete process.env.OTP_SECRET_SALT;
      else process.env.OTP_SECRET_SALT = prevSalt;
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    // 2) Bascule indépendante des interrupteurs via POST /api/platform/config + validation stricte
    const badToggle = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { vendorCommissionEnabled: 'yes' } }),
    });
    assert.equal(badToggle.status, 400);

    // Activer UNIQUEMENT commissionEnabled=true (vendeur & service verrouillés à false / 0%)
    const toggleCourierOnly = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: true } }),
    });
    assert.equal(toggleCourierOnly.status, 200);
    const bodyCourierOnly = await toggleCourierOnly.json();
    assert.equal(bodyCourierOnly.bundle.commissions.commissionEnabled, true);
    assert.equal(bodyCourierOnly.bundle.commissions.vendorCommissionEnabled, false);
    assert.equal(bodyCourierOnly.bundle.commissions.serviceFeeEnabled, false);

    // Commande créée maintenant (20 km = 2000 FCFA, seul livreur ON) -> 0 vendeur, 0 service, 5% livreur
    const finCreated1 = await computeAuthoritativeOrderFinancials(db as any, {
      distanceKm: 20,
      itemWeightKg: 1,
      deliveryType: 'standard',
      vehicleCategory: 'moto',
      isFragile: false,
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
    });
    assert.equal(finCreated1.pricingSnapshot.finalDeliveryFeeFCFA, 2000);
    assert.equal(finCreated1.commissionSnapshot.commissionEnabled, true);
    assert.equal(finCreated1.commissionSnapshot.vendorCommissionEnabled, false);
    assert.equal(finCreated1.commissionSnapshot.serviceFeeEnabled, false);
    assert.equal(finCreated1.commissionSnapshot.vendorCommissionFCFA, 0);
    assert.equal(finCreated1.commissionSnapshot.serviceFeeFCFA, 0);

    // Tenter d'activer vendorCommissionEnabled & serviceFeeEnabled tout en coupant commissionEnabled=false -> vendeur & service restent verrouillés à false / 0%
    const toggleVendorService = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({
        commissions: {
          commissionEnabled: false,
          vendorCommissionEnabled: true,
          vendorCommissionPercent: 6,
          serviceFeeEnabled: true,
          serviceFeePercent: 2,
        },
      }),
    });
    assert.equal(toggleVendorService.status, 200);
    const bodyVS = await toggleVendorService.json();
    assert.equal(bodyVS.bundle.commissions.commissionEnabled, false);
    assert.equal(bodyVS.bundle.commissions.vendorCommissionEnabled, false);
    assert.equal(bodyVS.bundle.commissions.serviceFeeEnabled, false);
    assert.equal(bodyVS.bundle.commissions.vendorCommissionPercent, 0);
    assert.equal(bodyVS.bundle.commissions.serviceFeePercent, 0);

    // Commande Option 2 payée créée avant la bascule (LL-DEC-SW1) -> 0 livreur, 0 vendeur, 0 service
    db.docs.set('deliveries/LL-DEC-SW1', {
      id: '#LL-DEC-SW1',
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
      clientName: 'Client Dec 1',
      status: 'en_cours',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      itemValueCOD: 20000,
      commissionSnapshot: finCreated1.commissionSnapshot,
      remunerationSnapshot: finCreated1.remunerationSnapshot,
    });
    db.docs.set('deliveries/LL-DEC-SW1/private/otp', { otpCode: '8181', merchantId: 'vendor_dec_1' });

    const podSw1 = await fetch(`${baseUrl}/api/deliveries/LL-DEC-SW1/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer courier-tok' },
      body: JSON.stringify({
        otpCode: '8181',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-DEC-SW1%2Fsig.png',
        signedByName: 'Client Dec 1',
      }),
    });
    assert.equal(podSw1.status, 200);
    const podSw1Body = await podSw1.json();
    assert.equal(podSw1Body.commissionApplied, false);
    assert.equal(podSw1Body.commissionAmountFCFA, 0);
    assert.equal(podSw1Body.walletCreditAmountFCFA, 2000);
    assert.equal(podSw1Body.commissionSnapshot.vendorCommissionEnabled, false);
    assert.equal(podSw1Body.commissionSnapshot.serviceFeeEnabled, false);
    assert.equal(podSw1Body.commissionSnapshot.vendorCommissionFCFA, 0);
    assert.equal(podSw1Body.commissionSnapshot.serviceFeeFCFA, 0);

    // Réactive commission livreur (5% sur frais de livraison uniquement) et passe une 2e course Option 3 payée en POD (LL-DEC-SW2)
    await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: true } }),
    });
    db.docs.set('payments/pay_dec_sw2', {
      id: 'pay_dec_sw2',
      orderDocId: 'LL-DEC-SW2',
      provider: 'saspay',
      providerReference: 'pay_dec_sw2',
      amountFCFA: 11000,
      currency: 'XOF',
      status: 'paid',
    });
    db.docs.set('deliveries/LL-DEC-SW2', {
      id: '#LL-DEC-SW2',
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
      clientName: 'Client Dec 2',
      status: 'en_cours',
      customerPaymentMode: 'full_online',
      deliveryFee: 1000,
      itemValueCOD: 10000,
      paymentStatus: 'paid',
      paymentId: 'pay_dec_sw2',
      paidAmountFCFA: 11000,
      remunerationSnapshot: {
        grossDeliveryFeeFCFA: 1000,
        courierGrossEarningFCFA: 1000,
        platformCommissionFCFA: 0,
        netCourierEarningFCFA: 1000,
      },
    });
    db.docs.set('deliveries/LL-DEC-SW2/private/otp', { otpCode: '8282', merchantId: 'vendor_dec_1' });
    const podSw2 = await fetch(`${baseUrl}/api/deliveries/LL-DEC-SW2/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer courier-tok' },
      body: JSON.stringify({
        otpCode: '8282',
        signatureDataUrl: '/api/pod/media?path=pod%2FLL-DEC-SW2%2Fsig.png',
        signedByName: 'Client Dec 2',
      }),
    });
    assert.equal(podSw2.status, 200);
    const podSw2Body = await podSw2.json();
    assert.equal(podSw2Body.commissionAmountFCFA, 50);
    assert.equal(podSw2Body.walletCreditAmountFCFA, 950);
    assert.equal(podSw2Body.commissionSnapshot.vendorCommissionFCFA, 0);
    assert.equal(podSw2Body.commissionSnapshot.serviceFeeFCFA, 0);

    // 3) Commandes non livrées (echec / en_attente / en_cours) + ancienne commande sans snapshot + remboursement
    db.docs.set('deliveries/LL-DEC-LEGACY', {
      id: '#LL-DEC-LEGACY',
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
      status: 'livree',
      deliveryFee: 1500,
      itemValueCOD: 5000,
    });
    db.docs.set('deliveries/LL-DEC-FAIL', {
      id: '#LL-DEC-FAIL',
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
      status: 'echec',
      deliveryFee: 3000,
      itemValueCOD: 40000,
    });
    db.docs.set('deliveries/LL-DEC-ACTIVE', {
      id: '#LL-DEC-ACTIVE',
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
      status: 'en_cours',
      deliveryFee: 2000,
      itemValueCOD: 12000,
    });
    // Remboursement sandbox vérifié (référence + preuve officielle Storage + ventilation post-POD) sur LL-DEC-SW2
    const refundRes = await fetch(`${baseUrl}/api/admin/refunds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({
        targetUid: 'vendor_dec_1',
        orderId: 'LL-DEC-SW2',
        amountFCFA: 1000,
        reason: 'Geste commercial sandbox',
        idempotencyKey: 'refund_dec_test_1',
        externalRefundRef: 'EXT_DEC_TEST_1',
        proofUrl: 'https://firebasestorage.googleapis.com/v0/b/gen-lang-client-0654978401.firebasestorage.app/o/refund_proofs%2Fdec_test_1%2Fproof.pdf?alt=media',
        vendorReversalFCFA: 1000,
        courierReversalFCFA: 0,
        commissionReversalFCFA: 0,
      }),
    });
    assert.equal(refundRes.status, 201);

    // 4) Contrôle /api/admin/finance/summary (séparation stricte + 0% vendeur/service + estimations actives + zéro rétroactivité)
    const finSummary = await (
      await fetch(`${baseUrl}/api/admin/finance/summary`, {
        headers: { Authorization: 'Bearer admin-tok' },
      })
    ).json();
    assert.equal(finSummary.success, true);
    assert.equal(finSummary.kpis.deliveredCount, 3); // SW1, SW2, LEGACY
    assert.equal(finSummary.kpis.totalTurnoverCOD, 35000); // 20000 + 10000 + 5000 (exclut FAIL 40000 & ACTIVE 12000)
    assert.equal(finSummary.kpis.totalDeliveryFees, 4500); // 2000 + 1000 + 1500
    assert.equal(finSummary.kpis.totalPlatformCommissions, 50); // UNIQUEMENT SW2 (0 sur SW1, 0 rétroactif sur LEGACY)
    assert.equal(finSummary.kpis.totalVendorCommissions, 0);
    assert.equal(finSummary.kpis.totalServiceFees, 0);
    assert.equal(finSummary.kpis.estimatedPlatformCommissions, 100); // 5% sur ACTIVE (2000)
    assert.equal(finSummary.kpis.estimatedVendorCommissions, 0);
    assert.equal(finSummary.kpis.estimatedServiceFees, 0);
    assert.equal(finSummary.kpis.totalCourierEarnings, 4450); // 2000 (SW1) + 950 (SW2) + 1500 (LEGACY)
    assert.equal(finSummary.kpis.totalRefundsFCFA, 1000);

    // Cohérence stricte wallet livreur vs grand livre courier_wallet_transactions (pour les courses POD électroniques)
    const courierWallet = db.docs.get('users/courier_dec_1')?.courierWalletBalanceFCFA;
    const podLedgerSum = ['crwt_pod_LL-DEC-SW1', 'crwt_pod_LL-DEC-SW2']
      .map((id) => Number(db.docs.get(`courier_wallet_transactions/${id}`)?.amountFCFA || 0))
      .reduce((a, b) => a + b, 0);
    assert.equal(courierWallet, 2950);
    assert.equal(podLedgerSum, 2950);

    // 5) Contrôle /api/admin/merchants/:uid/details (exclut non livrées et non confirmées)
    const merchantDetail = await (
      await fetch(`${baseUrl}/api/admin/merchants/vendor_dec_1/details`, {
        headers: { Authorization: 'Bearer admin-tok' },
      })
    ).json();
    assert.equal(merchantDetail.success, true);
    assert.equal(merchantDetail.stats.totalOrders, 5);
    assert.equal(merchantDetail.stats.deliveredOrders, 3);
    assert.equal(merchantDetail.stats.failedOrCancelledOrders, 1);
    assert.equal(merchantDetail.stats.totalSalesCOD, 35000);
    assert.equal(merchantDetail.stats.totalDeliveryFees, 4500);
    assert.equal(merchantDetail.stats.allOrdersSalesCOD, 87000); // inclut FAIL + ACTIVE
    assert.equal(merchantDetail.stats.allOrdersDeliveryFees, 9500);
    assert.equal(merchantDetail.stats.totalCommissions, 0);
    assert.equal(merchantDetail.stats.totalServiceFees, 0);
    assert.equal(merchantDetail.stats.netVendorRevenue, 35000);

    // 6) Vérification des défauts production obligatoires et séparation UI admin/vendeur
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionPercent, 0);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeeEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeePercent, 0);
    assert.deepEqual(mergePlatformConfigBundle().commissions, {
      ...DEFAULT_PLATFORM_CONFIG_BUNDLE.commissions,
      commissionCollectionMode: 'prepaid_wallet',
    });

    const vendeurReportsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/VendeurReports.tsx'), 'utf8');
    const vendeurSettingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/VendeurSettings.tsx'), 'utf8');
    const adminPricingSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/admin/AdminPricingFinancePanel.tsx'), 'utf8');
    assert.equal(vendeurReportsSrc.includes('vendorCommissionEnabled'), true);
    assert.equal(vendeurSettingsSrc.includes('vendorCommissionEnabled'), true);
    assert.equal(adminPricingSrc.includes('handleToggleCommissionMechanism'), true);
    assert.equal(adminPricingSrc.includes("'vendorCommissionEnabled'"), true);
    assert.equal(adminPricingSrc.includes("'serviceFeeEnabled'"), true);
  });

  await t.test('16. Rémunération individuelle des livreurs de bout en bout (auto-dispatch, assignation, réattribution, bonus/malus/min, idempotence POD, immutabilité livree)', async (tInd) => {
    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    invalidatePlatformConfigCache(db as any);

    const cfgOn = structuredClone(DEFAULT_PLATFORM_CONFIG_BUNDLE);
    cfgOn.commissions.commissionEnabled = true;
    cfgOn.commissions.platformCommissionPercent = 5;
    db.docs.set('system_config/platform_settings', cfgOn);

    db.docs.set('users/vendor_ind_1', {
      uid: 'vendor_ind_1',
      role: 'vendeur',
      fullName: 'Boutique Indiv',
      storeName: 'Boutique Indiv',
      email: 'vendor-ind@livralink.bj',
      phone: '+22997006100',
      accountStatus: 'actif',
    });

    const nowMs = Date.now();
    db.docs.set('users/courier_gen', {
      uid: 'courier_gen',
      role: 'livreur',
      fullName: 'Coursier Général',
      email: 'c-gen@livralink.bj',
      phone: '+22997006201',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_ligne',
      isAvailable: true,
      locationLat: 6.3654,
      locationLng: 2.4183,
      locationUpdatedAt: new Date(nowMs).toISOString(),
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
    });

    db.docs.set('users/courier_indiv_a', {
      uid: 'courier_indiv_a',
      role: 'livreur',
      fullName: 'Coursier Indiv A',
      email: 'c-inda@livralink.bj',
      phone: '+22997006202',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_ligne',
      isAvailable: true,
      locationLat: 6.3655,
      locationLng: 2.4184,
      locationUpdatedAt: new Date(nowMs).toISOString(),
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
      remunerationConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 150,
        customMinEarningFCFA: 500,
        customFixedBonusFCFA: 300,
        bonusFCFA: 200,
        malusFCFA: 100,
        malusReason: 'Retard précédent',
        customCommissionRatePercent: 2,
      },
    });

    db.docs.set('users/courier_indiv_b', {
      uid: 'courier_indiv_b',
      role: 'livreur',
      fullName: 'Coursier Indiv B',
      email: 'c-indb@livralink.bj',
      phone: '+22997006203',
      isKycVerified: true,
      kycStatus: 'valide',
      status: 'en_ligne',
      isAvailable: true,
      locationLat: 6.366,
      locationLng: 2.419,
      locationUpdatedAt: new Date(nowMs).toISOString(),
      walletBalanceFCFA: 0,
      totalDeliveries: 0,
      remunerationConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 120,
        customMinEarningFCFA: 1500,
        customFixedBonusFCFA: 0,
        bonusFCFA: 50,
        malusFCFA: 0,
      },
    });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'admin-tok') return { uid: 'admin_ind', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      if (tok === 'gen-tok') return { uid: 'courier_gen', email: 'c-gen@livralink.bj', email_verified: true };
      if (tok === 'inda-tok') return { uid: 'courier_indiv_a', email: 'c-inda@livralink.bj', email_verified: true };
      if (tok === 'indb-tok') return { uid: 'courier_indiv_b', email: 'c-indb@livralink.bj', email_verified: true };
      throw new Error('Unauthorized');
    });

    const prevSalt = process.env.OTP_SECRET_SALT;
    process.env.OTP_SECRET_SALT = TEST_HMAC_SECRET;

    tInd.after(async () => {
      if (prevSalt === undefined) delete process.env.OTP_SECRET_SALT;
      else process.env.OTP_SECRET_SALT = prevSalt;
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    const preAssignGeneralSnapshot = calculateCourierRemuneration({
      deliveryFeeFCFA: 2000,
      distanceKm: 10,
      generalConfig: cfgOn.courierRemuneration,
      commissionsConfig: cfgOn.commissions,
      pricingConfig: cfgOn.pricing,
    });
    assert.equal(preAssignGeneralSnapshot.usedGeneralTariff, true);
    assert.equal(preAssignGeneralSnapshot.netCourierEarningFCFA, 1900);

    // 1) Auto-dispatch acceptée par un livreur au tarif général (Option 2 payée en ligne)
    db.docs.set('deliveries/LL-IND-GEN', {
      id: '#LL-IND-GEN',
      merchantId: 'vendor_ind_1',
      status: 'en_attente',
      dispatchState: 'offering',
      targetCourierId: 'courier_gen',
      offerExpiresAt: nowMs + 60_000,
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      distanceKm: 10,
      itemValueCOD: 10000,
      pickupLocation: { commune: 'Cotonou - Haie Vive', coordinates: [6.3654, 2.4183] },
      dropoffLocation: { commune: 'Cotonou - Cadjehoun', coordinates: [6.36, 2.4] },
      remunerationSnapshot: preAssignGeneralSnapshot,
    });
    db.docs.set('deliveries/LL-IND-GEN/private/otp', { otpCode: '1111', merchantId: 'vendor_ind_1' });

    const accGen = await respondToDeliveryOffer(db as any, {
      orderDocId: 'LL-IND-GEN',
      courierUid: 'courier_gen',
      action: 'accept',
      nowMs,
    });
    assert.equal(accGen.success, true);
    assert.equal(accGen.remunerationSnapshot?.usedGeneralTariff, true);
    assert.equal(accGen.remunerationSnapshot?.netCourierEarningFCFA, 1900);
    assert.equal(accGen.remunerationSnapshot?.platformCommissionFCFA, 100);

    db.docs.get('deliveries/LL-IND-GEN')!.status = 'en_cours';
    const podGenRes = await fetch(`${baseUrl}/api/deliveries/LL-IND-GEN/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer gen-tok' },
      body: JSON.stringify({ otpCode: '1111', signatureDataUrl: '/api/pod/media?path=pod%2FLL-IND-GEN%2Fsig.png', signedByName: 'Client' }),
    });
    assert.equal(podGenRes.status, 200);
    const podGenBody = await podGenRes.json();
    assert.equal(podGenBody.walletCreditAmountFCFA, 1900);
    assert.equal(podGenBody.commissionAmountFCFA, 100);
    assert.equal(db.docs.get('users/courier_gen')!.courierWalletBalanceFCFA, 1900);

    // 2) Auto-dispatch avec notification personnalisée + acceptation par livreur au tarif individuel A (2% comm, bonus, malus)
    // Eligible = 10 * 150 = 1500 ; comm 2% = 30 ; netBase = 1470 ; +300 fixed +200 bonus -100 malus = 1870
    db.docs.set('deliveries/LL-IND-AUTO', {
      id: '#LL-IND-AUTO',
      merchantId: 'vendor_ind_1',
      status: 'en_attente',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      distanceKm: 10,
      itemValueCOD: 10000,
      pickupLocation: { commune: 'Cotonou - Haie Vive', coordinates: [6.3654, 2.4183] },
      dropoffLocation: { commune: 'Cotonou - Cadjehoun', coordinates: [6.36, 2.4] },
      remunerationSnapshot: preAssignGeneralSnapshot,
    });
    db.docs.set('deliveries/LL-IND-AUTO/private/otp', { otpCode: '2222', merchantId: 'vendor_ind_1' });
    // Rendre courier_indiv_a cible préférée pour le dispatch
    const dispatchRes = await startOrRelaunchDeliveryDispatch(db as any, {
      orderDocId: 'LL-IND-AUTO',
      callerUid: 'vendor_ind_1',
      preferredCourierId: 'courier_indiv_a',
      nowMs,
    });
    assert.equal(dispatchRes.targetCourierId, 'courier_indiv_a');
    const offerNotifs = Array.from(db.docs.entries())
      .filter(([k, v]) => k.startsWith('notifications/notif_offer_') && v.recipientId === 'courier_indiv_a' && v.orderDocId === 'LL-IND-AUTO')
      .map(([, v]) => v);
    assert.equal(offerNotifs.length >= 1, true);
    const normalizedOfferMsg = String(offerNotifs[0].message || '').replace(/\s+/g, ' ');
    assert.equal(normalizedOfferMsg.includes('Gain estimé'), true);
    assert.equal(normalizedOfferMsg.replace(/[^\d]/g, '').includes('1870'), true);

    const accIndA = await respondToDeliveryOffer(db as any, {
      orderDocId: 'LL-IND-AUTO',
      courierUid: 'courier_indiv_a',
      action: 'accept',
      nowMs,
    });
    assert.equal(accIndA.remunerationSnapshot?.usedGeneralTariff, false);
    assert.equal(accIndA.remunerationSnapshot?.courierId, 'courier_indiv_a');
    assert.equal(accIndA.remunerationSnapshot?.platformCommissionRatePercent, 2);
    assert.equal(accIndA.remunerationSnapshot?.platformCommissionFCFA, 30);
    assert.equal(accIndA.remunerationSnapshot?.fixedBonusFCFA, 300);
    assert.equal(accIndA.remunerationSnapshot?.bonusFCFA, 200);
    assert.equal(accIndA.remunerationSnapshot?.malusFCFA, 100);
    assert.equal(accIndA.remunerationSnapshot?.netCourierEarningFCFA, 1870);
    assert.equal(accIndA.courier?.netEarningFCFA, 1870);

    db.docs.get('deliveries/LL-IND-AUTO')!.status = 'en_cours';
    const podAutoRes = await fetch(`${baseUrl}/api/deliveries/LL-IND-AUTO/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer inda-tok' },
      body: JSON.stringify({ otpCode: '2222', signatureDataUrl: '/api/pod/media?path=pod%2FLL-IND-AUTO%2Fsig.png', signedByName: 'Client' }),
    });
    assert.equal(podAutoRes.status, 200);
    const podAutoBody = await podAutoRes.json();
    assert.equal(podAutoBody.walletCreditAmountFCFA, 1870);
    assert.equal(podAutoBody.commissionAmountFCFA, 30);
    assert.equal(podAutoBody.commissionRatePercent, 2);

    // 3) Idempotence au POD : un second appel ne double pas le crédit portefeuille
    const podAutoDupRes = await fetch(`${baseUrl}/api/deliveries/LL-IND-AUTO/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer inda-tok' },
      body: JSON.stringify({ otpCode: '2222', signatureDataUrl: '/api/pod/media?path=pod%2FLL-IND-AUTO%2Fsig.png', signedByName: 'Client' }),
    });
    assert.equal(podAutoDupRes.status === 200 || podAutoDupRes.status === 409, true);
    assert.equal(db.docs.get('users/courier_indiv_a')!.courierWalletBalanceFCFA, 1870);

    // 4) Assignation administrative directe à courier_indiv_a + POD
    db.docs.get('users/courier_indiv_a')!.status = 'en_ligne';
    db.docs.get('users/courier_indiv_a')!.isAvailable = true;
    db.docs.set('deliveries/LL-IND-ASSIGN', {
      id: '#LL-IND-ASSIGN',
      merchantId: 'vendor_ind_1',
      status: 'en_attente',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      distanceKm: 10,
      pickupLocation: { commune: 'Cotonou' },
      dropoffLocation: { commune: 'Calavi' },
      remunerationSnapshot: preAssignGeneralSnapshot,
    });
    db.docs.set('deliveries/LL-IND-ASSIGN/private/otp', { otpCode: '3333', merchantId: 'vendor_ind_1' });
    const assignRes = await fetch(`${baseUrl}/api/admin/deliveries/LL-IND-ASSIGN/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ courierId: 'courier_indiv_a' }),
    });
    assert.equal(assignRes.status, 200);
    const assignBody = await assignRes.json();
    assert.equal(assignBody.remunerationSnapshot.usedGeneralTariff, false);
    assert.equal(assignBody.remunerationSnapshot.netCourierEarningFCFA, 1870);
    assert.equal(assignBody.remunerationSnapshot.platformCommissionFCFA, 30);
    assert.equal(assignBody.courier.netEarningFCFA, 1870);

    db.docs.get('deliveries/LL-IND-ASSIGN')!.status = 'en_cours';
    const podAssignRes = await fetch(`${baseUrl}/api/deliveries/LL-IND-ASSIGN/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer inda-tok' },
      body: JSON.stringify({ otpCode: '3333', signatureDataUrl: '/api/pod/media?path=pod%2FLL-IND-ASSIGN%2Fsig.png', signedByName: 'Client' }),
    });
    assert.equal(podAssignRes.status, 200);
    const podAssignBody = await podAssignRes.json();
    assert.equal(podAssignBody.walletCreditAmountFCFA, 1870);
    assert.equal(db.docs.get('users/courier_indiv_a')!.courierWalletBalanceFCFA, 3740);

    // 5) Réattribution de courier_indiv_a -> courier_indiv_b (plancher 1500 protège contre 5%, zéro fuite de malus/bonus de A)
    db.docs.set('deliveries/LL-IND-REASSIGN', {
      id: '#LL-IND-REASSIGN',
      merchantId: 'vendor_ind_1',
      status: 'assignee',
      courierId: 'courier_indiv_a',
      courierName: 'Coursier Indiv A',
      customerPaymentMode: 'delivery_fee_online',
      paymentStatus: 'paid',
      paidAmountFCFA: 2000,
      deliveryFee: 2000,
      distanceKm: 10,
      remunerationSnapshot: assignBody.remunerationSnapshot,
    });
    db.docs.set('deliveries/LL-IND-REASSIGN/private/otp', { otpCode: '4444', merchantId: 'vendor_ind_1' });
    const reassignRes = await fetch(`${baseUrl}/api/admin/deliveries/LL-IND-REASSIGN/reassign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ courierId: 'courier_indiv_b', reason: 'Panne moto du coursier A' }),
    });
    assert.equal(reassignRes.status, 200);
    const reassignBody = await reassignRes.json();
    assert.equal(reassignBody.remunerationSnapshot.courierId, 'courier_indiv_b');
    assert.equal(reassignBody.remunerationSnapshot.minEarningFCFA, 1500);
    assert.equal(reassignBody.remunerationSnapshot.eligibleBasePayFCFA, 1500);
    assert.equal(reassignBody.remunerationSnapshot.fixedBonusFCFA, 0);
    assert.equal(reassignBody.remunerationSnapshot.malusFCFA, 0);
    assert.equal(reassignBody.remunerationSnapshot.malusReason ?? null, null);
    assert.equal(reassignBody.remunerationSnapshot.bonusFCFA, 50);
    assert.equal(reassignBody.remunerationSnapshot.platformCommissionFCFA, 0); // plancher 1500 respecté
    assert.equal(reassignBody.remunerationSnapshot.netCourierEarningFCFA, 1550);

    db.docs.get('deliveries/LL-IND-REASSIGN')!.status = 'en_cours';
    const podReassignRes = await fetch(`${baseUrl}/api/deliveries/LL-IND-REASSIGN/complete-pod`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer indb-tok' },
      body: JSON.stringify({ otpCode: '4444', signatureDataUrl: '/api/pod/media?path=pod%2FLL-IND-REASSIGN%2Fsig.png', signedByName: 'Client' }),
    });
    assert.equal(podReassignRes.status, 200);
    const podReassignBody = await podReassignRes.json();
    assert.equal(podReassignBody.walletCreditAmountFCFA, 1550);
    assert.equal(podReassignBody.commissionAmountFCFA, 0);
    assert.equal(db.docs.get('deliveries/LL-IND-REASSIGN')!.remunerationSnapshot.malusReason ?? null, null);

    // 6) Réattribution de courier_indiv_a -> courier_gen (retour tarif général, zéro fuite de A)
    db.docs.set('deliveries/LL-IND-REASSIGN-GEN', {
      id: '#LL-IND-REASSIGN-GEN',
      merchantId: 'vendor_ind_1',
      status: 'assignee',
      courierId: 'courier_indiv_a',
      deliveryFee: 2000,
      distanceKm: 10,
      remunerationSnapshot: assignBody.remunerationSnapshot,
    });
    const reassignGenRes = await fetch(`${baseUrl}/api/admin/deliveries/LL-IND-REASSIGN-GEN/reassign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ courierId: 'courier_gen', reason: 'Retour tarif général' }),
    });
    assert.equal(reassignGenRes.status, 200);
    const reassignGenBody = await reassignGenRes.json();
    assert.equal(reassignGenBody.remunerationSnapshot.usedGeneralTariff, true);
    assert.equal(reassignGenBody.remunerationSnapshot.fixedBonusFCFA, 0);
    assert.equal(reassignGenBody.remunerationSnapshot.malusFCFA, 0);
    assert.equal(reassignGenBody.remunerationSnapshot.malusReason ?? null, null);
    assert.equal(reassignGenBody.remunerationSnapshot.netCourierEarningFCFA, 1900);

    // 7) commissionEnabled = false -> 0% commission même si customCommissionRatePercent = 2% est défini
    const cfgOff = structuredClone(DEFAULT_PLATFORM_CONFIG_BUNDLE);
    cfgOff.commissions.commissionEnabled = false;
    db.docs.set('system_config/platform_settings', cfgOff);
    invalidatePlatformConfigCache(db as any);
    db.docs.set('deliveries/LL-IND-OFF', {
      id: '#LL-IND-OFF',
      merchantId: 'vendor_ind_1',
      status: 'en_attente',
      deliveryFee: 2000,
      distanceKm: 10,
      remunerationSnapshot: preAssignGeneralSnapshot,
    });
    const assignOffRes = await fetch(`${baseUrl}/api/admin/deliveries/LL-IND-OFF/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ courierId: 'courier_indiv_a' }),
    });
    assert.equal(assignOffRes.status, 200);
    const assignOffBody = await assignOffRes.json();
    assert.equal(assignOffBody.remunerationSnapshot.platformCommissionFCFA, 0);
    assert.equal(assignOffBody.remunerationSnapshot.netCourierEarningFCFA, 1900); // 1500 + 300 + 200 - 100

    // 8) Course déjà livrée : jamais réattribuable, jamais réassignable, jamais recalculée rétroactivement
    const snapshotBefore = structuredClone(db.docs.get('deliveries/LL-IND-AUTO')!.remunerationSnapshot);
    db.docs.get('users/courier_indiv_a')!.remunerationConfig.customPricePerKmFCFA = 999;
    const doneAssignRes = await fetch(`${baseUrl}/api/admin/deliveries/LL-IND-AUTO/assign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ courierId: 'courier_indiv_b' }),
    });
    assert.equal(doneAssignRes.status, 409);
    const doneReassignRes = await fetch(`${baseUrl}/api/admin/deliveries/LL-IND-AUTO/reassign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ courierId: 'courier_indiv_b', reason: 'Tentative interdite' }),
    });
    assert.equal(doneReassignRes.status, 409);
    assert.deepEqual(db.docs.get('deliveries/LL-IND-AUTO')!.remunerationSnapshot, snapshotBefore);
  });

  await t.test('17. Intégrité portefeuille (0 FCFA initial), sécurité RBAC, KYC strict et journalisation /api/admin/directory/user', async (tSec) => {
    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    invalidatePlatformConfigCache(db as any);

    // Vérification statique : aucun solde fictif de 10 000 FCFA à la création
    const adminConsoleSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/AdminConsole.tsx'), 'utf8');
    const appCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/AppContext.tsx'), 'utf8');
    assert.equal(/walletBalanceFCFA:\s*10000/.test(adminConsoleSrc), false);
    assert.equal(/walletBalanceFCFA:\s*10000/.test(appCtxSrc), false);

    // Administrateurs avec permissions partielles + un compte admin protégé
    db.docs.set('admins/admin_vendors_only', {
      uid: 'admin_vendors_only',
      email: 'vendors-mgr@livralink.bj',
      roleId: 'responsable_vendeurs',
      isActive: true,
    });
    db.docs.set('admins/admin_couriers_only', {
      uid: 'admin_couriers_only',
      email: 'couriers-mgr@livralink.bj',
      roleId: 'responsable_livreurs',
      isActive: true,
    });
    db.docs.set('users/protected_admin', {
      uid: 'protected_admin',
      role: 'admin',
      fullName: 'Root Admin',
      email: 'Pamphile.gbede@gmail.com',
    });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      if (tok === 'vendors-mgr-tok') return { uid: 'admin_vendors_only', email: 'vendors-mgr@livralink.bj', email_verified: true };
      if (tok === 'couriers-mgr-tok') return { uid: 'admin_couriers_only', email: 'couriers-mgr@livralink.bj', email_verified: true };
      if (tok === 'user-tok') return { uid: 'plain_user', email: 'plain@livralink.bj', email_verified: true };
      throw new Error('Unauthorized');
    });

    tSec.after(async () => {
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    const getAuditLogs = () =>
      Array.from(db.docs.entries())
        .filter(([k]) => k.startsWith('admin_audit_logs/'))
        .map(([, v]) => v);

    // 1) Non-admin rejeté (403)
    const nonAdminRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer user-tok' },
      body: JSON.stringify({ uid: 'c_no', role: 'livreur', fullName: 'Test No' }),
    });
    assert.equal(nonAdminRes.status, 403);

    // 2) Admin sans couriers.manage (responsable_vendeurs) ne peut pas créer de livreur
    const noCourierPermRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer vendors-mgr-tok' },
      body: JSON.stringify({ uid: 'c_denied', role: 'livreur', fullName: 'Denied Courier' }),
    });
    assert.equal(noCourierPermRes.status, 403);
    assert.equal((await noCourierPermRes.json()).code, 'RBAC_PERMISSION_DENIED');

    // 3) Admin sans vendors.manage (responsable_livreurs) ne peut pas créer de vendeur
    const noVendorPermRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ uid: 'v_denied', role: 'vendeur', fullName: 'Denied Vendor' }),
    });
    assert.equal(noVendorPermRes.status, 403);
    assert.equal((await noVendorPermRes.json()).code, 'RBAC_PERMISSION_DENIED');

    // 4) Création d'un compte role: 'admin' interdite (403)
    const adminCreateRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
      body: JSON.stringify({ uid: 'a_evil', role: 'admin', fullName: 'Evil Admin' }),
    });
    assert.equal(adminCreateRes.status, 403);

    // 5) Tentative de création avec walletBalanceFCFA: 10000 rejetée (400)
    const tamperCreateRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ uid: 'c_rich', role: 'livreur', fullName: 'Rich Courier', walletBalanceFCFA: 10000 }),
    });
    assert.equal(tamperCreateRes.status, 400);
    assert.equal((await tamperCreateRes.json()).code, 'INITIAL_WALLET_BALANCE_FORBIDDEN');
    assert.equal(db.docs.has('users/c_rich'), false);

    // 6) Tentative de création avec isKycVerified: true sans dossier KYC validé -> rejetée (403)
    const kycBypassCreateRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ uid: 'c_fake_kyc', role: 'livreur', fullName: 'Fake KYC', isKycVerified: true }),
    });
    assert.equal(kycBypassCreateRes.status, 403);
    assert.equal((await kycBypassCreateRes.json()).code, 'KYC_VALIDATION_REQUIRED');

    // 7) Création normale d'un livreur par responsable_livreurs -> 0 FCFA, isKycVerified: false, aucune écriture wallet artificielle
    const okCourierRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ uid: 'c_ok_1', role: 'livreur', fullName: 'Koffi Livreur', email: 'koffi@livralink.bj' }),
    });
    assert.equal(okCourierRes.status, 201);
    const createdCourier = db.docs.get('users/c_ok_1')!;
    assert.equal(createdCourier.courierWalletBalanceFCFA, 0);
    assert.equal(createdCourier.walletBalanceFCFA, undefined);
    assert.equal(createdCourier.isKycVerified, false);
    assert.equal(createdCourier.kycStatus, 'non_soumis');
    const artificialTx = Array.from(db.docs.keys()).filter((k) => k.startsWith('wallet_transactions/'));
    assert.equal(artificialTx.length, 0);

    // 8) Ré-émission POST sur un uid existant rejetée (409) pour protéger le solde existant
    db.docs.get('users/c_ok_1')!.courierWalletBalanceFCFA = 2500;
    const overwriteRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ uid: 'c_ok_1', role: 'livreur', fullName: 'Overwrite Attempt' }),
    });
    assert.equal(overwriteRes.status, 409);
    assert.equal(db.docs.get('users/c_ok_1')!.courierWalletBalanceFCFA, 2500);

    // 9) PATCH walletBalanceFCFA interdit (403)
    const patchWalletRes = await fetch(`${baseUrl}/api/admin/directory/user/c_ok_1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ walletBalanceFCFA: 50000 }),
    });
    assert.equal(patchWalletRes.status, 403);
    assert.equal((await patchWalletRes.json()).code, 'WALLET_MUTATION_FORBIDDEN');
    assert.equal(db.docs.get('users/c_ok_1')!.courierWalletBalanceFCFA, 2500);

    // 10) PATCH isKycVerified: true sans dossier KYC validé -> rejeté (403)
    const patchKycDeniedRes = await fetch(`${baseUrl}/api/admin/directory/user/c_ok_1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ isKycVerified: true }),
    });
    assert.equal(patchKycDeniedRes.status, 403);

    // 11) PATCH isKycVerified: true AVEC dossier KYC validé -> autorisé (200)
    db.docs.set('kyc/c_ok_1', { status: 'valide', isApproved: true, courierId: 'c_ok_1' });
    const patchKycOkRes = await fetch(`${baseUrl}/api/admin/directory/user/c_ok_1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer couriers-mgr-tok' },
      body: JSON.stringify({ isKycVerified: true, kycStatus: 'valide', fullName: 'Koffi Validé' }),
    });
    assert.equal(patchKycOkRes.status, 200);
    assert.equal(db.docs.get('users/c_ok_1')!.isKycVerified, true);
    assert.equal(db.docs.get('users/c_ok_1')!.fullName, 'Koffi Validé');

    // 12) PATCH / DELETE d'un livreur par responsable_vendeurs -> rejeté (403)
    const crossPatchRes = await fetch(`${baseUrl}/api/admin/directory/user/c_ok_1`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer vendors-mgr-tok' },
      body: JSON.stringify({ status: 'suspendu' }),
    });
    assert.equal(crossPatchRes.status, 403);

    // 13) DELETE compte admin interdit (403)
    const delAdminRes = await fetch(`${baseUrl}/api/admin/directory/user/protected_admin`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer super-tok' },
    });
    assert.equal(delAdminRes.status, 403);

    // 14) Création + suppression vendeur autorisée par responsable_vendeurs + vérification recordAdminAuditLog
    const okVendorRes = await fetch(`${baseUrl}/api/admin/directory/user`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer vendors-mgr-tok' },
      body: JSON.stringify({ uid: 'v_ok_1', role: 'vendeur', fullName: 'Amina Vendeuse', storeName: 'Amina Shop' }),
    });
    assert.equal(okVendorRes.status, 201);
    assert.equal(db.docs.get('users/v_ok_1')!.vendorWalletBalanceFCFA, 0);
    assert.equal(db.docs.get('users/v_ok_1')!.walletBalanceFCFA, undefined);
    assert.equal(db.docs.get('users/v_ok_1')!.isKycVerified, false);

    const delVendorRes = await fetch(`${baseUrl}/api/admin/directory/user/v_ok_1`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer vendors-mgr-tok' },
    });
    assert.equal(delVendorRes.status, 200);
    assert.equal(db.docs.has('users/v_ok_1'), false);

    const logs = getAuditLogs();
    const actions = new Set(logs.map((l) => `${l.action}:${l.result}`));
    assert.equal(actions.has('PERMISSION_DENIED:couriers.manage:denied'), true);
    assert.equal(actions.has('PERMISSION_DENIED:vendors.manage:denied'), true);
    assert.equal(actions.has('DIRECTORY_WALLET_TAMPER_REJECTED:denied'), true);
    assert.equal(actions.has('DIRECTORY_WALLET_MUTATION_DENIED:denied'), true);
    assert.equal(actions.has('DIRECTORY_KYC_BYPASS_REJECTED:denied'), true);
    assert.equal(actions.has('DIRECTORY_USER_CREATED:success'), true);
    assert.equal(actions.has('DIRECTORY_USER_UPDATED:success'), true);
    assert.equal(actions.has('DIRECTORY_USER_DELETED:success'), true);
    for (const log of logs) {
      assert.equal(Boolean(log.adminUid && log.adminEmail && log.action && log.targetId && log.timestamp && log.createdAtMs && log.result), true);
    }
  });

  await t.test('18. FAQ Vendeur (4 combinaisons vendorCommissionEnabled x serviceFeeEnabled, indépendante de commissionEnabled livreur)', () => {
    const combos = [
      { vendorOn: false, serviceOn: false },
      { vendorOn: true, serviceOn: false },
      { vendorOn: false, serviceOn: true },
      { vendorOn: true, serviceOn: true },
    ];

    for (const { vendorOn, serviceOn } of combos) {
      const withCourierOff = buildVendorFaq2Content({
        commissionEnabled: false,
        platformCommissionPercent: 5,
        vendorCommissionEnabled: vendorOn,
        vendorCommissionPercent: 7,
        serviceFeeEnabled: serviceOn,
        serviceFeePercent: 3,
      });
      const withCourierOn = buildVendorFaq2Content({
        commissionEnabled: true,
        platformCommissionPercent: 19,
        vendorCommissionEnabled: vendorOn,
        vendorCommissionPercent: 7,
        serviceFeeEnabled: serviceOn,
        serviceFeePercent: 3,
      });
      // Strictement identique quel que soit l'état de la commission livreur
      assert.deepEqual(withCourierOff, withCourierOn);

      const joined = `${withCourierOff.answer} ${withCourierOff.keyPoints.join(' ')}`;
      assert.equal(joined.includes('19%'), false);
      // Aucune promesse de gratuité permanente
      assert.equal(/gratuit.{0,20}(toujours|jamais|permanen|à vie)/i.test(joined), false);

      if (vendorOn) {
        assert.equal(joined.includes('Commission vendeur actuellement active (7%'), true);
      } else {
        assert.equal(joined.includes('Commission vendeur actuellement inactive'), true);
      }

      if (serviceOn) {
        assert.equal(joined.includes('Frais de service plateforme actuellement actifs (3%'), true);
      } else {
        assert.equal(joined.includes('Frais de service plateforme actuellement inactifs'), true);
      }
    }

    // Vérification source : VendeurFAQSection ne lit plus commissionEnabled / platformCommissionPercent
    const faqSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/vendeur/VendeurFAQSection.tsx'), 'utf8');
    assert.equal(faqSrc.includes('buildVendorFaq2Content'), true);
    assert.equal(faqSrc.includes('commissions?.commissionEnabled'), false);
    assert.equal(faqSrc.includes('commissions?.platformCommissionPercent'), false);
  });

  await t.test('19. Statistiques livreur (sans non-confirmés ni double comptage), priorité courierCommissionPercent, estimations personnalisées et e-mail bienvenue dynamique', async (tSec2) => {
    // A. Priorité resolveEffectiveCourierCommissionRate & mergePlatformConfigBundle
    assert.equal(
      resolveEffectiveCourierCommissionRate({
        commissionsConfig: { commissionEnabled: false, platformCommissionPercent: 5, courierCommissionPercent: 12 },
      }).ratePercent,
      0
    );
    assert.equal(
      resolveEffectiveCourierCommissionRate({
        commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5, courierCommissionPercent: 12 },
      }).ratePercent,
      5 // platformCommissionPercent explicite prioritaire sur l'ancien courierCommissionPercent
    );
    assert.equal(
      resolveEffectiveCourierCommissionRate({
        commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 0, courierCommissionPercent: 12 },
      }).ratePercent,
      0 // 0% explicite ne se fait pas écraser par le champ legacy
    );
    assert.equal(
      resolveEffectiveCourierCommissionRate({
        commissionsConfig: { commissionEnabled: true, courierCommissionPercent: 8 },
      }).ratePercent,
      8 // compatibilité ascendante lorsque platformCommissionPercent est absent
    );
    assert.equal(
      resolveEffectiveCourierCommissionRate({
        commissionsConfig: { commissionEnabled: true, platformCommissionPercent: 5, courierCommissionPercent: 12 },
        individualConfig: { useGeneralTariff: false, customCommissionRatePercent: 2 },
      }).ratePercent,
      2 // taux individuel livreur prioritaire sur le global
    );
    const mergedLegacy = mergePlatformConfigBundle({
      commissions: { commissionEnabled: true, courierCommissionPercent: 9 },
    });
    assert.equal(mergedLegacy.commissions.platformCommissionPercent, 9);
    const mergedCanonical = mergePlatformConfigBundle({
      commissions: { commissionEnabled: true, platformCommissionPercent: 5, courierCommissionPercent: 9 },
    });
    assert.equal(mergedCanonical.commissions.platformCommissionPercent, 5);

    // B. Statistiques livreur via helper ET endpoint GET /api/admin/couriers/:uid/details
    const unitStats = computeCourierDetailStats(
      [
        {
          _docId: 'ORD-CONF',
          id: '#ORD-CONF',
          status: 'livree',
          deliveryFee: 2000,
          walletCreditApplied: true,
          walletCreditAmountFCFA: 1900,
          commissionSnapshot: { calculatedOnConfirmation: true, commissionEnabled: true, platformCommissionFCFA: 100 },
          remunerationSnapshot: { confirmedAt: '2026-01-01T00:00:00Z', platformCommissionFCFA: 100, netCourierEarningFCFA: 1900 },
        },
        {
          _docId: 'ORD-UNCONF',
          id: '#ORD-UNCONF',
          status: 'livree',
          deliveryFee: 2000,
          // Snapshot non confirmé -> doit être exclu de totalCommissionPaid et ne pas être déduit des gains
          commissionSnapshot: { confirmationStatus: 'estimated', calculatedOnConfirmation: false, commissionEnabled: true, platformCommissionFCFA: 100 },
          remunerationSnapshot: { platformCommissionFCFA: 100, netCourierEarningFCFA: 1900 },
        },
        {
          _docId: 'ORD-ACTIVE',
          id: '#ORD-ACTIVE',
          status: 'en_cours',
          deliveryFee: 3000,
          commissionSnapshot: { confirmationStatus: 'estimated', platformCommissionFCFA: 150 },
        },
        {
          _docId: 'ORD-FAIL',
          id: '#ORD-FAIL',
          status: 'echec',
          deliveryFee: 1000,
        },
      ],
      [
        { id: 'wtx_comm_ORD-CONF', uid: 'c_stat', type: 'platform_commission', status: 'committed', orderDocId: 'ORD-CONF', amountFCFA: 100 },
        { id: 'wtx_comm_FAILED', uid: 'c_stat', type: 'platform_commission', status: 'failed', orderDocId: 'ORD-UNCONF', amountFCFA: 100 },
      ]
    );
    assert.equal(unitStats.totalMissions, 4);
    assert.equal(unitStats.completedDeliveries, 2);
    assert.equal(unitStats.cancelledOrFailedDeliveries, 1);
    assert.equal(unitStats.totalCommissionPaid, 100); // ORD-CONF compté une seule fois (pas 200 ni 300), ORD-UNCONF et failed exclus
    assert.equal(unitStats.totalEarningsFCFA, 3900); // 1900 (confirmé) + 2000 (sans déduction non confirmée)

    // C. Estimations financières actives personnalisées (vendeur + livreur) séparées des revenus réalisés
    const bundle = structuredClone(DEFAULT_PLATFORM_CONFIG_BUNDLE);
    bundle.commissions.commissionEnabled = true;
    bundle.commissions.platformCommissionPercent = 5;
    bundle.commissions.vendorCommissionEnabled = true;
    bundle.commissions.vendorCommissionPercent = 4;
    bundle.commissions.serviceFeeEnabled = true;
    bundle.commissions.serviceFeePercent = 1;

    const usersById = new Map<string, Record<string, any>>([
      ['v_custom', { commercialConfig: { customCommissionRatePercent: 10, fixedOrderFeeFCFA: 250, serviceFeePercent: 4 } }],
      ['c_custom', { remunerationConfig: { useGeneralTariff: false, customPricePerKmFCFA: 150, customMinEarningFCFA: 500, customCommissionRatePercent: 2 } }],
    ]);

    const kpis = computeFinanceSummaryMetrics({
      deliveries: [
        {
          docId: 'ACT-1',
          data: {
            merchantId: 'v_custom',
            courierId: 'c_custom',
            status: 'en_cours',
            deliveryFee: 2000,
            distanceKm: 10,
            itemValueCOD: 15000,
          },
        },
      ],
      transactions: [],
      refunds: [],
      bundle,
      usersById,
    });
    assert.equal(kpis.totalPlatformCommissions, 0);
    assert.equal(kpis.totalVendorCommissions, 0);
    assert.equal(kpis.totalServiceFees, 0);
    assert.equal(kpis.estimatedPlatformCommissions, 30); // 2% de min(2000, 1500) = 30
    assert.equal(kpis.estimatedVendorCommissions, 0); // verrouillé à 0% (P0-B)
    assert.equal(kpis.estimatedServiceFees, 0); // verrouillé à 0% (P0-B)

    // D. Endpoint GET /api/admin/couriers/:uid/details + absence de tarifs figés "100 FCFA/km net" / "100 F/km" dans server.ts
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    assert.equal(serverSrc.includes('100 FCFA/km'), false);
    assert.equal(serverSrc.includes('100 F/km'), false);

    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    invalidatePlatformConfigCache(db as any);
    db.docs.set('users/c_stat_http', { uid: 'c_stat_http', role: 'livreur', fullName: 'Stat Courier', walletBalanceFCFA: 1900 });
    db.docs.set('deliveries/ORD-HTTP-CONF', {
      id: '#ORD-HTTP-CONF',
      courierId: 'c_stat_http',
      status: 'livree',
      deliveryFee: 2000,
      walletCreditApplied: true,
      walletCreditAmountFCFA: 1900,
      commissionSnapshot: { calculatedOnConfirmation: true, commissionEnabled: true, platformCommissionFCFA: 100 },
      remunerationSnapshot: { confirmedAt: '2026-01-01T00:00:00Z', platformCommissionFCFA: 100, netCourierEarningFCFA: 1900 },
    });
    db.docs.set('deliveries/ORD-HTTP-UNCONF', {
      id: '#ORD-HTTP-UNCONF',
      courierId: 'c_stat_http',
      status: 'livree',
      deliveryFee: 2000,
      commissionSnapshot: { confirmationStatus: 'estimated', calculatedOnConfirmation: false, platformCommissionFCFA: 100 },
      remunerationSnapshot: { platformCommissionFCFA: 100, netCourierEarningFCFA: 1900 },
    });
    db.docs.set('wallet_transactions/wtx_comm_ORD-HTTP-CONF', {
      uid: 'c_stat_http',
      type: 'platform_commission',
      status: 'committed',
      orderDocId: 'ORD-HTTP-CONF',
      amountFCFA: 100,
    });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'admin-tok') return { uid: 'admin_s', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      throw new Error('Unauthorized');
    });
    tSec2.after(async () => {
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    const detailRes = await fetch(`${baseUrl}/api/admin/couriers/c_stat_http/details`, {
      headers: { Authorization: 'Bearer admin-tok' },
    });
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.stats.completedDeliveries, 2);
    assert.equal(detailBody.stats.totalCommissionPaid, 100);
    assert.equal(detailBody.stats.totalEarningsFCFA, 3900);
    assert.equal(detailBody.orders.every((o: any) => !('_docId' in o)), true);
  });

  await t.test('20. Mentions tarifaires dynamiques & distinction estimé/POD (LivreurSearchModal & UrgentMissionModal)', () => {
    const livreurModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/modals/LivreurSearchModal.tsx'),
      'utf8'
    );
    const urgentModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/modals/UrgentMissionModal.tsx'),
      'utf8'
    );

    assert.equal(/100\s*(F|FCFA)\/km/i.test(livreurModalSrc), false);
    assert.equal(/100\s*(F|FCFA)\/km/i.test(urgentModalSrc), false);
    assert.equal(/Revenu net garanti/i.test(urgentModalSrc), false);
    assert.equal(urgentModalSrc.includes('750 FCFA'), false);
    assert.equal(livreurModalSrc.includes('formatCourierDirectoryTariffLabel'), true);
    assert.equal(livreurModalSrc.includes('POD'), true);
    assert.equal(urgentModalSrc.includes('buildUrgentOfferEstimate'), true);
    assert.equal(urgentModalSrc.includes('estimé'), true);
    assert.equal(urgentModalSrc.includes('POD'), true);

    assert.equal(
      formatCourierDirectoryTariffLabel({ pricingConfig: { pricePerKmFCFA: 100 } }),
      'Tarif indicatif : 100 F/km'
    );
    assert.equal(
      formatCourierDirectoryTariffLabel({ pricingConfig: { pricePerKmFCFA: 150 } }),
      'Tarif indicatif : 150 F/km'
    );
    assert.equal(
      formatCourierDirectoryTariffLabel({ pricingConfig: { pricePerKmFCFA: 0 } }),
      'Tarif indicatif selon grille (avant POD)'
    );
    // Un vendeur ne doit pas voir le tarif interne individuel du livreur
    assert.equal(
      formatCourierDirectoryTariffLabel({
        pricingConfig: { pricePerKmFCFA: 150 },
        courierRemunerationConfig: { useGeneralTariff: false, customPricePerKmFCFA: 250 },
        isAdminViewer: false,
      }),
      'Tarif indicatif : 150 F/km'
    );
    // Un administrateur voit le barème individuel estimatif
    assert.equal(
      formatCourierDirectoryTariffLabel({
        pricingConfig: { pricePerKmFCFA: 150 },
        courierRemunerationConfig: { useGeneralTariff: false, customPricePerKmFCFA: 250 },
        isAdminViewer: true,
      }),
      'Barème individuel : 250 F/km (est.)'
    );

    const stdDefault = buildUrgentOfferEstimate({
      distanceKm: URGENT_PREVIEW_DISTANCE_KM,
      deliveryType: 'standard',
      pricingConfig: DEFAULT_PLATFORM_CONFIG_BUNDLE.pricing,
      commissionsConfig: DEFAULT_COMMISSIONS_CONFIG,
    });
    assert.equal(stdDefault.isEstimated, true);
    assert.equal(stdDefault.deliveryFeeFCFA, 750);
    assert.equal(stdDefault.commissionEnabled, false);
    assert.equal(stdDefault.commissionFCFA, 0);
    assert.equal(stdDefault.netCourierEarningFCFA, 750);

    const expressDefault = buildUrgentOfferEstimate({
      distanceKm: URGENT_PREVIEW_DISTANCE_KM,
      deliveryType: 'express',
      pricingConfig: DEFAULT_PLATFORM_CONFIG_BUNDLE.pricing,
      commissionsConfig: DEFAULT_COMMISSIONS_CONFIG,
    });
    assert.equal(expressDefault.deliveryFeeFCFA, 900);
    assert.equal(expressDefault.deliveryTypeSurchargeFCFA > 0, true);
    assert.equal(expressDefault.commissionFCFA, 0);
    assert.equal(expressDefault.netCourierEarningFCFA, 900);

    const updatedConfig = buildUrgentOfferEstimate({
      distanceKm: 8,
      deliveryType: 'standard',
      pricingConfig: {
        ...DEFAULT_PLATFORM_CONFIG_BUNDLE.pricing,
        pricePerKmFCFA: 150,
        distanceTiers: [{ id: 't1', label: 'Unique', minKm: 0, maxKm: null, ratePerKmFCFA: 150, fixedFeeFCFA: 0 }],
      },
      commissionsConfig: {
        ...DEFAULT_COMMISSIONS_CONFIG,
        commissionEnabled: true,
        platformCommissionPercent: 5,
      },
    });
    assert.equal(updatedConfig.effectiveRatePerKmFCFA, 150);
    assert.equal(updatedConfig.deliveryFeeFCFA, 1200);
    assert.equal(updatedConfig.commissionFCFA, 60);
    assert.equal(updatedConfig.netCourierEarningFCFA, 1140);

    const customCourier = buildUrgentOfferEstimate({
      distanceKm: 10,
      deliveryType: 'express',
      existingOrderDeliveryFeeFCFA: 2000,
      existingOrderPricePerKmFCFA: 200,
      individualRemunerationConfig: {
        useGeneralTariff: false,
        customPricePerKmFCFA: 150,
        customFixedBonusFCFA: 200,
        malusFCFA: 50,
        customCommissionRatePercent: 2,
      },
      commissionsConfig: {
        ...DEFAULT_COMMISSIONS_CONFIG,
        commissionEnabled: true,
        platformCommissionPercent: 5,
      },
    });
    assert.equal(customCourier.usesExistingOrder, true);
    assert.equal(customCourier.deliveryFeeFCFA, 2000);
    assert.equal(customCourier.usedGeneralTariff, false);
    assert.equal(customCourier.courierGrossEarningFCFA, 1500);
    assert.equal(customCourier.commissionRatePercent, 2);
    assert.equal(customCourier.commissionFCFA, 30);
    assert.equal(customCourier.netCourierEarningFCFA, 1620); // 1500 - 30 + 200 - 50
  });

  await t.test('21. Synchronisation client sécurisée (executeAdminDirectoryMutation & AppContext.tsx)', async () => {
    let state = [{ id: 'c1', status: 'en_ligne' }];
    const errors: string[] = [];
    let successCount = 0;

    // 1) 200 OK -> met à jour l'état local
    const okRes = await executeAdminDirectoryMutation({
      request: async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }),
      fallbackErrorMessage: 'fallback',
      networkErrorMessage: 'network',
      onSuccess: () => {
        successCount += 1;
        state = state.map((c) => ({ ...c, status: 'suspendu' }));
      },
      onError: (m) => errors.push(m),
    });
    assert.equal(okRes.ok, true);
    assert.equal(successCount, 1);
    assert.equal(state[0].status, 'suspendu');
    assert.equal(errors.length, 0);

    // 2) 403 avec message JSON -> état préservé, erreur serveur affichée
    const deniedRes = await executeAdminDirectoryMutation({
      request: async () => ({
        ok: false,
        status: 403,
        json: async () => ({ error: 'Permission insuffisante (couriers.manage).' }),
      }),
      fallbackErrorMessage: 'fallback',
      networkErrorMessage: 'network',
      onSuccess: () => {
        successCount += 1;
        state = [];
      },
      onError: (m) => errors.push(m),
    });
    assert.equal(deniedRes.ok, false);
    assert.equal(successCount, 1);
    assert.equal(state.length, 1);
    assert.equal(errors[0], 'Permission insuffisante (couriers.manage).');

    // 3) 500 sans JSON valide -> fallback utilisé, état préservé
    const err500 = await executeAdminDirectoryMutation({
      request: async () => ({
        ok: false,
        status: 500,
        json: async () => {
          throw new Error('invalid json');
        },
      }),
      fallbackErrorMessage: 'Erreur serveur fallback',
      networkErrorMessage: 'network',
      onSuccess: () => {
        state = [];
      },
      onError: (m) => errors.push(m),
    });
    assert.equal(err500.ok, false);
    assert.equal(state.length, 1);
    assert.equal(errors[1], 'Erreur serveur fallback');

    // 4) Erreur réseau -> état préservé, message réseau affiché
    const netErr = await executeAdminDirectoryMutation({
      request: async () => {
        throw new Error('Failed to fetch');
      },
      fallbackErrorMessage: 'fallback',
      networkErrorMessage: 'Erreur réseau',
      onSuccess: () => {
        state = [];
      },
      onError: (m) => errors.push(m),
    });
    assert.equal(netErr.ok, false);
    assert.equal(state.length, 1);
    assert.equal(errors[2], 'Erreur réseau');

    // Vérification source : les 4 fonctions cibles (+ deleteDelivery) utilisent executeAdminDirectoryMutation sans catch {}
    const appCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/AppContext.tsx'), 'utf8');
    const extractFnBody = (src: string, marker: string) => {
      const start = src.indexOf(marker);
      assert.notEqual(start, -1, `Introuvable: ${marker}`);
      return src.slice(start, start + 1400);
    };
    for (const marker of [
      'const toggleCourierStatus = async',
      'const deleteDelivery = async',
      'const deleteCourier = async',
      'const deleteMerchant = async',
      'const toggleMerchantStatus = async',
    ]) {
      const snippet = extractFnBody(appCtxSrc, marker);
      assert.equal(snippet.includes('executeAdminDirectoryMutation'), true, `${marker} doit utiliser executeAdminDirectoryMutation`);
      assert.equal(/catch\s*\{\s*\}/.test(snippet), false, `${marker} ne doit pas contenir de catch {} silencieux`);
    }

    const merchantsPanelSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/admin/AdminMerchantsPanel.tsx'),
      'utf8'
    );
    const kycToggleSnippet = extractFnBody(merchantsPanelSrc, 'const toggleMerchantKyc = async');
    assert.equal(/catch\s*\{\s*\}/.test(kycToggleSnippet), false);
    assert.equal(kycToggleSnippet.includes("'error'"), true);
  });

  await t.test('22. Durcissement /api/admin/merchants/:uid & /api/admin/couriers/:uid (anti-admin, rôle, wallet, KYC) et défauts financiers', async (tSec3) => {
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionPercent, 0);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeeEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeePercent, 0);

    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    db.docs.set('users/admin_target', { uid: 'admin_target', role: 'admin', fullName: 'Admin Target', email: 'a@livralink.bj' });
    db.docs.set('users/vendor_target', { uid: 'vendor_target', role: 'vendeur', fullName: 'Vendor Target', storeName: 'Shop', isKycVerified: false, walletBalanceFCFA: 0 });
    db.docs.set('users/courier_target', { uid: 'courier_target', role: 'livreur', fullName: 'Courier Target', isKycVerified: false, walletBalanceFCFA: 0 });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      throw new Error('Unauthorized');
    });
    tSec3.after(async () => {
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' };

    // Route vendeur ne peut pas modifier un admin ni un livreur
    const mAdmin = await fetch(`${baseUrl}/api/admin/merchants/admin_target`, { method: 'PATCH', headers, body: JSON.stringify({ accountStatus: 'suspendu' }) });
    assert.equal(mAdmin.status, 403);
    assert.equal((await mAdmin.json()).code, 'ADMIN_MUTATION_FORBIDDEN');

    const mCourier = await fetch(`${baseUrl}/api/admin/merchants/courier_target`, { method: 'PATCH', headers, body: JSON.stringify({ storeName: 'Hack' }) });
    assert.equal(mCourier.status, 403);
    assert.equal((await mCourier.json()).code, 'INVALID_TARGET_ROLE');

    // Route vendeur bloque walletBalanceFCFA et KYC sans dossier validé
    const mWallet = await fetch(`${baseUrl}/api/admin/merchants/vendor_target`, { method: 'PATCH', headers, body: JSON.stringify({ walletBalanceFCFA: 50000 }) });
    assert.equal(mWallet.status, 403);
    assert.equal((await mWallet.json()).code, 'WALLET_MUTATION_FORBIDDEN');
    assert.equal(db.docs.get('users/vendor_target')!.walletBalanceFCFA, 0);

    const mKycBypass = await fetch(`${baseUrl}/api/admin/merchants/vendor_target`, { method: 'PATCH', headers, body: JSON.stringify({ isVerified: true }) });
    assert.equal(mKycBypass.status, 403);
    assert.equal((await mKycBypass.json()).code, 'KYC_VALIDATION_REQUIRED');

    // Avec dossier KYC validé, la route vendeur accepte isKycVerified: true
    db.docs.set('kyc/vendor_target', { id: 'vendor_target', userId: 'vendor_target', status: 'valide' });
    const mKycOk = await fetch(`${baseUrl}/api/admin/merchants/vendor_target`, { method: 'PATCH', headers, body: JSON.stringify({ isKycVerified: true }) });
    assert.equal(mKycOk.status, 200);
    assert.equal(db.docs.get('users/vendor_target')!.isKycVerified, true);

    // Route livreur ne peut pas modifier un admin ni un vendeur, ni wallet, ni KYC
    const cAdmin = await fetch(`${baseUrl}/api/admin/couriers/admin_target`, { method: 'PATCH', headers, body: JSON.stringify({ accountStatus: 'suspendu' }) });
    assert.equal(cAdmin.status, 403);
    assert.equal((await cAdmin.json()).code, 'ADMIN_MUTATION_FORBIDDEN');

    const cVendor = await fetch(`${baseUrl}/api/admin/couriers/vendor_target`, { method: 'PATCH', headers, body: JSON.stringify({ accountStatus: 'suspendu' }) });
    assert.equal(cVendor.status, 403);
    assert.equal((await cVendor.json()).code, 'INVALID_TARGET_ROLE');

    const cWallet = await fetch(`${baseUrl}/api/admin/couriers/courier_target`, { method: 'PATCH', headers, body: JSON.stringify({ walletBalanceFCFA: 10000 }) });
    assert.equal(cWallet.status, 403);
    assert.equal((await cWallet.json()).code, 'WALLET_MUTATION_FORBIDDEN');

    const cKyc = await fetch(`${baseUrl}/api/admin/couriers/courier_target`, { method: 'PATCH', headers, body: JSON.stringify({ isKycVerified: true }) });
    assert.equal(cKyc.status, 403);
    assert.equal((await cKyc.json()).code, 'KYC_VALIDATION_REQUIRED');

    const remunAdmin = await fetch(`${baseUrl}/api/admin/couriers/admin_target/remuneration`, { method: 'PUT', headers, body: JSON.stringify({ useGeneralTariff: false }) });
    assert.equal(remunAdmin.status, 403);
    assert.equal((await remunAdmin.json()).code, 'INVALID_TARGET_ROLE');

    // Vérifier qu'au moins un audit log 'denied' a bien été créé
    const auditLogs = Array.from(db.docs.entries())
      .filter(([k]) => k.startsWith('admin_audit_logs/'))
      .map(([, v]) => v);
    assert.equal(auditLogs.some((l) => l.action === 'VENDOR_ROUTE_ADMIN_MUTATION_DENIED' && l.result === 'denied'), true);
    assert.equal(auditLogs.some((l) => l.action === 'VENDOR_KYC_BYPASS_REJECTED' && l.result === 'denied'), true);
    assert.equal(auditLogs.some((l) => l.action === 'COURIER_ROUTE_ADMIN_MUTATION_DENIED' && l.result === 'denied'), true);
  });

  await t.test('23. Transparence UI (Onboarding/KYC), champ wallet neutre, routage PATCH statut admin et préservation des snapshots', async (tSec4) => {
    // 1. Défauts financiers strictement préservés
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionPercent, 0);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeeEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeePercent, 0);

    // 2. OnboardingGuideModal : aucune promesse de gain net garanti ni tarif statique 100 FCFA / km
    const onboardingSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/modals/OnboardingGuideModal.tsx'),
      'utf8'
    );
    assert.equal(/gain net garanti/i.test(onboardingSrc), false);
    assert.equal(/100\s*FCFA\s*\/\s*km/i.test(onboardingSrc), false);
    assert.equal(/Prix garanti/i.test(onboardingSrc), false);
    assert.equal(onboardingSrc.includes('estimé'), true);
    assert.equal(onboardingSrc.includes('POD'), true);

    // 3. LivreurSearchModal : distinction claire vérifiés KYC vs KYC en cours
    const searchModalSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/modals/LivreurSearchModal.tsx'),
      'utf8'
    );
    assert.equal(searchModalSrc.includes('Tous les livreurs affichés sont vérifiés KYC'), false);
    assert.equal(searchModalSrc.includes('KYC en cours'), true);
    assert.equal(searchModalSrc.includes('verifiedCount'), true);
    assert.equal(searchModalSrc.includes('pendingKycCount'), true);

    // 4. AdminConsole : valeur neutre sur walletAmount + reset à l'ouverture + bouton désactivé si vide/<=0
    const adminConsoleSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/views/AdminConsole.tsx'),
      'utf8'
    );
    assert.equal(/walletAmount,\s*setWalletAmount\]\s*=\s*useState\(['"]10000['"]\)/.test(adminConsoleSrc), false);
    assert.equal(/walletAmount,\s*setWalletAmount\]\s*=\s*useState\(['"]['"]\)/.test(adminConsoleSrc), true);
    assert.equal(adminConsoleSrc.includes('const openWalletModal ='), true);
    assert.equal(adminConsoleSrc.includes('disabled={!walletAmount.trim() || Number(walletAmount) <= 0}'), true);

    // 5. AppContext : persistNonPodStatus passe par PATCH /api/deliveries/:id pour les superviseurs
    const appCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/AppContext.tsx'), 'utf8');
    const persistIdx = appCtxSrc.indexOf('persistNonPodStatus:');
    assert.notEqual(persistIdx, -1);
    const persistSnippet = appCtxSrc.slice(persistIdx, persistIdx + 900);
    assert.equal(persistSnippet.includes('if (isSupervisory)'), true);
    assert.equal(persistSnippet.includes("method: 'PATCH'"), true);
    assert.equal(persistSnippet.includes('/api/deliveries/${encodeURIComponent(docId)}'), true);

    // 6. Sandbox HTTP PATCH /api/deliveries/:orderId (statut/note admin seul préserve tarif & snapshots)
    const serverMod = await import('../../server');
    const { baseUrl, close } = await startSandboxServer();
    const db = new CommissionSandboxFirestore();
    db.docs.set('admins/admin_kyc_only', {
      uid: 'admin_kyc_only',
      email: 'kyc-only@livralink.bj',
      roleId: 'responsable_kyc',
      isActive: true,
    });
    const originalPricingSnapshot = {
      finalDeliveryFeeFCFA: 777,
      distanceKm: 2.5,
      source: 'server',
      computedAt: 1700000000000,
    };
    const originalRemunerationSnapshot = {
      grossCourierFeeFCFA: 777,
      netCourierFeeFCFA: 777,
      commissionEnabled: false,
    };
    const originalCommissionSnapshot = {
      enabled: false,
      ratePercent: 5,
      amountFCFA: 0,
    };
    db.docs.set('deliveries/deliv_status_23', {
      id: 'deliv_status_23',
      merchantId: 'vendor_23',
      courierId: 'courier_23',
      clientName: 'Client 23',
      clientPhone: '+22997000023',
      itemDescription: 'Colis fragile',
      pickupLocation: { name: 'Boutique 23', commune: 'Cotonou', address: 'Haie Vive', lat: 6.356, lng: 2.398 },
      dropoffLocation: { name: 'Client 23', commune: 'Cotonou', address: 'Fidjrossè', lat: 6.365, lng: 2.372 },
      distanceKm: 2.5,
      itemWeightKg: 1,
      itemValueCOD: 3000,
      deliveryFee: 777,
      totalCustomerPayable: 3777,
      deliveryType: 'standard',
      vehicleCategory: 'moto',
      status: 'en_cours',
      pricingSnapshot: originalPricingSnapshot,
      remunerationSnapshot: originalRemunerationSnapshot,
      commissionSnapshot: originalCommissionSnapshot,
    });
    db.docs.set('priority_missions/deliv_status_23', {
      id: 'deliv_status_23',
      orderId: 'deliv_status_23',
      merchantId: 'vendor_23',
      courierId: 'courier_23',
      fee: 777,
      cod: 3000,
      status: 'en_cours',
    });

    serverMod.setFirestoreAdminForTests(db as any);
    serverMod.setTokenVerifierForTests(async (tok: string) => {
      if (tok === 'super-tok') return { uid: 'super_1', email: 'Pamphile.gbede@gmail.com', email_verified: true, admin: true };
      if (tok === 'kyc-tok') return { uid: 'admin_kyc_only', email: 'kyc-only@livralink.bj', email_verified: true, admin: true };
      throw new Error('Unauthorized');
    });
    tSec4.after(async () => {
      serverMod.setFirestoreAdminForTests(null);
      serverMod.setTokenVerifierForTests(null);
      await close();
    });

    // Admin sans permission d'arbitrage livraison -> 403
    const deniedRes = await fetch(`${baseUrl}/api/deliveries/deliv_status_23`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer kyc-tok' },
      body: JSON.stringify({ status: 'echec', statusNote: 'Test non autorisé' }),
    });
    assert.equal(deniedRes.status, 403);
    assert.equal((await deniedRes.json()).code, 'RBAC_PERMISSION_DENIED');

    // Tentative de clôture livree via PATCH -> 409 POD_ENDPOINT_REQUIRED
    const podBypassRes = await fetch(`${baseUrl}/api/deliveries/deliv_status_23`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
      body: JSON.stringify({ status: 'livree' }),
    });
    assert.equal(podBypassRes.status, 409);
    assert.equal((await podBypassRes.json()).code, 'POD_ENDPOINT_REQUIRED');

    // Mise à jour statut/note par super admin -> 200, statut et mission synchronisés, tarif & snapshots préservés
    const okRes = await fetch(`${baseUrl}/api/deliveries/deliv_status_23`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer super-tok' },
      body: JSON.stringify({ status: 'echec', statusNote: 'Litige arbitré : client absent' }),
    });
    assert.equal(okRes.status, 200);
    const updatedDeliv = db.docs.get('deliveries/deliv_status_23')!;
    const updatedMission = db.docs.get('priority_missions/deliv_status_23')!;
    assert.equal(updatedDeliv.status, 'echec');
    assert.equal(updatedDeliv.statusNote, 'Litige arbitré : client absent');
    assert.equal(updatedDeliv.deliveryFee, 777);
    assert.equal(updatedDeliv.totalCustomerPayable, 3777);
    assert.deepEqual(updatedDeliv.pricingSnapshot, originalPricingSnapshot);
    assert.deepEqual(updatedDeliv.remunerationSnapshot, originalRemunerationSnapshot);
    assert.deepEqual(updatedDeliv.commissionSnapshot, originalCommissionSnapshot);
    assert.equal(updatedMission.status, 'echec');
    assert.equal(updatedMission.fee, 777);

    const auditLogs = Array.from(db.docs.entries())
      .filter(([k]) => k.startsWith('admin_audit_logs/'))
      .map(([, v]) => v);
    assert.equal(auditLogs.some((l) => l.action === 'ADMIN_DELIVERY_STATUS_UPDATED' && l.targetId === 'deliv_status_23'), true);
  });
});

