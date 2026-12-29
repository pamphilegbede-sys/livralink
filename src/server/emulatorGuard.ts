/**
 * Fail-closed Firebase Emulator Isolation Guard — LivraLink
 *
 * Ensures that local emulator runs and automated security test suites:
 * 1. Exclusively connect to strict loopback hosts (127.0.0.1, localhost, [::1]).
 * 2. Never target production Firebase project IDs (e.g., gen-lang-client-0654978401).
 * 3. Never fall back to firebase-applet-config.json or service-account credentials
 *    when emulator host environment variables are active.
 * 4. Preserve explicit environment variable precedence over firebase-applet-config.json
 *    and full support for the named Firestore database.
 */

export const FORBIDDEN_PRODUCTION_PROJECT_IDS = new Set<string>([
  'gen-lang-client-0654978401',
]);

export const DEMO_P0_EMULATOR_PROJECT_ID = 'demo-livralink-p0-test';
export const DEMO_P0_STORAGE_BUCKET = 'demo-livralink-p0-test.firebasestorage.app';
export const DEMO_FIRESTORE_RULES_PROJECT_ID = 'ai-studio-livralink-security-test';
export const DEMO_STORAGE_RULES_PROJECT_ID = 'ai-studio-livralink-storage-test';
export const NAMED_FIRESTORE_DATABASE_ID =
  'ai-studio-livralink-f9d2844b-bf6d-492f-9504-2721bd1820b6';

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
 * production project ID, and optionally matches the `demo-*` convention or
 * an exact expected ID.
 */
export function assertNonProductionEmulatorProjectId(
  projectId: string | undefined,
  options?: { expectedProjectId?: string; requireDemoPrefix?: boolean; context?: string }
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

  if (options?.expectedProjectId && trimmed !== options.expectedProjectId) {
    throw new Error(
      `[EMULATOR-ISOLATION] Incohérence de projet Firebase (${ctx}): attendu "${options.expectedProjectId}", reçu "${trimmed}".`
    );
  }

  return trimmed;
}

/**
 * Checks all Firebase emulator host env vars. If any is set (non-empty),
 * validates that EVERY active emulator host strictly targets local loopback.
 */
export function validateActiveFirebaseEmulatorHosts(
  env: NodeJS.ProcessEnv = process.env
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

/**
 * Resolves Firebase Admin SDK configuration with strict environment precedence.
 *
 * - Explicit environment variables ALWAYS take precedence over firebase-applet-config.json.
 * - When any emulator host is active:
 *   - All active emulator hosts MUST be local loopback (fail-closed).
 *   - An explicit non-production projectId (FIREBASE_PROJECT_ID or GCLOUD_PROJECT)
 *     is mandatory (never falls back to firebase-applet-config.json).
 *   - Service account JSON credentials are NEVER used.
 *   - Storage bucket defaults to `<projectId>.firebasestorage.app` instead of
 *     the production bucket in firebase-applet-config.json.
 */
export function resolveFirebaseAdminConfig(options: {
  env: NodeJS.ProcessEnv;
  fileConfig?: FirebaseAppletFileConfig;
  hasExplicitServiceAccountJson: boolean;
}): ResolvedFirebaseAdminConfig {
  const { env, fileConfig, hasExplicitServiceAccountJson } = options;
  const emulator = validateActiveFirebaseEmulatorHosts(env);

  const explicitProjectId = (env.FIREBASE_PROJECT_ID || env.GCLOUD_PROJECT || '').trim();
  const explicitDatabaseId = (env.FIREBASE_DATABASE_ID || env.FIRESTORE_DATABASE_ID || '').trim();
  const explicitStorageBucket = (env.FIREBASE_STORAGE_BUCKET || '').trim();

  const fileProjectId = (fileConfig?.projectId || '').trim();
  const fileDatabaseId = (fileConfig?.firestoreDatabaseId || '').trim();
  const fileStorageBucket = (fileConfig?.storageBucket || '').trim();

  if (emulator.active) {
    const projectId = assertNonProductionEmulatorProjectId(explicitProjectId, {
      context: 'FIREBASE_PROJECT_ID / GCLOUD_PROJECT',
    });
    const databaseId = explicitDatabaseId || fileDatabaseId || '(default)';
    const storageBucket = explicitStorageBucket || `${projectId}.firebasestorage.app`;

    return {
      projectId,
      databaseId,
      storageBucket,
      emulator,
      useServiceAccount: false,
    };
  }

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
  };
}
