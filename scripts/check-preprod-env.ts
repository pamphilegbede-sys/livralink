/**
 * LivraLink × SasPay — Diagnostic opérationnel de préproduction (LECTURE SEULE).
 *
 * - N'affiche JAMAIS la valeur d'un secret.
 * - N'effectue AUCUN appel réseau (ni SMTP, ni Gemini, ni SasPay, ni Firestore).
 * - Ne modifie AUCUN fichier, base de données ou permission IAM.
 *
 * Usage :
 *   npm run preprod:check
 *   npx tsx scripts/check-preprod-env.ts --strict
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  evaluateEmailEncryptionSecret,
  getEnvDefaultSmtpConfig,
} from '../src/server/p1EmailAndConfig';
import {
  evaluatePayoutProviderConfig,
  evaluateSasPayConfig,
} from '../src/server/mobileMoneyProvider';
import { inspectGeminiKeyFormat } from '../src/server/kycGeminiAnalysis';

const STRICT = process.argv.includes('--strict');
const MIN_SECRET_LEN = 32;

function isSet(name: string): boolean {
  const val = process.env[name];
  return typeof val === 'string' && val.trim().length > 0;
}

function checkHmac(): { ok: boolean; label: string } {
  const primary = (process.env.OTP_SECRET_SALT || '').trim();
  const alias = (process.env.POD_OTP_HMAC_SECRET || '').trim();
  const effective = primary || alias;
  const source = primary ? 'OTP_SECRET_SALT' : alias ? 'POD_OTP_HMAC_SECRET' : 'aucun';
  if (effective.length >= MIN_SECRET_LEN) {
    return { ok: true, label: `VALIDÉ (source=${source}, longueur>=${MIN_SECRET_LEN})` };
  }
  if (effective.length > 0) {
    return { ok: false, label: `INVALIDE (source=${source}, longueur<${MIN_SECRET_LEN})` };
  }
  return { ok: false, label: 'À CONFIGURER (OTP_SECRET_SALT ou POD_OTP_HMAC_SECRET absent)' };
}

function scanAppHostingYaml(filePath: string): {
  activeVars: string[];
  activeSecrets: string[];
  commentedKeys: string[];
} {
  if (!fs.existsSync(filePath)) {
    return { activeVars: [], activeSecrets: [], commentedKeys: [] };
  }
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const activeVars: string[] = [];
  const activeSecrets: string[] = [];
  const commentedKeys: string[] = [];

  for (const line of lines) {
    const varMatch = line.match(/^\s{2}-\s*variable:\s*([A-Z0-9_]+)/);
    if (varMatch) {
      activeVars.push(varMatch[1]);
      continue;
    }
    const secMatch = line.match(/^\s{4}secret:\s*([A-Z0-9_]+)/);
    if (secMatch) {
      activeSecrets.push(secMatch[1]);
      continue;
    }
    const cmtVarMatch = line.match(/^\s*#\s{1,}-\s*variable:\s*([A-Z0-9_]+)/);
    if (cmtVarMatch) {
      commentedKeys.push(cmtVarMatch[1]);
    }
  }
  return { activeVars, activeSecrets, commentedKeys };
}

function main() {
  const root = process.cwd();
  const hmac = checkHmac();
  const emailEnc = evaluateEmailEncryptionSecret(process.env);
  const smtp = getEnvDefaultSmtpConfig(process.env);
  const gemini = inspectGeminiKeyFormat(process.env.GEMINI_API_KEY);
  const saspay = evaluateSasPayConfig(process.env);
  const payout = evaluatePayoutProviderConfig(process.env);
  const appHosting = scanAppHostingYaml(path.join(root, 'apphosting.yaml'));

  const blockers: string[] = [];

  console.log('=== LIVRALINK × SASPAY — DIAGNOSTIC PRÉPRODUCTION (LECTURE SEULE) ===');
  console.log(`Node.js runtime        : ${process.version}`);
  console.log(`NODE_ENV               : ${process.env.NODE_ENV || '(non défini)'}`);
  console.log('');

  console.log('[1] Secrets HMAC (OTP / POD)');
  console.log(`  HMAC OTP/POD         : ${hmac.label}`);
  if (!hmac.ok) blockers.push('OTP_SECRET_SALT / POD_OTP_HMAC_SECRET manquant ou < 32 car.');
  if (
    isSet('OTP_SECRET_SALT') &&
    isSet('POD_OTP_HMAC_SECRET') &&
    process.env.OTP_SECRET_SALT!.trim() !== process.env.POD_OTP_HMAC_SECRET!.trim()
  ) {
    console.log('  Avertissement        : OTP_SECRET_SALT et POD_OTP_HMAC_SECRET diffèrent (OTP_SECRET_SALT prioritaire).');
  }
  console.log(
    `  Chiffrement SMTP     : ${emailEnc.valid ? `VALIDÉ (source=${emailEnc.source})` : 'À CONFIGURER (EMAIL_ENCRYPTION_SECRET ou OTP_SECRET_SALT >= 32 car.)'}`
  );
  console.log('');

  console.log('[2] Gmail SMTP (sans envoi réel)');
  console.log(`  GMAIL_SMTP_HOST      : ${isSet('GMAIL_SMTP_HOST') || isSet('SMTP_HOST') ? 'SET' : 'UNSET (défaut smtp.gmail.com)'}`);
  console.log(`  GMAIL_SMTP_PORT      : ${smtp.port}`);
  console.log(`  GMAIL_SMTP_USER      : ${isSet('GMAIL_SMTP_USER') || isSet('SMTP_USER') ? 'SET' : 'UNSET (défaut officiel)'}`);
  console.log(`  GMAIL_SMTP_PASS      : ${smtp.pass ? 'SET' : 'À CONFIGURER (absent)'}`);
  if (!smtp.pass) blockers.push('GMAIL_SMTP_PASS / SMTP_PASS absent.');
  console.log('');

  console.log('[3] Gemini API (sans appel réseau)');
  console.log(
    `  GEMINI_API_KEY       : ${gemini.configured ? `SET (format=${gemini.format}, longueur=${gemini.length}, multi=${gemini.multipleKeysDetected})` : 'À CONFIGURER (absent)'}`
  );
  console.log(`  GEMINI_KYC_MODEL     : ${process.env.GEMINI_KYC_MODEL?.trim() || 'gemini-4-hydrogen (défaut)'}`);
  console.log(`  GEMINI_MAPS_MODEL    : ${process.env.GEMINI_MAPS_MODEL?.trim() || 'gemini-4-hydrogen (défaut)'}`);
  if (!gemini.configured) blockers.push('GEMINI_API_KEY absent.');
  console.log('');

  console.log('[4] SasPay & Mobile Money (sans transaction)');
  console.log(`  SasPay ready         : ${saspay.ready ? 'OUI' : 'NON'}`);
  console.log(`  SasPay environment   : ${saspay.environment}`);
  console.log(`  SasPay base URL      : ${saspay.baseUrl || '(invalide ou non défini)'}`);
  console.log(`  SasPay cred. source  : ${saspay.credentialSource}${saspay.legacySandboxFallbackActive ? ' (compatibilité temporaire)' : ''}`);
  console.log(`  SasPay networks      : ${saspay.enabledNetworks.join(', ')}`);
  console.log(`  SasPay PAYOUT actif  : ${saspay.payoutSupported ? 'OUI' : 'NON (isolé fail-closed)'}`);
  for (const w of saspay.warnings) {
    console.log(`  SasPay avertissement : ${w}`);
  }
  if (!saspay.ready) {
    console.log(`  SasPay diagnostic    : ${saspay.invalidReason}`);
    blockers.push(`SasPay non prêt : ${saspay.missingEnvVars.join(', ') || saspay.invalidReason}`);
  }
  console.log(`  PAYOUT_PROVIDER_MODE : ${payout.mode} (ready=${payout.ready}, simu=${payout.isSimulated})`);
  if (payout.invalidReason) {
    console.log(`  PAYOUT diagnostic    : ${payout.invalidReason}`);
  }
  console.log('');

  console.log('[5] Firebase & Cartographie');
  console.log(`  FIREBASE_DATABASE_ID : ${isSet('FIREBASE_DATABASE_ID') || isSet('FIRESTORE_DATABASE_ID') ? 'SET' : 'UNSET (fallback firebase-applet-config.json)'}`);
  console.log(`  FIREBASE_SA_KEY      : ${isSet('FIREBASE_SERVICE_ACCOUNT_KEY') ? 'SET (JSON)' : 'UNSET (ADC attendu sur App Hosting / Cloud Run)'}`);
  console.log(`  VITE_GOOGLE_MAPS_KEY : ${isSet('VITE_GOOGLE_MAPS_API_KEY') ? 'SET' : 'À CONFIGURER (absent)'}`);
  console.log(`  APP_URL              : ${isSet('APP_URL') || isSet('PUBLIC_SITE_URL') || isSet('APP_PUBLIC_URL') ? 'SET' : 'UNSET (défaut https://livralink.oxy-dev.cc)'}`);
  console.log('');

  console.log('[6] apphosting.yaml (déclarations statiques)');
  console.log(`  Variables actives    : ${appHosting.activeVars.join(', ') || 'aucune'}`);
  console.log(`  Secrets actifs       : ${appHosting.activeSecrets.join(', ') || 'aucun'}`);
  console.log(`  Blocs commentés      : ${appHosting.commentedKeys.join(', ') || 'aucun'}`);
  console.log('');

  console.log(`[RÉSUMÉ] Éléments bloquants détectés dans cet environnement : ${blockers.length}`);
  for (const b of blockers) {
    console.log(`  - ${b}`);
  }
  console.log('Note : aucun secret affiché, aucune écriture effectuée, aucun appel réseau lancé.');

  if (STRICT && blockers.length > 0) {
    process.exit(1);
  }
}

main();
