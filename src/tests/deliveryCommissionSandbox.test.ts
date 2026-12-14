import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  DEFAULT_COMMISSIONS_CONFIG,
  calculateCommissionBreakdown,
  calculateCourierRemuneration,
  calculatePostDeliveryCommission,
} from '../utils/pricingCalculator';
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
import { loadPlatformConfigBundle, invalidatePlatformConfigCache } from '../server/platformConfigService';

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
});
