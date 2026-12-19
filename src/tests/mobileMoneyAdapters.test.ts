import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildFedaPayPayoutPlan,
  buildMtnMomoDisbursementPlan,
  buildProviderVerifyRequestPlan,
  buildWavePayoutPlan,
  deriveDeterministicUuidV4,
  extractProviderTransactionPayload,
  mapOperatorToFedaPayMode,
  MOBILE_MONEY_PROVIDER_CAPABILITIES,
  normalizeBeninE164Phone,
  normalizeBeninPhoneDigits,
} from '../server/mobileMoneyAdapters';
import {
  evaluatePayoutProviderConfig,
  resolvePayoutProviderAdapter,
} from '../server/mobileMoneyProvider';

const BASE_LIVE_ENV = {
  NODE_ENV: 'production',
  MOBILE_MONEY_API_KEY: 'live_test_key_placeholder',
  MOBILE_MONEY_WEBHOOK_SECRET: 'whsec_test_secret_minimum_16_chars',
};

function readPngDimensions(filePath: string): { validMagic: boolean; width: number; height: number } {
  const buf = fs.readFileSync(filePath);
  const magic = buf.subarray(0, 8);
  const expected = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const validMagic = magic.equals(expected) && buf.subarray(12, 16).toString('ascii') === 'IHDR';
  return {
    validMagic,
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

describe('Mobile Money Provider-Specific Adapters (Benin XOF)', () => {
  it('exposes official capability matrix for all 4 PSP adapters', () => {
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.fedapay.availableInBenin, true);
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.fedapay.supportsDirectPayout, true);
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.kkiapay.availableInBenin, true);
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.kkiapay.supportsDirectPayout, false);
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.mtn_momo.availableInBenin, true);
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.mtn_momo.supportsDirectPayout, true);
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.wave.availableInBenin, false);
    assert.equal(MOBILE_MONEY_PROVIDER_CAPABILITIES.fedapay.currency, 'XOF');
  });

  it('normalizes Benin phone numbers and maps operators to FedaPay modes', () => {
    assert.equal(normalizeBeninPhoneDigits('97 00 11 22'), '22997001122');
    assert.equal(normalizeBeninE164Phone('0197001122'), '+2290197001122');
    assert.equal(mapOperatorToFedaPayMode('MTN MoMo'), 'mtn_open');
    assert.equal(mapOperatorToFedaPayMode('Moov Flooz'), 'moov');
    assert.equal(mapOperatorToFedaPayMode('Celtiis Cash'), 'sbin');
  });

  it('builds FedaPay payout & S2S verify plans matching official contract', async () => {
    const plan = buildFedaPayPayoutPlan({
      baseUrl: 'https://api.fedapay.com/v1/',
      apiKey: 'sk_live_test',
      uid: 'courier_1',
      amount: 12500.4,
      idempotencyKey: 'wd_feda_001',
      operator: 'Moov Money',
      payoutPhone: '97001122',
    });
    assert.equal(plan.url, 'https://api.fedapay.com/v1/payouts');
    assert.equal(plan.method, 'POST');
    assert.equal(plan.headers['Authorization'], 'Bearer sk_live_test');
    const parsedBody = JSON.parse(plan.body || '{}');
    assert.equal(parsedBody.amount, 12500);
    assert.equal(parsedBody.currency.iso, 'XOF');
    assert.equal(parsedBody.mode, 'moov');
    assert.equal(parsedBody.customer.phone_number.number, '+22997001122');

    const extracted = extractProviderTransactionPayload('fedapay', {
      'v1/payout': {
        id: '987654',
        status: 'sent',
        amount: 12500,
        currency: { iso: 'XOF' },
      },
    });
    assert.equal(extracted.status, 'paid');
    assert.equal(extracted.providerReference, '987654');
    assert.equal(extracted.amountFCFA, 12500);
    assert.equal(extracted.currency, 'XOF');

    const verifyTx = buildProviderVerifyRequestPlan({
      mode: 'fedapay',
      baseUrl: 'https://api.fedapay.com/v1',
      apiKey: 'sk_live_test',
      providerReference: 'tx_123',
      resourceType: 'transaction',
    });
    assert.equal(verifyTx.url, 'https://api.fedapay.com/v1/transactions/tx_123');
    assert.equal(verifyTx.method, 'GET');

    const verifyPayout = buildProviderVerifyRequestPlan({
      mode: 'fedapay',
      baseUrl: 'https://api.fedapay.com/v1',
      apiKey: 'sk_live_test',
      providerReference: 'po_456',
      resourceType: 'payout',
    });
    assert.equal(verifyPayout.url, 'https://api.fedapay.com/v1/payouts/po_456');
    assert.equal(verifyPayout.method, 'GET');

    const adapter = resolvePayoutProviderAdapter(
      {
        ...BASE_LIVE_ENV,
        PAYOUT_PROVIDER_MODE: 'fedapay',
        MOBILE_MONEY_API_BASE_URL: 'https://sandbox-api.fedapay.com/v1',
      },
      async (url, init) => {
        assert.equal(url, 'https://sandbox-api.fedapay.com/v1/payouts');
        assert.equal(init.method, 'POST');
        return {
          ok: true,
          status: 201,
          json: async () => ({ 'v1/payout': { id: 'feda_po_77', status: 'sent', amount: 5000 } }),
        };
      }
    );
    const res = await adapter({
      uid: 'courier_1',
      amount: 5000,
      idempotencyKey: 'wd_feda_77',
      operator: 'MTN MoMo',
      payoutPhone: '+22997001122',
    });
    assert.equal(res.outcome, 'succeeded');
    assert.equal(res.providerReference, 'feda_po_77');
    assert.equal(res.isSimulatedProvider, false);
  });

  it('fails closed on Kkiapay direct payout and uses official POST verify contract', async () => {
    const adapter = resolvePayoutProviderAdapter({
      ...BASE_LIVE_ENV,
      PAYOUT_PROVIDER_MODE: 'kkiapay',
      MOBILE_MONEY_API_BASE_URL: 'https://api.kkiapay.me',
    });
    const res = await adapter({
      uid: 'courier_1',
      amount: 5000,
      idempotencyKey: 'wd_kkia_01',
      operator: 'MTN',
      payoutPhone: '+22997001122',
    });
    assert.equal(res.outcome, 'failed');
    assert.equal(res.isSimulatedProvider, false);
    assert.match(res.error || '', /PAYOUT_UNSUPPORTED_KKIAPAY/);

    const verifyPlan = buildProviderVerifyRequestPlan({
      mode: 'kkiapay',
      baseUrl: 'https://api.kkiapay.me',
      apiKey: 'pub_key_123',
      providerReference: 'kk_tx_99',
      env: {
        KKIAPAY_PRIVATE_KEY: 'priv_key_456',
        KKIAPAY_SECRET_KEY: 'sec_key_789',
      },
    });
    assert.equal(verifyPlan.url, 'https://api.kkiapay.me/api/v1/transactions/status');
    assert.equal(verifyPlan.method, 'POST');
    assert.equal(verifyPlan.headers['x-api-key'], 'pub_key_123');
    assert.equal(verifyPlan.headers['x-private-key'], 'priv_key_456');
    assert.equal(verifyPlan.headers['x-secret'], 'sec_key_789');
    assert.deepEqual(JSON.parse(verifyPlan.body || '{}'), { transactionId: 'kk_tx_99' });
  });

  it('maps MTN MoMo deterministic UUID v4 X-Reference-Id and HTTP 202 strictly to uncertain', async () => {
    const uuid1 = deriveDeterministicUuidV4('mtn_momo:u1:key1');
    const uuid2 = deriveDeterministicUuidV4('mtn_momo:u1:key1');
    assert.equal(uuid1, uuid2);
    assert.match(uuid1, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const plan = buildMtnMomoDisbursementPlan({
      baseUrl: 'https://momoapi.momo.africa',
      accessToken: 'mtn_token',
      subscriptionKey: 'sub_key',
      targetEnvironment: 'mtnbenin',
      uid: 'u1',
      amount: 3000,
      idempotencyKey: 'key1',
      payoutPhone: '97001122',
    });
    assert.equal(plan.url, 'https://momoapi.momo.africa/disbursement/v1_0/transfer');
    assert.equal(plan.headers['X-Reference-Id'], uuid1);
    assert.equal(plan.headers['X-Target-Environment'], 'mtnbenin');
    assert.equal(plan.headers['Ocp-Apim-Subscription-Key'], 'sub_key');
    assert.equal(plan.asyncAcceptedIsUncertain, true);

    const missingSub = resolvePayoutProviderAdapter({
      ...BASE_LIVE_ENV,
      PAYOUT_PROVIDER_MODE: 'mtn_momo',
      MOBILE_MONEY_API_BASE_URL: 'https://momoapi.momo.africa',
    });
    const missingRes = await missingSub({
      uid: 'u1',
      amount: 3000,
      idempotencyKey: 'key1',
      payoutPhone: '+22997001122',
    });
    assert.equal(missingRes.outcome, 'failed');
    assert.match(missingRes.error || '', /MTN_MOMO_SUBSCRIPTION_KEY/);

    const adapter202 = resolvePayoutProviderAdapter(
      {
        ...BASE_LIVE_ENV,
        PAYOUT_PROVIDER_MODE: 'mtn_momo',
        MOBILE_MONEY_API_BASE_URL: 'https://sandbox.momodeveloper.mtn.com',
        MTN_MOMO_SUBSCRIPTION_KEY: 'sub_test',
        MTN_MOMO_TARGET_ENVIRONMENT: 'sandbox',
      },
      async () => ({ ok: true, status: 202, json: async () => ({}) })
    );
    const res202 = await adapter202({
      uid: 'u1',
      amount: 3000,
      idempotencyKey: 'key1',
      payoutPhone: '+22997001122',
    });
    assert.equal(res202.outcome, 'uncertain');
    assert.equal(res202.isSimulatedProvider, false);

    const verifyPayout = buildProviderVerifyRequestPlan({
      mode: 'mtn_momo',
      baseUrl: 'https://momoapi.momo.africa',
      apiKey: 'mtn_token',
      providerReference: uuid1,
      resourceType: 'payout',
      env: { MTN_MOMO_SUBSCRIPTION_KEY: 'sub_key', MTN_MOMO_TARGET_ENVIRONMENT: 'mtnbenin' },
    });
    assert.equal(verifyPayout.url, `https://momoapi.momo.africa/disbursement/v1_0/transfer/${uuid1}`);
  });

  it('blocks Wave payouts to Benin (+229) by default and permits explicit corridor override', async () => {
    const blockedAdapter = resolvePayoutProviderAdapter({
      ...BASE_LIVE_ENV,
      PAYOUT_PROVIDER_MODE: 'wave',
      MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
    });
    const blockedRes = await blockedAdapter({
      uid: 'u1',
      amount: 4000,
      idempotencyKey: 'wd_wave_01',
      payoutPhone: '+22997001122',
    });
    assert.equal(blockedRes.outcome, 'failed');
    assert.match(blockedRes.error || '', /WAVE_BENIN_UNSUPPORTED/);

    const allowedPlan = buildWavePayoutPlan({
      baseUrl: 'https://api.wave.com',
      apiKey: 'wave_key',
      amount: 4000,
      idempotencyKey: 'wd_wave_02',
      payoutPhone: '+221770001122',
    });
    assert.equal(allowedPlan.url, 'https://api.wave.com/v1/payout');
    assert.equal(allowedPlan.headers['Idempotency-Key'], 'wd_wave_02');

    const allowedAdapter = resolvePayoutProviderAdapter(
      {
        ...BASE_LIVE_ENV,
        PAYOUT_PROVIDER_MODE: 'wave',
        MOBILE_MONEY_API_BASE_URL: 'https://api.wave.com',
        WAVE_ALLOW_BENIN_CORRIDOR: 'true',
      },
      async () => ({
        ok: true,
        status: 200,
        json: async () => ({ id: 'wave_pt_123', status: 'succeeded', receive_amount: '4000' }),
      })
    );
    const allowedRes = await allowedAdapter({
      uid: 'u1',
      amount: 4000,
      idempotencyKey: 'wd_wave_03',
      payoutPhone: '+22997001122',
    });
    assert.equal(allowedRes.outcome, 'succeeded');
    assert.equal(allowedRes.providerReference, 'wave_pt_123');
  });

  it('forbids simulator mode when NODE_ENV=production', async () => {
    const readiness = evaluatePayoutProviderConfig({
      NODE_ENV: 'production',
      PAYOUT_PROVIDER_MODE: 'simulator',
    });
    assert.equal(readiness.ready, false);
    assert.equal(readiness.simulatorForbiddenInProduction, true);

    const adapter = resolvePayoutProviderAdapter({
      NODE_ENV: 'production',
      PAYOUT_PROVIDER_MODE: 'simulator',
    });
    const res = await adapter({
      uid: 'u1',
      amount: 2000,
      idempotencyKey: 'wd_sim_blocked',
      payoutPhone: '+22997001122',
    });
    assert.equal(res.outcome, 'failed');
    assert.equal(res.isSimulatedProvider, false);
  });

  it('uses genuine PNG PWA icons with exact dimensions and no window.confirm in admin panels', () => {
    const root = process.cwd();
    const icons: Array<[string, number, number]> = [
      ['public/pwa-192x192.png', 192, 192],
      ['public/pwa-512x512.png', 512, 512],
      ['public/apple-touch-icon.png', 180, 180],
    ];
    for (const [rel, w, h] of icons) {
      const dims = readPngDimensions(path.join(root, rel));
      assert.equal(dims.validMagic, true, `${rel} must be a valid PNG binary`);
      assert.equal(dims.width, w, `${rel} width must be ${w}`);
      assert.equal(dims.height, h, `${rel} height must be ${h}`);
    }

    const adminFiles = [
      'src/components/views/AdminConsole.tsx',
      'src/components/admin/AdminMerchantsPanel.tsx',
      'src/components/admin/AdminCouriersPanel.tsx',
      'src/components/admin/AdminDeliveriesDisputesPanel.tsx',
      'src/components/admin/AdminRbacSecurityPanel.tsx',
    ];
    for (const rel of adminFiles) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.equal(/window\.confirm\s*\(/.test(content), false, `${rel} must not use window.confirm()`);
      assert.equal(content.includes('ConfirmActionModal'), true, `${rel} must use ConfirmActionModal`);
    }
  });
});
