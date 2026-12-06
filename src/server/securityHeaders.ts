import crypto from 'crypto';

export interface SecurityHeadersOptions {
  reqPath: string;
  isProduction: boolean;
  cspNonce: string;
  allowPreviewEmbedding?: boolean;
  extraConnectOrigins?: string[];
}

export function generateCspNonce(): string {
  return crypto.randomBytes(16).toString('base64');
}

export function extractHttpsOrigin(rawUrl?: string | null): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:') {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Construit les en-têtes de sécurité HTTP sans wildcard `https:`, sans `'unsafe-eval'`,
 * sans `data:` dans `default-src` / `script-src`, et avec protection anti-clickjacking
 * stricte en production autonome tout en préservant l'aperçu AI Studio hors production.
 */
export function buildHttpSecurityHeaders(options: SecurityHeadersOptions): Record<string, string> {
  const {
    reqPath,
    isProduction,
    cspNonce,
    allowPreviewEmbedding = !isProduction,
    extraConnectOrigins = [],
  } = options;

  const isApiOrHealth = reqPath.startsWith('/api/') || reqPath === '/healthz';

  const connectOrigins = Array.from(
    new Set([
      "'self'",
      'https://*.googleapis.com',
      'https://*.firebaseio.com',
      'wss://*.firebaseio.com',
      'https://*.cloudfunctions.net',
      'https://*.run.app',
      'https://maps.googleapis.com',
      'https://maps.gstatic.com',
      'https://routes.googleapis.com',
      'https://places.googleapis.com',
      'https://api.fedapay.com',
      'https://sandbox-api.fedapay.com',
      'https://api.kkiapay.me',
      ...extraConnectOrigins.filter(Boolean),
    ])
  ).join(' ');

  // En dev Vite uniquement, CSS modules injecte des <style> sans nonce ; en production, tout CSS est bundlé ou noncé.
  const styleElemDirective = isProduction
    ? `style-src 'self' 'nonce-${cspNonce}' https://fonts.googleapis.com; style-src-attr 'unsafe-inline'`
    : `style-src 'self' 'unsafe-inline' https://fonts.googleapis.com`;

  // Protection anti-clickjacking :
  // - Sur /api/* et /healthz : toujours bloqué (DENY)
  // - En production autonome : DENY + frame-ancestors 'none' sur toutes les pages
  // - En aperçu non-production (AI Studio iframe) : autorise uniquement les hôtes d'aperçu AI Studio sur les pages HTML
  const enforceStrictFrameBlock = isApiOrHealth || !allowPreviewEmbedding;
  const frameAncestorsDirective = enforceStrictFrameBlock
    ? "frame-ancestors 'none'"
    : "frame-ancestors 'self' https://aistudio.google.com https://*.google.com https://*.googleusercontent.com";

  const cspDirectives = [
    "default-src 'self'",
    "base-uri 'self'",
    "object-src 'none'",
    "form-action 'self' https://checkout.fedapay.com https://*.fedapay.com https://widget.kkiapay.me",
    `script-src 'self' 'nonce-${cspNonce}' https://maps.googleapis.com https://maps.gstatic.com https://apis.google.com https://www.gstatic.com`,
    styleElemDirective,
    "img-src 'self' data: blob: https://*.googleapis.com https://*.gstatic.com https://*.ggpht.com https://*.googleusercontent.com https://firebasestorage.googleapis.com https://storage.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com https://fonts.googleapis.com",
    `connect-src ${connectOrigins}`,
    "frame-src 'self' https://*.firebaseapp.com https://*.web.app https://accounts.google.com https://checkout.fedapay.com https://*.fedapay.com https://widget.kkiapay.me",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "media-src 'self' blob:",
    frameAncestorsDirective,
  ];

  const headers: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': `${cspDirectives.join('; ')};`,
    'X-XSS-Protection': '0',
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'geolocation=(self), camera=(self), microphone=()',
  };

  if (enforceStrictFrameBlock) {
    headers['X-Frame-Options'] = 'DENY';
  }

  return headers;
}

/**
 * Injecte le nonce CSP sur les balises <script> (hors JSON-LD) et <style> dans le document HTML servi.
 */
export function injectCspNonceIntoHtml(html: string, cspNonce: string): string {
  const safeNonce = cspNonce.replace(/[^a-zA-Z0-9+/=_-]/g, '');
  let result = html.replace(
    /<script(?![^>]*\bnonce=)(?![^>]*type=["']application\/ld\+json["'])([^>]*)>/gi,
    `<script nonce="${safeNonce}"$1>`
  );
  result = result.replace(
    /<style(?![^>]*\bnonce=)([^>]*)>/gi,
    `<style nonce="${safeNonce}"$1>`
  );
  return result;
}
