/**
 * Fail-closed Firebase Emulator Isolation Guard — LivraLink
 *
 * Centralizes all security guarantees for local Firebase Emulator execution:
 * 1. Exclusively allows strict loopback hosts (127.0.0.1, localhost, [::1]).
 * 2. Exclusively allows the three dedicated `demo-*` test project IDs:
 *    - demo-livralink-p0-test
 *    - demo-livralink-security-test
 *    - demo-livralink-storage-test
 * 3. Strictly forbids production project IDs (gen-lang-client-0654978401),
 *    unknown/unallowlisted project IDs, and ambiguous/conflicting env vars.
 * 4. Neutralizes production credentials (FIREBASE_SERVICE_ACCOUNT_KEY,
 *    GOOGLE_APPLICATION_CREDENTIALS, FIREBASE_CONFIG, etc.) in emulator mode.
 * 5. Keeps Firebase Project ID and named Firestore Database ID strictly separated.
 * 6. Fails closed immediately on any missing or unsafe configuration.
 */

export const FORBIDDEN_PRODUCTION_PROJECT_IDS = new Set<string>([
  'gen-lang-client-0654978401',
]);

export const DEMO_P0_EMULATOR_PROJECT_ID = 'demo-livralink-p0-test';
export const DEMO_P0_STORAGE_BUCKET = 'demo-livralink-p0-test.firebasestorage.app';
export const DEMO_FIRESTORE_RULES_PROJECT_ID = 'demo-livralink-security-test';
export const DEMO_STORAGE_RULES_PROJECT_ID = 'demo-livralink-storage-test';

export const ALLOWED_EMULATOR_PROJECT_IDS = new Set<string>([
  DEMO_P0_EMULATOR_PROJECT_ID,
  DEMO_FIRESTORE_RULES_PROJECT_ID,
  DEMO_STORAGE_RULES_PROJECT_ID,
]);

/**
 * Distinct from Firebase Project ID: LivraLink uses a named Firestore database.
 */
export const NAMED_FIRESTORE_DATABASE_ID =
  'ai-studio-livralink-f9d2844b-bf6d-492f-9504-2721bd1820b6';

export const EMULATOR_NEUTRALIZED_CREDENTIAL_ENV_VARS: readonly string[] = [
  'FIREBASE_SERVICE_ACCOUNT_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_APPLICATION_CREDENTIALS_JSON',
  'GCLOUD_KEYFILE',
  'FIREBASE_CONFIG',
  'GCLOUD_STORAGE_BUCKET',
  'VITE_FIREBASE_STORAGE_BUCKET',
  'VITE_FIREBASE_PROJECT_ID',
];

export interface ParsedEmulatorHost {
  /** Hostname suitable for SDK options (e.g., '127.0.0.1', 'localhost', '::1'). */
  host: string;
  port: number;
  /** Normalized host:port string suitable for env vars and URLs (e.g., '[::1]:8080'). */
  normalized: string;
}

export interface ActiveEmulatorHosts {
  active: boolean;
  firestoreHost?: ParsedEmulatorHost;
  authHost?: ParsedEmulatorHost;
  storageHost?: ParsedEmulatorHost;
}

export interface FirebaseAppletFileConfig {
  projectId?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
}

export interface ResolvedFirebaseAdminConfig {
  projectId: string;
  databaseId: string;
  storageBucket: string;
  emulator: ActiveEmulatorHosts;
  useServiceAccount: boolean;
  neutralizedEnvVars: string[];
}

/**
 * Validates that an emulator host env var is present and strictly targets a local
 * loopback endpoint (`127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>`).
 * Throws immediately (fail-closed) otherwise.
 */
