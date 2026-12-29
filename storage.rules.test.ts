/**
 * Security Test Suite for Firebase Storage Rules — LivraLink
 *
 * Uses Firebase Storage Emulator to test production-compatible Storage Rules
 * (zero cross-service named-DB Firestore calls, enforced via Firebase Auth,
 * email_verified, UID path isolation, custom claims admin / kycLocked,
 * uploadedBy metadata, strict MIME types and size limits) for:
 * - /avatars/{userId}/{fileName}
 * - /kyc/{userId}/{fileName}
 * - /pod/{orderId}/{fileName}
 * - /chat/{conversationId}/{fileName}
 */

import { describe, test, before, after, beforeEach } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import * as fs from 'node:fs';
import {
  assertNonProductionEmulatorProjectId,
  DEMO_STORAGE_RULES_PROJECT_ID,
  neutralizeEmulatorProductionCredentials,
  parseLocalEmulatorHost,
  resolveAndValidateEmulatorProjectIdFromEnv,
} from './src/server/emulatorGuard';

let testEnv: RulesTestEnvironment;

const PROJECT_ID = assertNonProductionEmulatorProjectId(DEMO_STORAGE_RULES_PROJECT_ID, {
  expectedProjectId: 'demo-livralink-storage-test',
  requireDemoPrefix: true,
  requireAllowlisted: true,
  context: 'storage.rules.test.ts',
});

// Fail-closed: refuse execution if Storage or Firestore emulator hosts are missing or non-loopback.
const STORAGE_EMU = parseLocalEmulatorHost(
  'FIREBASE_STORAGE_EMULATOR_HOST',
  process.env.FIREBASE_STORAGE_EMULATOR_HOST
);
parseLocalEmulatorHost('FIRESTORE_EMULATOR_HOST', process.env.FIRESTORE_EMULATOR_HOST);
resolveAndValidateEmulatorProjectIdFromEnv(process.env, {
  expectedProjectId: PROJECT_ID,
  allowEmpty: true,
});
neutralizeEmulatorProductionCredentials(process.env);
process.env.GCLOUD_PROJECT = PROJECT_ID;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;
process.env.GOOGLE_CLOUD_PROJECT = PROJECT_ID;

