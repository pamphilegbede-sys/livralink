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
} from '../utils/pricingCalculator';
import { buildMerchantReportSummaries } from '../utils/adminReconciliation';
import { applyStatusPatchToOrder, executeDeliveryStatusSync } from '../utils/deliveryStatusSync';
import { VENDEUR_FAQ_DATA } from '../components/vendeur/VendeurFAQSection';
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
      walletBalanceFCFA: 1000,
      totalDeliveries: 0,
    });

    // A) Avec commission désactivée (OFF)
    await db.collection('system_config').doc('platform_settings').set({
      commissions: { commissionEnabled: false, platformCommissionPercent: 5 },
    });
    await db.collection('deliveries').doc('LL-SB-OFF').set({
      id: '#LL-SB-OFF',
      merchantId: 'vendor_sb_1',
      courierId: 'courier_sb_1',
      clientName: 'Client Sandbox OFF',
      status: 'en_cours',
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
    assert.equal((await db.collection('wallet_transactions').doc('wtx_comm_LL-SB-OFF').get()).exists, false);

    // B) Admin active la commission à 5% avant la confirmation d'une course existante
    await db.collection('system_config').doc('platform_settings').set({
      commissions: { commissionEnabled: true, platformCommissionPercent: 5 },
    });
    await db.collection('deliveries').doc('LL-SB-ON').set({
      id: '#LL-SB-ON',
      merchantId: 'vendor_sb_1',
      courierId: 'courier_sb_1',
      clientName: 'Client Sandbox ON',
      status: 'en_cours',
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

    const commTx = (await db.collection('wallet_transactions').doc('wtx_comm_LL-SB-ON').get()).data()!;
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
    assert.equal((await db.collection('users').doc('courier_sb_1').get()).data()!.walletBalanceFCFA, 3425);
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

    // Création course sandbox à 2000 F -> Confirmation POD -> 5% = 100 F commission / 1900 F livreur
    db.docs.set('deliveries/LL-API-ON', {
      id: '#LL-API-ON',
      merchantId: 'vendor_api_1',
      courierId: 'courier_api_1',
      status: 'en_cours',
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

    const wtxPod = (await db.collection('wallet_transactions').doc('wtx_pod_LL-INDIV-TX').get()).data()!;
    const wtxComm = (await db.collection('wallet_transactions').doc('wtx_comm_LL-INDIV-TX').get()).data()!;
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
      walletBalanceFCFA: 500,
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
    assert.equal(courierAfter.walletBalanceFCFA, 500 + 1900);
    const commTxs = Array.from(db.docs.keys()).filter((k) => k.startsWith('wallet_transactions/wtx_comm_LL-CONC-1'));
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

    // 4) Course en cours -> exclue des revenus encaissés, comptée uniquement dans estimatedPlatformCommissions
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

    // C) Activation explicite de vendorCommissionEnabled & serviceFeeEnabled -> tarifs personnalisés appliqués proprement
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
    assert.equal(resCustomEnabled.commissionSnapshot?.vendorCommissionEnabled, true);
    assert.equal(resCustomEnabled.commissionSnapshot?.serviceFeeEnabled, true);
    assert.equal(resCustomEnabled.commissionSnapshot?.vendorCommissionFCFA, 55); // 3% de 1000 (30) + 25 fixe
    assert.equal(resCustomEnabled.commissionSnapshot?.serviceFeeFCFA, 20); // 2% de 1000
    assert.equal(resCustomEnabled.commissionSnapshot?.platformCommissionFCFA, 50);
    assert.equal(resCustomEnabled.commissionSnapshot?.totalPlatformRevenueFCFA, 125);

    // Aucun double crédit/débit dans wallet_transactions (3 * [wtx_pod_ + wtx_comm_] = 6)
    const wtxKeys = Array.from(db.docs.keys()).filter((k) => k.startsWith('wallet_transactions/'));
    assert.equal(wtxKeys.length, 6);
    assert.equal(db.docs.get('users/courier_anom4')?.walletBalanceFCFA, 2850);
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
    let couriersState: any[] = [{ id: 'courier_sync_1', walletBalanceFCFA: 500, totalDeliveries: 1, completedDeliveries: 1, status: 'en_course' }];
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
    let userProfileState: any = { uid: 'courier_sync_1', walletBalanceFCFA: 500 };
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
    assert.equal(couriersState[0].walletBalanceFCFA, 1450);
    assert.equal(couriersState[0].status, 'en_ligne');
    assert.equal(userProfileState.walletBalanceFCFA, 1450);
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
      const expectedVendorComm = c.vendorCommissionEnabled ? 200 : 0; // 10% de 2000
      const expectedServiceFee = c.serviceFeeEnabled ? 80 : 0; // 4% de 2000
      const expectedTotalPlatform = expectedPlatformComm + expectedVendorComm + expectedServiceFee;

      const commissionsConfig = {
        commissionEnabled: c.commissionEnabled,
        platformCommissionPercent: 5,
        vendorCommissionEnabled: c.vendorCommissionEnabled,
        vendorCommissionPercent: 10,
        serviceFeeEnabled: c.serviceFeeEnabled,
        serviceFeePercent: 4,
      };

      // A) Vérification calcul pur calculateCommissionBreakdown
      const pure = calculateCommissionBreakdown({
        deliveryFeeFCFA: deliveryFee,
        commissionsConfig,
      });
      assert.equal(pure.commissionEnabled, c.commissionEnabled, `${c.label} pure.commissionEnabled`);
      assert.equal(pure.vendorCommissionEnabled, c.vendorCommissionEnabled, `${c.label} pure.vendorCommissionEnabled`);
      assert.equal(pure.serviceFeeEnabled, c.serviceFeeEnabled, `${c.label} pure.serviceFeeEnabled`);
      assert.equal(pure.platformCommissionFCFA, expectedPlatformComm, `${c.label} pure.platformCommissionFCFA`);
      assert.equal(pure.vendorCommissionFCFA, expectedVendorComm, `${c.label} pure.vendorCommissionFCFA`);
      assert.equal(pure.serviceFeeFCFA, expectedServiceFee, `${c.label} pure.serviceFeeFCFA`);
      assert.equal(pure.totalPlatformRevenueFCFA, expectedTotalPlatform, `${c.label} pure.totalPlatformRevenueFCFA`);

      // B) Vérification transaction atomique POD dans Firestore sandbox
      const courierId = `courier_mx_${i}`;
      const orderId = `LL-MX-${i}`;
      const otpCode = String(1000 + i);

      await db.collection('users').doc(courierId).set({
        uid: courierId,
        role: 'livreur',
        isKycVerified: true,
        kycStatus: 'valide',
        status: 'en_course',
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
      assert.equal(podRes.commissionSnapshot?.vendorCommissionEnabled, c.vendorCommissionEnabled, `${c.label} snap.vendorCommissionEnabled`);
      assert.equal(podRes.commissionSnapshot?.serviceFeeEnabled, c.serviceFeeEnabled, `${c.label} snap.serviceFeeEnabled`);
      assert.equal(podRes.commissionSnapshot?.platformCommissionFCFA, expectedPlatformComm, `${c.label} snap.platformCommissionFCFA`);
      assert.equal(podRes.commissionSnapshot?.vendorCommissionFCFA, expectedVendorComm, `${c.label} snap.vendorCommissionFCFA`);
      assert.equal(podRes.commissionSnapshot?.serviceFeeFCFA, expectedServiceFee, `${c.label} snap.serviceFeeFCFA`);
      assert.equal(podRes.commissionSnapshot?.totalPlatformRevenueFCFA, expectedTotalPlatform, `${c.label} snap.totalPlatformRevenueFCFA`);

      const wtxPod = (await db.collection('wallet_transactions').doc(`wtx_pod_${orderId}`).get()).data()!;
      assert.equal(wtxPod.amountFCFA, expectedCourierNet, `${c.label} wtx_pod`);
      const wtxCommSnap = await db.collection('wallet_transactions').doc(`wtx_comm_${orderId}`).get();
      assert.equal(wtxCommSnap.exists, c.commissionEnabled, `${c.label} wtx_comm exists`);
      if (wtxCommSnap.exists) {
        assert.equal(wtxCommSnap.data()!.amountFCFA, expectedPlatformComm, `${c.label} wtx_comm amount`);
      }
      assert.equal(db.docs.get(`users/${courierId}`)?.walletBalanceFCFA, expectedCourierNet, `${c.label} courier wallet`);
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
    assert.equal(legacyMerged.bundle.commissions.vendorCommissionPercent, 4); // conservé sans écrasement
    assert.equal(legacyMerged.bundle.commissions.serviceFeeEnabled, false);
    assert.equal(legacyMerged.bundle.commissions.serviceFeePercent, 2); // conservé sans écrasement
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

    // 2) Bascule indépendante des 3 interrupteurs via POST /api/platform/config + validation stricte
    const badToggle = await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { vendorCommissionEnabled: 'yes' } }),
    });
    assert.equal(badToggle.status, 400);

    // Activer UNIQUEMENT commissionEnabled=true (vendeur & service restent false)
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

    // Activer ensuite vendorCommissionEnabled=true & serviceFeeEnabled=true tout en coupant commissionEnabled=false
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
    assert.equal(bodyVS.bundle.commissions.vendorCommissionEnabled, true);
    assert.equal(bodyVS.bundle.commissions.serviceFeeEnabled, true);

    // Commande créée avant la bascule (LL-DEC-SW1) reçoit à la POD la config live : 0 livreur, vendeur ON (8% custom), service ON (3% custom)
    db.docs.set('deliveries/LL-DEC-SW1', {
      id: '#LL-DEC-SW1',
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
      clientName: 'Client Dec 1',
      status: 'en_cours',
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
    assert.equal(podSw1Body.commissionSnapshot.vendorCommissionEnabled, true);
    assert.equal(podSw1Body.commissionSnapshot.serviceFeeEnabled, true);
    assert.equal(podSw1Body.commissionSnapshot.vendorCommissionFCFA, 160); // 8% custom de 2000
    assert.equal(podSw1Body.commissionSnapshot.serviceFeeFCFA, 60); // 3% custom de 2000

    // Bascule maintenant les 3 sur ON (5% livreur, vendeur ON, service ON) et passe une 2e course en POD (LL-DEC-SW2)
    await fetch(`${baseUrl}/api/platform/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({ commissions: { commissionEnabled: true } }),
    });
    db.docs.set('deliveries/LL-DEC-SW2', {
      id: '#LL-DEC-SW2',
      merchantId: 'vendor_dec_1',
      courierId: 'courier_dec_1',
      clientName: 'Client Dec 2',
      status: 'en_cours',
      deliveryFee: 1000,
      itemValueCOD: 10000,
      paymentStatus: 'paid',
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
    assert.equal(podSw2Body.commissionSnapshot.vendorCommissionFCFA, 80); // 8% de 1000
    assert.equal(podSw2Body.commissionSnapshot.serviceFeeFCFA, 30); // 3% de 1000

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
    // Remboursement sandbox sur LL-DEC-SW2 -> ne doit jamais altérer les commissions
    const refundRes = await fetch(`${baseUrl}/api/admin/refunds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer admin-tok' },
      body: JSON.stringify({
        targetUid: 'vendor_dec_1',
        orderId: 'LL-DEC-SW2',
        amountFCFA: 1000,
        reason: 'Geste commercial sandbox',
        idempotencyKey: 'refund_dec_test_1',
      }),
    });
    assert.equal(refundRes.status, 201);

    // 4) Contrôle /api/admin/finance/summary (séparation stricte livreur / vendeur / service + estimations actives + zéro rétroactivité)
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
    assert.equal(finSummary.kpis.totalVendorCommissions, 240); // 160 (SW1) + 80 (SW2)
    assert.equal(finSummary.kpis.totalServiceFees, 90); // 60 (SW1) + 30 (SW2)
    assert.equal(finSummary.kpis.estimatedPlatformCommissions, 100); // 5% sur ACTIVE (2000)
    assert.equal(finSummary.kpis.estimatedVendorCommissions, 120); // 6% sur ACTIVE (2000)
    assert.equal(finSummary.kpis.estimatedServiceFees, 40); // 2% sur ACTIVE (2000)
    assert.equal(finSummary.kpis.totalCourierEarnings, 4450); // 2000 (SW1) + 950 (SW2) + 1500 (LEGACY)
    assert.equal(finSummary.kpis.totalRefundsFCFA, 1000);

    // Cohérence stricte wallet livreur vs grand livre wallet_transactions (pour les courses POD)
    const courierWallet = db.docs.get('users/courier_dec_1')?.walletBalanceFCFA;
    const podLedgerSum = ['wtx_pod_LL-DEC-SW1', 'wtx_pod_LL-DEC-SW2']
      .map((id) => Number(db.docs.get(`wallet_transactions/${id}`)?.amountFCFA || 0))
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
    assert.equal(merchantDetail.stats.totalCommissions, 240);
    assert.equal(merchantDetail.stats.totalServiceFees, 90);
    assert.equal(merchantDetail.stats.netVendorRevenue, 35000 - 240 - 90);

    // 6) Vérification des défauts production obligatoires et séparation UI admin/vendeur
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.commissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.platformCommissionPercent, 5);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.vendorCommissionPercent, 0);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeeEnabled, false);
    assert.equal(DEFAULT_COMMISSIONS_CONFIG.serviceFeePercent, 0);
    assert.deepEqual(mergePlatformConfigBundle().commissions, DEFAULT_PLATFORM_CONFIG_BUNDLE.commissions);

    const vendeurReportsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/VendeurReports.tsx'), 'utf8');
    const vendeurSettingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/VendeurSettings.tsx'), 'utf8');
    const adminPricingSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/admin/AdminPricingFinancePanel.tsx'), 'utf8');
    assert.equal(vendeurReportsSrc.includes('vendorCommissionEnabled'), true);
    assert.equal(vendeurSettingsSrc.includes('vendorCommissionEnabled'), true);
    assert.equal(adminPricingSrc.includes('handleToggleCommissionMechanism'), true);
    assert.equal(adminPricingSrc.includes("'vendorCommissionEnabled'"), true);
    assert.equal(adminPricingSrc.includes("'serviceFeeEnabled'"), true);
  });
});