export function parseLocalEmulatorHost(
  envVarName: string,
  rawValue: string | undefined
): ParsedEmulatorHost {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed) {
    throw new Error(
      `[EMULATOR-ISOLATION] Variable ${envVarName} manquante ou vide. ` +
        `Exécution refusée (fail-closed) pour éviter toute connexion hors émulateur local.`
    );
  }

  if (
    trimmed.includes('://') ||
    trimmed.includes('/') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.includes('@') ||
    /\s/.test(trimmed)
  ) {
    throw new Error(
      `[EMULATOR-ISOLATION] Format invalide pour ${envVarName} ("${trimmed}"). ` +
        `Attendu: host:port loopback strict (127.0.0.1, localhost ou [::1]).`
    );
  }

  let rawHost = '';
  let portStr = '';
  let normalizedHost = '';

  if (trimmed.startsWith('[')) {
    const ipv6Match = trimmed.match(/^\[([^\]]+)\]:(\d+)$/);
    if (!ipv6Match) {
      throw new Error(
        `[EMULATOR-ISOLATION] Format IPv6 invalide pour ${envVarName} ("${trimmed}"). ` +
          `Attendu: [::1]:<port>.`
      );
    }
    rawHost = ipv6Match[1].toLowerCase();
    portStr = ipv6Match[2];
    if (rawHost !== '::1') {
      throw new Error(
        `[EMULATOR-ISOLATION] Hôte IPv6 non-loopback refusé pour ${envVarName} ("${trimmed}").`
      );
    }
    normalizedHost = '[::1]';
  } else {
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon <= 0 || lastColon === trimmed.length - 1) {
      throw new Error(
        `[EMULATOR-ISOLATION] Port manquant ou invalide pour ${envVarName} ("${trimmed}"). ` +
          `Attendu: 127.0.0.1:<port> ou localhost:<port>.`
      );
    }
    rawHost = trimmed.slice(0, lastColon).toLowerCase();
    portStr = trimmed.slice(lastColon + 1);
    if (rawHost !== '127.0.0.1' && rawHost !== 'localhost') {
      throw new Error(
        `[EMULATOR-ISOLATION] Hôte non-loopback refusé pour ${envVarName} ("${trimmed}"). ` +
          `Seuls 127.0.0.1, localhost et [::1] sont autorisés.`
      );
    }
    normalizedHost = rawHost;
  }

  if (!/^\d{1,5}$/.test(portStr)) {
    throw new Error(
      `[EMULATOR-ISOLATION] Port non numérique refusé pour ${envVarName} ("${trimmed}").`
    );
  }
  const port = Number(portStr);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `[EMULATOR-ISOLATION] Port hors plage (1-65535) refusé pour ${envVarName} ("${trimmed}").`
    );
  }

  return {
    host: rawHost,
    port,
    normalized: `${normalizedHost}:${port}`,
  };
}

export function assertLocalEmulatorHost(
  envVarName: string,
  rawValue: string | undefined
): string {
  return parseLocalEmulatorHost(envVarName, rawValue).normalized;
}

/**
 * Ensures an emulator/test project ID is non-empty, never matches a known
 * production project ID, uses the `demo-*` convention when requested,
 * belongs to the explicit allowlist of LivraLink emulator demo projects,
 * and matches an exact expected ID when provided.
 */
export function assertNonProductionEmulatorProjectId(
  projectId: string | undefined,
  options?: {
    expectedProjectId?: string;
    requireDemoPrefix?: boolean;
    requireAllowlisted?: boolean;
    context?: string;
  }
): string {
  const ctx = options?.context || 'EMULATOR';
  const trimmed = String(projectId || '').trim();
  if (!trimmed) {
    throw new Error(
      `[EMULATOR-ISOLATION] Projet Firebase manquant (${ctx}). ` +
        `Un identifiant de démonstration explicite est requis en mode émulateur.`
    );
  }

  const lower = trimmed.toLowerCase();
  if (FORBIDDEN_PRODUCTION_PROJECT_IDS.has(lower)) {
    throw new Error(
      `[EMULATOR-ISOLATION] Projet Firebase de production interdit en mode émulateur (${ctx}): "${trimmed}".`
    );
  }

  if (options?.requireDemoPrefix && !lower.startsWith('demo-')) {
    throw new Error(
      `[EMULATOR-ISOLATION] Le projet émulateur (${ctx}) doit utiliser le préfixe "demo-": "${trimmed}".`
    );
  }

  if (options?.requireAllowlisted && !ALLOWED_EMULATOR_PROJECT_IDS.has(trimmed)) {
    throw new Error(
      `[EMULATOR-ISOLATION] Projet Firebase inconnu ou non autorisé en mode émulateur (${ctx}): "${trimmed}". ` +
        `Projets autorisés: ${Array.from(ALLOWED_EMULATOR_PROJECT_IDS).join(', ')}.`
    );
  }

  if (options?.expectedProjectId && trimmed !== options.expectedProjectId) {
    throw new Error(
      `[EMULATOR-ISOLATION] Incohérence de projet Firebase (${ctx}): attendu "${options.expectedProjectId}", reçu "${trimmed}".`
    );
  }

  return trimmed;
}

