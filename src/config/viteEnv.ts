export type ViteEnvMap = Record<string, unknown>;

export const EMULATOR_PROJECT_ID = 'demo-livralink-p0-test';

/**
 * Safely returns the Vite `import.meta.env` object when available.
 * Never throws in Node.js / tsx where `import.meta.env` is `undefined`.
 */
export function getViteEnv(overrideEnv?: ViteEnvMap): ViteEnvMap | undefined {
  if (overrideEnv !== undefined) {
    return overrideEnv && typeof overrideEnv === 'object' ? overrideEnv : undefined;
  }

  try {
    if (typeof import.meta !== 'undefined' && import.meta.env && typeof import.meta.env === 'object') {
      return import.meta.env as ViteEnvMap;
    }
  } catch {
    // Ignore restricted module metadata contexts.
  }

  return undefined;
}

/**
 * Safely reads a string variable from Vite's environment.
 * Returns `fallback` when `import.meta.env` is unavailable or the variable is not a string.
 */
export function getViteEnvVar(key: string, fallback = '', overrideEnv?: ViteEnvMap): string {
  const env = getViteEnv(overrideEnv);
  if (!env) {
    return fallback;
  }

  const value = env[key];
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

/**
 * Returns `true` strictly when running in Vite development mode (`import.meta.env.DEV === true`).
 * Safely returns `false` under Node.js / tsx where `import.meta.env` is `undefined`.
 */
export function isViteDev(overrideEnv?: ViteEnvMap): boolean {
  const env = getViteEnv(overrideEnv);
  return env?.DEV === true;
}

/**
 * Firebase client emulators require both local Vite dev mode
 * and explicit opt-in via `VITE_FIREBASE_USE_EMULATORS === 'true'`.
 */
export function shouldUseFirebaseEmulators(overrideEnv?: ViteEnvMap): boolean {
  return isViteDev(overrideEnv) && getViteEnvVar('VITE_FIREBASE_USE_EMULATORS', '', overrideEnv) === 'true';
}

/**
 * Restricts the asynchronous Firestore startup probe (`testFirestoreConnection`)
 * to real browser contexts outside Node.js test runners.
 */
export function shouldRunFirestoreStartupProbe(options?: {
  hasWindow?: boolean;
  nodeEnv?: string;
}): boolean {
  const hasWindow = options?.hasWindow ?? typeof window !== 'undefined';
  const nodeEnv =
    options?.nodeEnv ?? (typeof process !== 'undefined' ? process.env?.NODE_ENV : undefined);
  return hasWindow && nodeEnv !== 'test';
}
