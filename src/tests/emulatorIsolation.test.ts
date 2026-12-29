import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  ALLOWED_EMULATOR_PROJECT_IDS,
  assertLocalEmulatorHost,
  assertNonProductionEmulatorProjectId,
  DEMO_FIRESTORE_RULES_PROJECT_ID,
  DEMO_P0_EMULATOR_PROJECT_ID,
  DEMO_P0_STORAGE_BUCKET,
  DEMO_STORAGE_RULES_PROJECT_ID,
  EMULATOR_NEUTRALIZED_CREDENTIAL_ENV_VARS,
  NAMED_FIRESTORE_DATABASE_ID,
  neutralizeEmulatorProductionCredentials,
  parseLocalEmulatorHost,
  resolveAndValidateEmulatorProjectIdFromEnv,
  resolveFirebaseAdminConfig,
  validateActiveFirebaseEmulatorHosts,
} from '../server/emulatorGuard';

const PROD_PROJECT_ID = 'gen-lang-client-0654978401';
const PROD_BUCKET = 'gen-lang-client-0654978401.firebasestorage.app';

const SAMPLE_FILE_CONFIG = {
  projectId: PROD_PROJECT_ID,
  firestoreDatabaseId: NAMED_FIRESTORE_DATABASE_ID,
  storageBucket: PROD_BUCKET,
};

