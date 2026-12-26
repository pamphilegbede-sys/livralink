export interface ParsedEmailVerificationParams {
  mode: string | null;
  oobCode: string | null;
  isVerifyEmailAction: boolean;
  isReturnFromHostedHandler: boolean;
}

/**
 * Parse Firebase Auth action query params from a URL search string.
 * Supports both direct app verification links (?mode=verifyEmail&oobCode=...)
 * and continueUrl return links (?emailVerifiedReturn=1 or ?verified=1).
 */
export function parseEmailVerificationParams(search: string): ParsedEmailVerificationParams {
  const raw = typeof search === 'string' ? search : '';
  const params = new URLSearchParams(raw.startsWith('?') ? raw.slice(1) : raw);
  const mode = params.get('mode')?.trim() || null;
  const oobCode = params.get('oobCode')?.trim() || null;
  const isVerifyEmailAction = mode === 'verifyEmail' && Boolean(oobCode);
  const isReturnFromHostedHandler =
    params.get('emailVerifiedReturn') === '1' || params.get('verified') === '1';

  return {
    mode,
    oobCode,
    isVerifyEmailAction,
    isReturnFromHostedHandler,
  };
}

/**
 * Strip sensitive Firebase action code query params from a URL path/search string
 * so oobCode never lingers in browser history or Referer headers.
 */
export function stripEmailActionParamsFromUrl(href: string): string {
  try {
    const parsed = new URL(href);
    for (const key of ['mode', 'oobCode', 'apiKey', 'continueUrl', 'lang', 'emailVerifiedReturn', 'verified']) {
      parsed.searchParams.delete(key);
    }
    const qs = parsed.searchParams.toString();
    return `${parsed.pathname}${qs ? `?${qs}` : ''}${parsed.hash || ''}`;
  } catch {
    return '/verification-email';
  }
}

/**
 * Validates that a candidate verification continue/base URL is http(s) and
 * matches the app base origin or an allowlisted LivraLink origin (prevents open redirects).
 */
export function isSafeAppOriginUrl(candidateUrl: string, fallbackBaseUrl: string): boolean {
  try {
    const target = new URL(candidateUrl);
    if (target.protocol !== 'https:' && target.protocol !== 'http:') return false;
    const host = target.hostname.toLowerCase();
    const fallbackHost = new URL(fallbackBaseUrl).hostname.toLowerCase();
    if (host === fallbackHost) return true;
    if (host === 'livralink.oxy-dev.cc' || host.endsWith('.livralink.oxy-dev.cc')) return true;
    if (host.endsWith('.run.app')) return true;
    if (host === 'localhost' || host === '127.0.0.1') return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Given a real Firebase Admin generated email verification action link,
 * build a direct LivraLink URL pointing to /verification-email?mode=verifyEmail&oobCode=...
 * so the user lands directly on LivraLink and applyActionCode confirms the account immediately.
 * Falls back to the official Firebase hosted action link if oobCode cannot be parsed.
 */
export function buildDirectVerificationUrl(appBaseUrl: string, firebaseActionLink: string): string {
  try {
    const cleanBase = appBaseUrl.replace(/\/+$/, '');
    const parsed = new URL(firebaseActionLink);
    const oobCode = parsed.searchParams.get('oobCode')?.trim();
    const mode = parsed.searchParams.get('mode')?.trim() || 'verifyEmail';
    if (oobCode && mode === 'verifyEmail') {
      return `${cleanBase}/verification-email?mode=verifyEmail&oobCode=${encodeURIComponent(oobCode)}`;
    }
    return firebaseActionLink;
  } catch {
    return firebaseActionLink;
  }
}

/**
 * Friendly French messages for Firebase Auth applyActionCode errors.
 */
export function getEmailVerificationActionErrorMessage(errCode?: string): string {
  switch (errCode) {
    case 'auth/expired-action-code':
      return 'Ce lien de confirmation a expiré. Demandez un nouveau lien depuis votre espace LivraLink.';
    case 'auth/invalid-action-code':
      return 'Ce lien de confirmation est invalide ou a déjà été utilisé. Si votre compte n’est pas encore confirmé, demandez un nouveau lien.';
    case 'auth/user-disabled':
      return 'Ce compte est actuellement désactivé. Contactez le support LivraLink.';
    case 'auth/user-not-found':
      return 'Aucun compte correspondant à ce lien n’a été trouvé.';
    case 'auth/network-request-failed':
      return 'Erreur réseau pendant la confirmation. Vérifiez votre connexion Internet puis réessayez.';
    default:
      return 'Impossible de confirmer cette adresse e-mail avec ce lien. Veuillez demander un nouveau lien de vérification.';
  }
}