/**
 * Removes production credential and ambient Firebase config environment variables
 * from the given env object (never logs or returns secret values).
 */
export function neutralizeEmulatorProductionCredentials(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>
): string[] {
  const removed: string[] = [];
  for (const key of EMULATOR_NEUTRALIZED_CREDENTIAL_ENV_VARS) {
    if (Object.prototype.hasOwnProperty.call(env, key) && env[key] !== undefined) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

/**
 * Inspects ALL project-selecting env vars (FIREBASE_PROJECT_ID, GCLOUD_PROJECT,
 * GOOGLE_CLOUD_PROJECT, and projectId inside FIREBASE_CONFIG JSON if present).
 *
 * Fails closed if:
 * - No project ID is configured at all (unless allowEmpty is true)
 * - Any variable targets a production project ID or unknown project ID
 * - Two or more variables specify conflicting project IDs (ambiguous config)
 * - FIREBASE_CONFIG is set but malformed JSON
 */
export function resolveAndValidateEmulatorProjectIdFromEnv(
  env: NodeJS.ProcessEnv | Record<string, string | undefined>,
  options?: { expectedProjectId?: string; allowEmpty?: boolean }
): string {
  const candidates: Array<{ source: string; value: string }> = [];

  for (const key of ['FIREBASE_PROJECT_ID', 'GCLOUD_PROJECT', 'GOOGLE_CLOUD_PROJECT'] as const) {
    const val = String(env[key] || '').trim();
    if (val) {
      candidates.push({ source: key, value: val });
    }
  }

  const rawFirebaseConfig = String(env.FIREBASE_CONFIG || '').trim();
  if (rawFirebaseConfig) {
    if (rawFirebaseConfig.startsWith('{')) {
      try {
        const parsed = JSON.parse(rawFirebaseConfig);
        const cfgProjectId = String(parsed?.projectId || '').trim();
        if (cfgProjectId) {
          candidates.push({ source: 'FIREBASE_CONFIG.projectId', value: cfgProjectId });
        }
      } catch {
        throw new Error(
          '[EMULATOR-ISOLATION] Variable FIREBASE_CONFIG invalide (JSON malformé) en mode émulateur.'
        );
      }
    } else {
      throw new Error(
        '[EMULATOR-ISOLATION] Variable FIREBASE_CONFIG non-JSON (chemin de fichier potentiel) refusée en mode émulateur.'
      );
    }
  }

  if (candidates.length === 0) {
    if (options?.allowEmpty && options?.expectedProjectId) {
      return assertNonProductionEmulatorProjectId(options.expectedProjectId, {
        expectedProjectId: options.expectedProjectId,
        requireDemoPrefix: true,
        requireAllowlisted: true,
        context: 'EMULATOR_EXPECTED',
      });
    }
    throw new Error(
      '[EMULATOR-ISOLATION] Projet Firebase manquant (FIREBASE_PROJECT_ID / GCLOUD_PROJECT / GOOGLE_CLOUD_PROJECT). ' +
        'Un identifiant de démonstration autorisé est obligatoire en mode émulateur.'
    );
  }

  const validatedValues = candidates.map((c) => ({
    source: c.source,
    value: assertNonProductionEmulatorProjectId(c.value, {
      expectedProjectId: options?.expectedProjectId,
      requireDemoPrefix: true,
      requireAllowlisted: true,
      context: c.source,
    }),
  }));

  const first = validatedValues[0];
  for (const entry of validatedValues.slice(1)) {
    if (entry.value !== first.value) {
      throw new Error(
        `[EMULATOR-ISOLATION] Configuration Firebase ambiguë : ${first.source}="${first.value}" ` +
          `contredit ${entry.source}="${entry.value}".`
      );
    }
  }

  return first.value;
}

/**
 * Checks all Firebase emulator host env vars. If any is set (non-empty),
 * validates that EVERY active emulator host strictly targets local loopback.
 */
export function validateActiveFirebaseEmulatorHosts(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env
): ActiveEmulatorHosts {
  const rawFirestore = (env.FIRESTORE_EMULATOR_HOST || '').trim();
  const rawAuth = (env.FIREBASE_AUTH_EMULATOR_HOST || '').trim();
  const rawStorage = (env.FIREBASE_STORAGE_EMULATOR_HOST || '').trim();

  const firestoreHost = rawFirestore
    ? parseLocalEmulatorHost('FIRESTORE_EMULATOR_HOST', rawFirestore)
    : undefined;
  const authHost = rawAuth
    ? parseLocalEmulatorHost('FIREBASE_AUTH_EMULATOR_HOST', rawAuth)
    : undefined;
  const storageHost = rawStorage
    ? parseLocalEmulatorHost('FIREBASE_STORAGE_EMULATOR_HOST', rawStorage)
    : undefined;

  return {
    active: Boolean(firestoreHost || authHost || storageHost),
    firestoreHost,
    authHost,
    storageHost,
  };
}

function assertNonProductionBucketInEmulatorMode(bucket: string): string {
  const lower = bucket.trim().toLowerCase();
  for (const forbidden of FORBIDDEN_PRODUCTION_PROJECT_IDS) {
    if (lower.includes(forbidden)) {
      throw new Error(
        `[EMULATOR-ISOLATION] Bucket Firebase Storage de production interdit en mode émulateur: "${bucket}".`
      );
    }
  }
  return bucket.trim();
}

/**
 * Resolves Firebase Admin SDK configuration with strict environment precedence.
 *
 * - Explicit environment variables ALWAYS take precedence over firebase-applet-config.json.
 * - When any emulator host is active:
 *   - All active emulator hosts MUST be local loopback (fail-closed).
 *   - An explicit, unambiguous, allowlisted `demo-*` projectId is mandatory
 *     (never falls back to firebase-applet-config.json).
 *   - Production credential env vars are marked for neutralization and NEVER used.
 *   - Production Storage buckets are strictly rejected; defaults to `<projectId>.firebasestorage.app`.
 *   - Named Firestore Database ID is tracked separately from Firebase Project ID.
 */
export function resolveFirebaseAdminConfig(options: {
  env: NodeJS.ProcessEnv | Record<string, string | undefined>;
  fileConfig?: FirebaseAppletFileConfig;
  hasExplicitServiceAccountJson: boolean;
}): ResolvedFirebaseAdminConfig {
  const { env, fileConfig, hasExplicitServiceAccountJson } = options;
  const emulator = validateActiveFirebaseEmulatorHosts(env);

  const explicitDatabaseId = (env.FIREBASE_DATABASE_ID || env.FIRESTORE_DATABASE_ID || '').trim();
  const explicitStorageBucket = (env.FIREBASE_STORAGE_BUCKET || '').trim();

  const fileProjectId = (fileConfig?.projectId || '').trim();
  const fileDatabaseId = (fileConfig?.firestoreDatabaseId || '').trim();
  const fileStorageBucket = (fileConfig?.storageBucket || '').trim();

  if (emulator.active) {
    const projectId = resolveAndValidateEmulatorProjectIdFromEnv(env);
    const databaseId = explicitDatabaseId || fileDatabaseId || '(default)';
    const storageBucket = explicitStorageBucket
      ? assertNonProductionBucketInEmulatorMode(explicitStorageBucket)
      : `${projectId}.firebasestorage.app`;

    return {
      projectId,
      databaseId,
      storageBucket,
      emulator,
      useServiceAccount: false,
      neutralizedEnvVars: [...EMULATOR_NEUTRALIZED_CREDENTIAL_ENV_VARS],
    };
  }

  const explicitProjectId = (
    env.FIREBASE_PROJECT_ID ||
    env.GCLOUD_PROJECT ||
    env.GOOGLE_CLOUD_PROJECT ||
    ''
  ).trim();
  const projectId = explicitProjectId || fileProjectId || 'gen-lang-client-0654978401';
  const databaseId = explicitDatabaseId || fileDatabaseId || '(default)';
  const storageBucket =
    explicitStorageBucket || fileStorageBucket || 'gen-lang-client-0654978401.firebasestorage.app';

  return {
    projectId,
    databaseId,
    storageBucket,
    emulator,
    useServiceAccount: hasExplicitServiceAccountJson,
    neutralizedEnvVars: [],
  };
}