describe('Firebase Emulator Isolation Guards & Config Harmonization', () => {
  test('1. parseLocalEmulatorHost accepts strictly loopback host:port endpoints', () => {
    assert.deepEqual(parseLocalEmulatorHost('FIRESTORE_EMULATOR_HOST', '127.0.0.1:8080'), {
      host: '127.0.0.1',
      port: 8080,
      normalized: '127.0.0.1:8080',
    });
    assert.deepEqual(parseLocalEmulatorHost('FIREBASE_AUTH_EMULATOR_HOST', 'localhost:9099'), {
      host: 'localhost',
      port: 9099,
      normalized: 'localhost:9099',
    });
    assert.deepEqual(parseLocalEmulatorHost('FIREBASE_STORAGE_EMULATOR_HOST', '[::1]:9199'), {
      host: '::1',
      port: 9199,
      normalized: '[::1]:9199',
    });
    assert.equal(assertLocalEmulatorHost('FIRESTORE_EMULATOR_HOST', '  127.0.0.1:8085  '), '127.0.0.1:8085');
  });

  test('2. parseLocalEmulatorHost rejects missing, non-loopback, malformed, and out-of-range values', () => {
    const invalidValues: Array<string | undefined> = [
      undefined,
      '',
      '   ',
      '0.0.0.0:8080',
      '10.0.0.1:8080',
      '192.168.1.10:8080',
      'firestore.googleapis.com:443',
      'http://127.0.0.1:8080',
      'https://localhost:8080',
      '127.0.0.1:8080/path',
      '127.0.0.1:8080?x=1',
      'user@127.0.0.1:8080',
      '127.0.0.1',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:abc',
      '[2001:db8::1]:8080',
      '[::1]',
      '127.0.0.1:8080 extra',
    ];

    for (const val of invalidValues) {
      assert.throws(
        () => parseLocalEmulatorHost('FIRESTORE_EMULATOR_HOST', val),
        /\[EMULATOR-ISOLATION\]/,
        `Expected rejection for value: ${String(val)}`
      );
    }
  });

  test('3. Authorized demo-* projects are accepted; production, legacy, and unknown projects are strictly rejected', () => {
    assert.equal(DEMO_P0_EMULATOR_PROJECT_ID, 'demo-livralink-p0-test');
    assert.equal(DEMO_FIRESTORE_RULES_PROJECT_ID, 'demo-livralink-security-test');
    assert.equal(DEMO_STORAGE_RULES_PROJECT_ID, 'demo-livralink-storage-test');
    assert.equal(ALLOWED_EMULATOR_PROJECT_IDS.size, 3);

    for (const allowedId of ALLOWED_EMULATOR_PROJECT_IDS) {
      assert.equal(
        assertNonProductionEmulatorProjectId(allowedId, {
          expectedProjectId: allowedId,
          requireDemoPrefix: true,
          requireAllowlisted: true,
        }),
        allowedId
      );
    }

    const rejectedIds = [
      '',
      '   ',
      PROD_PROJECT_ID,
      PROD_PROJECT_ID.toUpperCase(),
      'ai-studio-livralink-security-test',
      'ai-studio-livralink-storage-test',
      'demo-unknown-project',
      'not-demo-project',
      'my-other-firebase-app',
    ];
    for (const badId of rejectedIds) {
      assert.throws(
        () =>
          assertNonProductionEmulatorProjectId(badId, {
            requireDemoPrefix: true,
            requireAllowlisted: true,
          }),
        /\[EMULATOR-ISOLATION\]/,
        `Expected rejection for project ID: "${badId}"`
      );
    }

    assert.throws(
      () =>
        assertNonProductionEmulatorProjectId(DEMO_FIRESTORE_RULES_PROJECT_ID, {
          expectedProjectId: DEMO_P0_EMULATOR_PROJECT_ID,
          requireDemoPrefix: true,
          requireAllowlisted: true,
        }),
      /\[EMULATOR-ISOLATION\]/
    );
  });

  test('4. resolveAndValidateEmulatorProjectIdFromEnv detects conflicts, GOOGLE_CLOUD_PROJECT, and FIREBASE_CONFIG leaks', () => {
    assert.equal(
      resolveAndValidateEmulatorProjectIdFromEnv({
        FIREBASE_PROJECT_ID: DEMO_P0_EMULATOR_PROJECT_ID,
        GCLOUD_PROJECT: DEMO_P0_EMULATOR_PROJECT_ID,
        GOOGLE_CLOUD_PROJECT: DEMO_P0_EMULATOR_PROJECT_ID,
        FIREBASE_CONFIG: JSON.stringify({ projectId: DEMO_P0_EMULATOR_PROJECT_ID }),
      }),
      DEMO_P0_EMULATOR_PROJECT_ID
    );

    // Conflicting demo project IDs must fail closed (ambiguous config).
    assert.throws(
      () =>
        resolveAndValidateEmulatorProjectIdFromEnv({
          FIREBASE_PROJECT_ID: DEMO_P0_EMULATOR_PROJECT_ID,
          GCLOUD_PROJECT: DEMO_FIRESTORE_RULES_PROJECT_ID,
        }),
      /\[EMULATOR-ISOLATION\]/
    );

    // Production project leaked via GOOGLE_CLOUD_PROJECT.
    assert.throws(
      () =>
        resolveAndValidateEmulatorProjectIdFromEnv({
          FIREBASE_PROJECT_ID: DEMO_P0_EMULATOR_PROJECT_ID,
          GOOGLE_CLOUD_PROJECT: PROD_PROJECT_ID,
        }),
      /\[EMULATOR-ISOLATION\]/
    );

    // Production project leaked via FIREBASE_CONFIG JSON.
    assert.throws(
      () =>
        resolveAndValidateEmulatorProjectIdFromEnv({
          FIREBASE_CONFIG: JSON.stringify({ projectId: PROD_PROJECT_ID }),
        }),
      /\[EMULATOR-ISOLATION\]/
    );

    // Malformed or file-path FIREBASE_CONFIG refused.
    assert.throws(
      () =>
        resolveAndValidateEmulatorProjectIdFromEnv({
          FIREBASE_CONFIG: '{broken-json',
        }),
      /\[EMULATOR-ISOLATION\]/
    );
    assert.throws(
      () =>
        resolveAndValidateEmulatorProjectIdFromEnv({
          FIREBASE_CONFIG: '/etc/firebase/prod.json',
        }),
      /\[EMULATOR-ISOLATION\]/
    );
  });

  test('5. neutralizeEmulatorProductionCredentials removes all production credential env vars', () => {
    const fakeEnv: Record<string, string | undefined> = {
      FIREBASE_SERVICE_ACCOUNT_KEY: '{"type":"service_account"}',
      GOOGLE_APPLICATION_CREDENTIALS: '/path/to/prod-sa.json',
      GOOGLE_APPLICATION_CREDENTIALS_JSON: '{"private_key":"redacted"}',
      GCLOUD_KEYFILE: '/path/to/key.json',
      FIREBASE_CONFIG: JSON.stringify({ projectId: PROD_PROJECT_ID }),
      GCLOUD_STORAGE_BUCKET: PROD_BUCKET,
      VITE_FIREBASE_STORAGE_BUCKET: PROD_BUCKET,
      VITE_FIREBASE_PROJECT_ID: PROD_PROJECT_ID,
      FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
      GCLOUD_PROJECT: DEMO_P0_EMULATOR_PROJECT_ID,
    };

    const removed = neutralizeEmulatorProductionCredentials(fakeEnv);
    for (const key of EMULATOR_NEUTRALIZED_CREDENTIAL_ENV_VARS) {
      assert.equal(fakeEnv[key], undefined, `${key} must be deleted`);
      assert.ok(removed.includes(key), `${key} must be reported as neutralized`);
    }
    assert.equal(fakeEnv.FIRESTORE_EMULATOR_HOST, '127.0.0.1:8080');
    assert.equal(fakeEnv.GCLOUD_PROJECT, DEMO_P0_EMULATOR_PROJECT_ID);
  });

  test('6. resolveFirebaseAdminConfig honors explicit env vars over firebase-applet-config.json and strips service account in emulator mode', () => {
    const resolved = resolveFirebaseAdminConfig({
      env: {
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        FIREBASE_PROJECT_ID: DEMO_P0_EMULATOR_PROJECT_ID,
        FIREBASE_DATABASE_ID: NAMED_FIRESTORE_DATABASE_ID,
        FIREBASE_STORAGE_BUCKET: DEMO_P0_STORAGE_BUCKET,
      },
      fileConfig: SAMPLE_FILE_CONFIG,
      hasExplicitServiceAccountJson: true,
    });

    assert.equal(resolved.emulator.active, true);
    assert.equal(resolved.projectId, DEMO_P0_EMULATOR_PROJECT_ID);
    assert.equal(resolved.databaseId, NAMED_FIRESTORE_DATABASE_ID);
    assert.notEqual(resolved.databaseId, resolved.projectId);
    assert.equal(resolved.storageBucket, DEMO_P0_STORAGE_BUCKET);
    assert.equal(resolved.useServiceAccount, false);
    assert.ok(resolved.neutralizedEnvVars.includes('FIREBASE_SERVICE_ACCOUNT_KEY'));
    assert.ok(resolved.neutralizedEnvVars.includes('GOOGLE_APPLICATION_CREDENTIALS'));

    // Without explicit FIREBASE_STORAGE_BUCKET in emulator mode, derives bucket from demo project ID (never prod bucket).
    const derivedBucket = resolveFirebaseAdminConfig({
      env: {
        FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        GCLOUD_PROJECT: DEMO_P0_EMULATOR_PROJECT_ID,
      },
      fileConfig: SAMPLE_FILE_CONFIG,
      hasExplicitServiceAccountJson: true,
    });
    assert.equal(derivedBucket.projectId, DEMO_P0_EMULATOR_PROJECT_ID);
    assert.equal(derivedBucket.storageBucket, `${DEMO_P0_EMULATOR_PROJECT_ID}.firebasestorage.app`);
    assert.equal(derivedBucket.databaseId, NAMED_FIRESTORE_DATABASE_ID);
    assert.equal(derivedBucket.useServiceAccount, false);
  });

  test('7. resolveFirebaseAdminConfig fails closed in emulator mode on missing, production, unknown projectId, prod bucket, or non-loopback host', () => {
    // Missing explicit projectId must NOT silently fall back to firebase-applet-config.json (prod).
    assert.throws(
      () =>
        resolveFirebaseAdminConfig({
          env: {
            FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          },
          fileConfig: SAMPLE_FILE_CONFIG,
          hasExplicitServiceAccountJson: false,
        }),
      /\[EMULATOR-ISOLATION\]/
    );

    // Explicit production projectId forbidden while emulator is active.
    assert.throws(
      () =>
        resolveFirebaseAdminConfig({
          env: {
            FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
            FIREBASE_PROJECT_ID: PROD_PROJECT_ID,
          },
          fileConfig: SAMPLE_FILE_CONFIG,
          hasExplicitServiceAccountJson: false,
        }),
      /\[EMULATOR-ISOLATION\]/
    );

    // Unknown projectId forbidden in emulator mode.
    assert.throws(
      () =>
        resolveFirebaseAdminConfig({
          env: {
            FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
            FIREBASE_PROJECT_ID: 'demo-unknown-sandbox',
          },
          fileConfig: SAMPLE_FILE_CONFIG,
          hasExplicitServiceAccountJson: false,
        }),
      /\[EMULATOR-ISOLATION\]/
    );

    // Production Storage bucket forbidden in emulator mode.
    assert.throws(
      () =>
        resolveFirebaseAdminConfig({
          env: {
            FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
            FIREBASE_PROJECT_ID: DEMO_P0_EMULATOR_PROJECT_ID,
            FIREBASE_STORAGE_BUCKET: PROD_BUCKET,
          },
          fileConfig: SAMPLE_FILE_CONFIG,
          hasExplicitServiceAccountJson: false,
        }),
      /\[EMULATOR-ISOLATION\]/
    );

    // Non-loopback storage emulator host rejected even if Firestore/Auth are loopback.
    assert.throws(
      () =>
        validateActiveFirebaseEmulatorHosts({
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
          FIREBASE_STORAGE_EMULATOR_HOST: 'storage.googleapis.com:443',
        }),
      /\[EMULATOR-ISOLATION\]/
    );
  });

  test('8. resolveFirebaseAdminConfig preserves non-emulator fallback to firebase-applet-config.json and explicit env override', () => {
    const fallback = resolveFirebaseAdminConfig({
      env: {},
      fileConfig: SAMPLE_FILE_CONFIG,
      hasExplicitServiceAccountJson: true,
    });
    assert.equal(fallback.emulator.active, false);
    assert.equal(fallback.projectId, PROD_PROJECT_ID);
    assert.equal(fallback.databaseId, NAMED_FIRESTORE_DATABASE_ID);
    assert.equal(fallback.storageBucket, PROD_BUCKET);
    assert.equal(fallback.useServiceAccount, true);

    const overridden = resolveFirebaseAdminConfig({
      env: {
        FIREBASE_PROJECT_ID: 'livralink-sandbox-check',
        FIRESTORE_DATABASE_ID: 'sandbox-db',
        FIREBASE_STORAGE_BUCKET: 'livralink-sandbox-check.firebasestorage.app',
      },
      fileConfig: SAMPLE_FILE_CONFIG,
      hasExplicitServiceAccountJson: false,
    });
    assert.equal(overridden.projectId, 'livralink-sandbox-check');
    assert.equal(overridden.databaseId, 'sandbox-db');
    assert.equal(overridden.storageBucket, 'livralink-sandbox-check.firebasestorage.app');
    assert.equal(overridden.useServiceAccount, false);
  });

  test('9. Static harmonization across package.json, firebase.emulator.json, firebase.json, and emulator test files', () => {
    const root = process.cwd();
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const emuCfg = JSON.parse(fs.readFileSync(path.join(root, 'firebase.emulator.json'), 'utf8'));
    const fbCfg = JSON.parse(fs.readFileSync(path.join(root, 'firebase.json'), 'utf8'));

    // Scripts must use the exact three demo-* project IDs and zero prod/legacy IDs.
    assert.ok(pkg.scripts['test:p0:emulator'].includes('--project demo-livralink-p0-test'));
    assert.ok(pkg.scripts['test:rules:firestore'].includes('--project demo-livralink-security-test'));
    assert.ok(pkg.scripts['test:rules:storage'].includes('--project demo-livralink-storage-test'));
    for (const scriptName of ['test:p0:emulator', 'test:rules:firestore', 'test:rules:storage']) {
      assert.ok(pkg.scripts[scriptName].includes('--config firebase.emulator.json'));
      assert.ok(!pkg.scripts[scriptName].includes(PROD_PROJECT_ID));
      assert.ok(!pkg.scripts[scriptName].includes('ai-studio-livralink-security-test'));
      assert.ok(!pkg.scripts[scriptName].includes('ai-studio-livralink-storage-test'));
    }

    // Emulator config must bind exclusively to 127.0.0.1 with singleProjectMode: true.
    assert.equal(emuCfg.emulators.auth.host, '127.0.0.1');
    assert.equal(emuCfg.emulators.firestore.host, '127.0.0.1');
    assert.equal(emuCfg.emulators.storage.host, '127.0.0.1');
    assert.equal(emuCfg.emulators.singleProjectMode, true);
    assert.equal(emuCfg.projectId, undefined);

    // Named Firestore database declaration in firebase.json must match guard constant.
    assert.ok(Array.isArray(fbCfg.firestore));
    assert.ok(
      fbCfg.firestore.some((entry: { database?: string }) => entry.database === NAMED_FIRESTORE_DATABASE_ID)
    );

    // Emulator test files must not reference prod or legacy non-demo project IDs.
    const testFiles = [
      'src/tests/p0FirestoreEmulator.test.ts',
      'firestore.rules.test.ts',
      'storage.rules.test.ts',
    ];
    for (const rel of testFiles) {
      const src = fs.readFileSync(path.join(root, rel), 'utf8');
      assert.ok(!src.includes(PROD_PROJECT_ID), `${rel} must not reference prod project ID`);
      assert.ok(!src.includes('ai-studio-livralink-security-test'), `${rel} must not reference legacy security test ID`);
      assert.ok(!src.includes('ai-studio-livralink-storage-test'), `${rel} must not reference legacy storage test ID`);
    }
  });

  test('10. Emulator test files and server.ts fail closed immediately on unsafe emulator configurations', () => {
    const baseEnv: NodeJS.ProcessEnv = { ...process.env };
    delete baseEnv.NODE_TEST_CONTEXT;
    delete baseEnv.FIRESTORE_EMULATOR_HOST;
    delete baseEnv.FIREBASE_AUTH_EMULATOR_HOST;
    delete baseEnv.FIREBASE_STORAGE_EMULATOR_HOST;
    delete baseEnv.FIREBASE_PROJECT_ID;
    delete baseEnv.GCLOUD_PROJECT;
    delete baseEnv.GOOGLE_CLOUD_PROJECT;
    delete baseEnv.FIREBASE_CONFIG;
    delete baseEnv.FIREBASE_STORAGE_BUCKET;

    const suites = [
      { file: 'src/tests/p0FirestoreEmulator.test.ts', env: baseEnv },
      { file: 'firestore.rules.test.ts', env: baseEnv },
      { file: 'storage.rules.test.ts', env: baseEnv },
      {
        file: 'src/tests/p0FirestoreEmulator.test.ts',
        env: {
          ...baseEnv,
          FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443',
          FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
        },
      },
      {
        file: 'src/tests/p0FirestoreEmulator.test.ts',
        env: {
          ...baseEnv,
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          FIREBASE_AUTH_EMULATOR_HOST: '127.0.0.1:9099',
          GCLOUD_PROJECT: PROD_PROJECT_ID,
        },
      },
      {
        file: 'firestore.rules.test.ts',
        env: {
          ...baseEnv,
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          GCLOUD_PROJECT: PROD_PROJECT_ID,
        },
      },
      {
        file: 'storage.rules.test.ts',
        env: {
          ...baseEnv,
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          FIREBASE_STORAGE_EMULATOR_HOST: '127.0.0.1:9199',
          GCLOUD_PROJECT: 'demo-livralink-p0-test',
        },
      },
    ];

    for (const suite of suites) {
      const res = spawnSync(process.execPath, ['--import', 'tsx', '--test', suite.file], {
        cwd: process.cwd(),
        env: suite.env,
        encoding: 'utf8',
        timeout: 15_000,
      });
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
      assert.notEqual(res.status, 0, `${suite.file} must fail closed`);
      assert.match(combined, /\[EMULATOR-ISOLATION\]/, `${suite.file} must report [EMULATOR-ISOLATION] error`);
    }

    // server.ts itself must fail closed immediately on unsafe emulator configurations.
    const serverCases = [
      {
        label: 'server.ts non-loopback FIRESTORE_EMULATOR_HOST',
        env: {
          ...baseEnv,
          NODE_ENV: 'production',
          DISABLE_VITE_MIDDLEWARE: 'true',
          FIRESTORE_EMULATOR_HOST: 'firestore.googleapis.com:443',
          FIREBASE_PROJECT_ID: DEMO_P0_EMULATOR_PROJECT_ID,
        },
      },
      {
        label: 'server.ts emulator active without explicit projectId',
        env: {
          ...baseEnv,
          NODE_ENV: 'production',
          DISABLE_VITE_MIDDLEWARE: 'true',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
        },
      },
      {
        label: 'server.ts emulator active with production projectId',
        env: {
          ...baseEnv,
          NODE_ENV: 'production',
          DISABLE_VITE_MIDDLEWARE: 'true',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          FIREBASE_PROJECT_ID: PROD_PROJECT_ID,
        },
      },
      {
        label: 'server.ts emulator active with unknown projectId',
        env: {
          ...baseEnv,
          NODE_ENV: 'production',
          DISABLE_VITE_MIDDLEWARE: 'true',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          FIREBASE_PROJECT_ID: 'demo-unknown-project',
        },
      },
      {
        label: 'server.ts emulator active with conflicting projectIds',
        env: {
          ...baseEnv,
          NODE_ENV: 'production',
          DISABLE_VITE_MIDDLEWARE: 'true',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          FIREBASE_PROJECT_ID: DEMO_P0_EMULATOR_PROJECT_ID,
          GCLOUD_PROJECT: DEMO_FIRESTORE_RULES_PROJECT_ID,
        },
      },
      {
        label: 'server.ts emulator active with prod FIREBASE_CONFIG JSON',
        env: {
          ...baseEnv,
          NODE_ENV: 'production',
          DISABLE_VITE_MIDDLEWARE: 'true',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
          FIREBASE_CONFIG: JSON.stringify({ projectId: PROD_PROJECT_ID }),
        },
      },
    ];

    for (const sc of serverCases) {
      const res = spawnSync(process.execPath, ['--import', 'tsx', 'server.ts'], {
        cwd: process.cwd(),
        env: sc.env,
        encoding: 'utf8',
        timeout: 15_000,
      });
      const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
      assert.notEqual(res.status, 0, `${sc.label} must fail closed`);
      assert.match(combined, /\[EMULATOR-ISOLATION\]/, `${sc.label} must report [EMULATOR-ISOLATION] error`);
    }
  });
});