describe('LivraLink Firebase Storage Security Rules Test Suite', () => {
  before(async () => {
    testEnv = await initializeTestEnvironment({
      projectId: PROJECT_ID,
      storage: {
        rules: fs.readFileSync('storage.rules', 'utf8'),
        host: STORAGE_EMU.host,
        port: STORAGE_EMU.port,
      },
    });
  });

  after(async () => {
    await testEnv.cleanup();
  });

  beforeEach(async () => {
    await testEnv.clearStorage();
  });

  test('1. Unauthenticated access to any Storage path is strictly denied', async () => {
    const unauthStorage = testEnv.unauthenticatedContext().storage();
    await assertFails(unauthStorage.ref('avatars/user_1/avatar.png').getDownloadURL());
    await assertFails(
      unauthStorage.ref('avatars/user_1/avatar.png').putString('abc', 'raw', {
        contentType: 'image/png',
      })
    );
    await assertFails(unauthStorage.ref('kyc/user_1/cni.png').getDownloadURL());
    await assertFails(
      unauthStorage.ref('kyc/user_1/cni.jpg').put(Buffer.from('jpg'), {
        contentType: 'image/jpeg',
      })
    );
    await assertFails(unauthStorage.ref('pod/order_1/photo.jpg').getDownloadURL());
    await assertFails(unauthStorage.ref('chat/conv_1/msg.jpg').getDownloadURL());
  });

  test('2. Avatars: owner can upload valid image with uploadedBy metadata; non-owner blocked', async () => {
    const ownerStorage = testEnv
      .authenticatedContext('user_1', { email: 'u1@test.com', email_verified: true })
      .storage();
    const otherStorage = testEnv
      .authenticatedContext('user_2', { email: 'u2@test.com', email_verified: true })
      .storage();

    await assertSucceeds(
      ownerStorage.ref('avatars/user_1/avatar.png').put(Buffer.from('fake-png-bytes'), {
        contentType: 'image/png',
        customMetadata: { uploadedBy: 'user_1' },
      })
    );

    // Non-owner cannot overwrite
    await assertFails(
      otherStorage.ref('avatars/user_1/avatar2.png').put(Buffer.from('fake-png-bytes'), {
        contentType: 'image/png',
        customMetadata: { uploadedBy: 'user_2' },
      })
    );

    // Owner without uploadedBy metadata is blocked
    await assertFails(
      ownerStorage.ref('avatars/user_1/no_meta.png').put(Buffer.from('fake-png-bytes'), {
        contentType: 'image/png',
      })
    );

    // Owner can also upload JPEG/WebP, read, update, and delete own avatar; non-owner cannot delete
    await assertSucceeds(
      ownerStorage.ref('avatars/user_1/avatar_new.jpg').put(Buffer.from('fake-jpg-bytes'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'user_1' },
      })
    );
    await assertSucceeds(otherStorage.ref('avatars/user_1/avatar_new.jpg').getMetadata());
    await assertSucceeds(ownerStorage.ref('avatars/user_1/avatar_new.jpg').getDownloadURL());
    await assertFails(otherStorage.ref('avatars/user_1/avatar_new.jpg').delete());
    await assertSucceeds(ownerStorage.ref('avatars/user_1/avatar_new.jpg').delete());

    // SVG avatars are blocked to prevent stored XSS
    await assertFails(
      ownerStorage.ref('avatars/user_1/xss.svg').put(Buffer.from('<svg></svg>'), {
        contentType: 'image/svg+xml',
        customMetadata: { uploadedBy: 'user_1' },
      })
    );
  });

  test('3. KYC docs: direct client writes denied (server proxy required); admins can store valid 4-slot docs; owner & admin can read', async () => {
    const courierStorage = testEnv
      .authenticatedContext('courier_kyc_1', {
        email: 'ck@test.com',
        email_verified: true,
      })
      .storage();
    const unverifiedCourierStorage = testEnv
      .authenticatedContext('courier_unverified', { email: 'unv@test.com', email_verified: false })
      .storage();
    const outsiderStorage = testEnv
      .authenticatedContext('outsider_1', { email: 'out@test.com', email_verified: true })
      .storage();
    const superAdminStorage = testEnv
      .authenticatedContext('super_admin', {
        email: 'Pamphile.gbede@gmail.com',
        email_verified: true,
      })
      .storage();
    const unverifiedSuperAdminStorage = testEnv
      .authenticatedContext('super_admin_unv', {
        email: 'pamphile.gbede@gmail.com',
        email_verified: false,
      })
      .storage();
    const claimAdminStorage = testEnv
      .authenticatedContext('sub_admin', {
        email: 'admin@livralink.bj',
        email_verified: true,
        admin: true,
      })
      .storage();

    // Direct browser/client Storage writes by verified or unverified couriers are strictly blocked (must go via /api/courier/kyc/upload)
    await assertFails(
      courierStorage.ref('kyc/courier_kyc_1/id_front/cni.jpg').put(Buffer.from('jpg-bytes'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'courier_kyc_1' },
      })
    );
    await assertFails(
      courierStorage.ref('kyc/courier_kyc_1/cni.pdf').put(Buffer.from('%PDF-1.4\n1 0 obj'), {
        contentType: 'application/pdf',
        customMetadata: { uploadedBy: 'courier_kyc_1' },
      })
    );
    await assertFails(
      unverifiedCourierStorage.ref('kyc/courier_unverified/id_front/cni.jpg').put(Buffer.from('jpg-bytes'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'courier_unverified' },
      })
    );

    // Outsider cannot upload into another user's KYC folder
    await assertFails(
      outsiderStorage.ref('kyc/courier_kyc_1/id_front/hack.jpg').put(Buffer.from('jpg-bytes'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'outsider_1' },
      })
    );

    // Admin can store all structured slots (id_front, id_back, driving_license_front, driving_license_back) and legacy 2-segment files
    await assertSucceeds(
      superAdminStorage.ref('kyc/courier_kyc_1/id_front/recto.jpg').put(Buffer.from('jpg-bytes'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertSucceeds(
      superAdminStorage.ref('kyc/courier_kyc_1/id_back/verso.png').put(Buffer.from('png-bytes'), {
        contentType: 'image/png',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertSucceeds(
      superAdminStorage.ref('kyc/courier_kyc_1/driving_license_front/permis_recto.webp').put(Buffer.from('webp-bytes'), {
        contentType: 'image/webp',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertSucceeds(
      claimAdminStorage.ref('kyc/courier_kyc_1/driving_license_back/permis_verso.pdf').put(Buffer.from('%PDF-1.4\n1 0 obj'), {
        contentType: 'application/pdf',
        customMetadata: { uploadedBy: 'sub_admin' },
      })
    );

    // Invalid/removed docSlot (vehicle_insurance), invalid MIME, empty/oversized file, and missing/forged uploadedBy rejected even for Admin
    await assertFails(
      superAdminStorage.ref('kyc/courier_kyc_1/vehicle_insurance/assurance.pdf').put(Buffer.from('%PDF-1.4\n1 0 obj'), {
        contentType: 'application/pdf',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertFails(
      superAdminStorage.ref('kyc/courier_kyc_1/unknown_slot/doc.jpg').put(Buffer.from('jpg-bytes'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertFails(
      superAdminStorage.ref('kyc/courier_kyc_1/id_front/script.txt').put(Buffer.from('hello'), {
        contentType: 'text/plain',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertFails(
      superAdminStorage.ref('kyc/courier_kyc_1/id_front/empty.jpg').put(Buffer.alloc(0), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertFails(
      superAdminStorage.ref('kyc/courier_kyc_1/id_front/too_big.jpg').put(Buffer.alloc(10 * 1024 * 1024 + 1), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertFails(
      superAdminStorage.ref('kyc/courier_kyc_1/id_front/forged.jpg').put(Buffer.from('jpg-bytes'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'another_uid' },
      })
    );
    await assertFails(
      superAdminStorage.ref('kyc/courier_kyc_1/id_front/missing_meta.jpg').put(Buffer.from('jpg-bytes'), {
        contentType: 'image/jpeg',
      })
    );

    // Courier cannot delete or update existing KYC objects
    await assertFails(courierStorage.ref('kyc/courier_kyc_1/id_front/recto.jpg').delete());
    await assertFails(
      courierStorage.ref('kyc/courier_kyc_1/id_front/recto.jpg').updateMetadata({
        customMetadata: { uploadedBy: 'courier_kyc_1', tampered: 'true' },
      })
    );

    // Owner, Super-Admin (verified), and claim-Admin can read/inspect; unverified Super-Admin & outsider strictly denied
    await assertSucceeds(courierStorage.ref('kyc/courier_kyc_1/driving_license_back/permis_verso.pdf').getMetadata());
    await assertSucceeds(courierStorage.ref('kyc/courier_kyc_1/driving_license_back/permis_verso.pdf').getDownloadURL());
    await assertSucceeds(superAdminStorage.ref('kyc/courier_kyc_1/driving_license_back/permis_verso.pdf').getMetadata());
    await assertSucceeds(claimAdminStorage.ref('kyc/courier_kyc_1/driving_license_back/permis_verso.pdf').getMetadata());
    await assertFails(unverifiedSuperAdminStorage.ref('kyc/courier_kyc_1/driving_license_back/permis_verso.pdf').getMetadata());
    await assertFails(outsiderStorage.ref('kyc/courier_kyc_1/driving_license_back/permis_verso.pdf').getMetadata());
    await assertFails(outsiderStorage.ref('kyc/courier_kyc_1/id_front/recto.jpg').getDownloadURL());
  });

  test('4. POD proofs: direct client read/write strictly restricted to Admin (blocking non-admin verified users); MIME/uploadedBy enforced', async () => {
    const verifiedCourierStorage = testEnv
      .authenticatedContext('courier_verified', { email: 'cv@test.com', email_verified: true })
      .storage();
    const unverifiedStorage = testEnv
      .authenticatedContext('courier_unverified', { email: 'cu@test.com', email_verified: false })
      .storage();
    const outsiderStorage = testEnv
      .authenticatedContext('outsider_pod_1', { email: 'op@test.com', email_verified: true })
      .storage();
    const superAdminStorage = testEnv
      .authenticatedContext('super_admin', {
        email: 'Pamphile.gbede@gmail.com',
        email_verified: true,
      })
      .storage();

    // Non-admin verified or unverified users cannot directly upload POD files
    await assertFails(
      unverifiedStorage.ref('pod/order_pod_1/photo.jpg').put(Buffer.from('jpg'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'courier_unverified' },
      })
    );
    await assertFails(
      verifiedCourierStorage.ref('pod/order_pod_1/photo.jpg').put(Buffer.from('jpg'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'courier_verified' },
      })
    );
    await assertFails(
      outsiderStorage.ref('pod/order_pod_1/photo.jpg').put(Buffer.from('jpg'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'outsider_pod_1' },
      })
    );

    // Admin with invalid MIME or forged uploadedBy is also blocked by rules
    await assertFails(
      superAdminStorage.ref('pod/order_pod_1/doc.pdf').put(Buffer.from('%PDF-1.4'), {
        contentType: 'application/pdf',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );
    await assertFails(
      superAdminStorage.ref('pod/order_pod_1/forged.jpg').put(Buffer.from('jpg'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'someone_else' },
      })
    );

    // Super-Admin (backend Admin SDK proxy) can store POD proof with valid MIME + uploadedBy
    await assertSucceeds(
      superAdminStorage.ref('pod/order_pod_1/photo.jpg').put(Buffer.from('jpg'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );

    // Direct Storage SDK read by ANY non-admin (even verified users knowing the exact path) is strictly denied
    await assertFails(outsiderStorage.ref('pod/order_pod_1/photo.jpg').getMetadata());
    await assertFails(outsiderStorage.ref('pod/order_pod_1/photo.jpg').getDownloadURL());
    await assertFails(verifiedCourierStorage.ref('pod/order_pod_1/photo.jpg').getMetadata());
    await assertFails(verifiedCourierStorage.ref('pod/order_pod_1/photo.jpg').getDownloadURL());
    await assertFails(unverifiedStorage.ref('pod/order_pod_1/photo.jpg').getMetadata());
    await assertSucceeds(superAdminStorage.ref('pod/order_pod_1/photo.jpg').getMetadata());
    await assertSucceeds(superAdminStorage.ref('pod/order_pod_1/photo.jpg').getDownloadURL());

    // Verified non-admin cannot overwrite or update metadata of existing POD file
    await assertFails(
      verifiedCourierStorage.ref('pod/order_pod_1/photo.jpg').put(Buffer.from('overwrite'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'courier_verified' },
      })
    );
    await assertFails(
      verifiedCourierStorage.ref('pod/order_pod_1/photo.jpg').updateMetadata({
        customMetadata: { uploadedBy: 'courier_verified' },
      })
    );

    // Non-admin cannot delete POD proof; Admin can
    await assertFails(verifiedCourierStorage.ref('pod/order_pod_1/photo.jpg').delete());
    await assertSucceeds(superAdminStorage.ref('pod/order_pod_1/photo.jpg').delete());
  });

  test('5. Chat media: direct client read/write strictly restricted to Admin (blocking non-admin verified users); MIME/uploadedBy enforced', async () => {
    const verifiedUserStorage = testEnv
      .authenticatedContext('vendor_chat_1', { email: 'vc@test.com', email_verified: true })
      .storage();
    const outsiderChatStorage = testEnv
      .authenticatedContext('outsider_chat_2', { email: 'oc@test.com', email_verified: true })
      .storage();
    const unverifiedStorage = testEnv
      .authenticatedContext('unverified_chat', { email: 'uc@test.com', email_verified: false })
      .storage();
    const superAdminStorage = testEnv
      .authenticatedContext('super_admin', {
        email: 'Pamphile.gbede@gmail.com',
        email_verified: true,
      })
      .storage();

    // Verified non-admins and unverified users cannot directly upload chat media
    await assertFails(
      verifiedUserStorage.ref('chat/conv_media_1/receipt.pdf').put(Buffer.from('%PDF-1.4'), {
        contentType: 'application/pdf',
        customMetadata: { uploadedBy: 'vendor_chat_1' },
      })
    );
    await assertFails(
      unverifiedStorage.ref('chat/conv_media_1/spam.jpg').put(Buffer.from('jpg'), {
        contentType: 'image/jpeg',
        customMetadata: { uploadedBy: 'unverified_chat' },
      })
    );

    // Bad MIME blocked even for admin
    await assertFails(
      superAdminStorage.ref('chat/conv_media_1/bad.exe').put(Buffer.from('exe'), {
        contentType: 'application/x-msdownload',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );

    // Super-Admin can store valid chat media
    await assertSucceeds(
      superAdminStorage.ref('chat/conv_media_1/receipt.pdf').put(Buffer.from('%PDF-1.4'), {
        contentType: 'application/pdf',
        customMetadata: { uploadedBy: 'super_admin' },
      })
    );

    // Direct Storage SDK read by ANY non-admin verified user or outsider (even knowing exact path) is strictly denied
    await assertFails(outsiderChatStorage.ref('chat/conv_media_1/receipt.pdf').getMetadata());
    await assertFails(outsiderChatStorage.ref('chat/conv_media_1/receipt.pdf').getDownloadURL());
    await assertFails(verifiedUserStorage.ref('chat/conv_media_1/receipt.pdf').getMetadata());
    await assertFails(verifiedUserStorage.ref('chat/conv_media_1/receipt.pdf').getDownloadURL());
    await assertFails(unverifiedStorage.ref('chat/conv_media_1/receipt.pdf').getMetadata());
    await assertSucceeds(superAdminStorage.ref('chat/conv_media_1/receipt.pdf').getMetadata());
    await assertSucceeds(superAdminStorage.ref('chat/conv_media_1/receipt.pdf').getDownloadURL());

    // Verified non-admin cannot overwrite or update metadata on existing chat file
    await assertFails(
      verifiedUserStorage.ref('chat/conv_media_1/receipt.pdf').put(Buffer.from('%PDF-1.4'), {
        contentType: 'application/pdf',
        customMetadata: { uploadedBy: 'vendor_chat_1' },
      })
    );

    // Non-admin cannot delete chat media; Admin can
    await assertFails(verifiedUserStorage.ref('chat/conv_media_1/receipt.pdf').delete());
    await assertSucceeds(superAdminStorage.ref('chat/conv_media_1/receipt.pdf').delete());
  });
});
