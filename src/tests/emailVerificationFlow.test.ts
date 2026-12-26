import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildDirectVerificationUrl,
  getEmailVerificationActionErrorMessage,
  isSafeAppOriginUrl,
  parseEmailVerificationParams,
  stripEmailActionParamsFromUrl,
} from '../utils/emailVerification';

describe('Email Verification Link Audit & Fixes', () => {
  it('parseEmailVerificationParams detects direct verifyEmail oobCode links and hosted return flags', () => {
    const direct = parseEmailVerificationParams('?mode=verifyEmail&oobCode=ABC_123_XYZ&apiKey=k');
    assert.equal(direct.isVerifyEmailAction, true);
    assert.equal(direct.mode, 'verifyEmail');
    assert.equal(direct.oobCode, 'ABC_123_XYZ');
    assert.equal(direct.isReturnFromHostedHandler, false);

    const hostedReturn = parseEmailVerificationParams('?emailVerifiedReturn=1');
    assert.equal(hostedReturn.isVerifyEmailAction, false);
    assert.equal(hostedReturn.isReturnFromHostedHandler, true);

    const resetMode = parseEmailVerificationParams('?mode=resetPassword&oobCode=ZZZ');
    assert.equal(resetMode.isVerifyEmailAction, false);

    const empty = parseEmailVerificationParams('');
    assert.equal(empty.isVerifyEmailAction, false);
    assert.equal(empty.isReturnFromHostedHandler, false);
  });

  it('stripEmailActionParamsFromUrl removes sensitive oobCode and apiKey from browser history', () => {
    const cleaned = stripEmailActionParamsFromUrl(
      'https://livralink.oxy-dev.cc/verification-email?mode=verifyEmail&oobCode=SECRET&apiKey=KEY&lang=fr&keep=1'
    );
    assert.equal(cleaned, '/verification-email?keep=1');
  });

  it('isSafeAppOriginUrl allows LivraLink origins and preview hosts while blocking open redirects', () => {
    assert.equal(isSafeAppOriginUrl('https://livralink.oxy-dev.cc', 'https://livralink.oxy-dev.cc'), true);
    assert.equal(
      isSafeAppOriginUrl(
        'https://ais-dev-ra34vpbmrgqe3eimwdz2y2-319073276082.europe-west3.run.app',
        'https://livralink.oxy-dev.cc'
      ),
      true
    );
    assert.equal(isSafeAppOriginUrl('http://localhost:3000', 'https://livralink.oxy-dev.cc'), true);
    assert.equal(isSafeAppOriginUrl('https://evil-phishing.example.com', 'https://livralink.oxy-dev.cc'), false);
    assert.equal(isSafeAppOriginUrl('javascript:alert(1)', 'https://livralink.oxy-dev.cc'), false);
  });

  it('buildDirectVerificationUrl converts Firebase Admin actionLink to a direct LivraLink applyActionCode URL', () => {
    const firebaseLink =
      'https://gen-lang-client-0654978401.firebaseapp.com/__/auth/action?mode=verifyEmail&oobCode=CODE_987%2Babc&apiKey=KEY&continueUrl=https%3A%2F%2Flivralink.oxy-dev.cc%2Fverification-email';
    const direct = buildDirectVerificationUrl('https://livralink.oxy-dev.cc/', firebaseLink);
    assert.equal(
      direct,
      'https://livralink.oxy-dev.cc/verification-email?mode=verifyEmail&oobCode=CODE_987%2Babc'
    );

    // Non-verifyEmail link preserved intact
    const fallback = 'https://gen-lang-client-0654978401.firebaseapp.com/__/auth/action?mode=resetPassword&oobCode=123';
    assert.equal(buildDirectVerificationUrl('https://livralink.oxy-dev.cc', fallback), fallback);
  });

  it('getEmailVerificationActionErrorMessage returns clear French messages for Firebase error codes', () => {
    assert.match(getEmailVerificationActionErrorMessage('auth/expired-action-code'), /expiré/i);
    assert.match(getEmailVerificationActionErrorMessage('auth/invalid-action-code'), /invalide|utilisé/i);
    assert.match(getEmailVerificationActionErrorMessage('auth/user-disabled'), /désactivé/i);
    assert.match(getEmailVerificationActionErrorMessage('auth/unknown'), /Impossible de confirmer/i);
  });

  it('Backend /api/auth/send-verification-email and /api/email/welcome enforce security and never send misleading active links for unverified accounts', () => {
    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
    assert.match(serverSrc, /app\.post\('\/api\/auth\/send-verification-email',\s*requireAuthenticatedUser/);
    assert.match(serverSrc, /generateEmailVerificationLink\(/);
    assert.match(serverSrc, /buildDirectVerificationUrl\(/);
    assert.match(serverSrc, /resolveVerificationBaseUrl\(/);
    assert.match(serverSrc, /VERIFICATION_COOLDOWN/);
    // Must always use req.user.email (never req.body.email) in send-verification-email
    assert.match(serverSrc, /const cleanEmail = \(req\.user\?\.email \|\| ''\)\.trim\(\)\.toLowerCase\(\);/);
    // Welcome handler must check email_verified before sending "COMPTE ... ACTIVÉ" / dashboard button
    assert.match(serverSrc, /const isCallerEmailVerified = req\.user\?\.email_verified === true \|\| isAdmin;/);
    assert.match(serverSrc, /CONFIRMATION E-MAIL REQUISE/);
    assert.match(serverSrc, /Confirmer mon adresse e-mail/);
  });

  it('Frontend wires applyActionCode, unauthenticated verify_email screen, actionCodeSettings fallback, and blocks pre-verification welcome emails', () => {
    const authServiceSrc = fs.readFileSync(path.resolve('src/firebase/authService.ts'), 'utf8');
    assert.match(authServiceSrc, /applyActionCode\(auth,\s*cleanCode\)/);
    assert.match(authServiceSrc, /buildVerificationActionCodeSettings/);
    assert.match(authServiceSrc, /sendEmailVerification\(user,\s*buildVerificationActionCodeSettings\(\)\)/);
    assert.match(authServiceSrc, /\/api\/auth\/send-verification-email/);
    assert.match(authServiceSrc, /if \(!authUser\.emailVerified\)\s*\{[\s\S]*sendVerificationEmailSmart/);

    const appContextSrc = fs.readFileSync(path.resolve('src/context/AppContext.tsx'), 'utf8');
    assert.match(appContextSrc, /parseEmailVerificationParams\(window\.location\.search\)/);
    assert.match(appContextSrc, /stripEmailActionParamsFromUrl\(window\.location\.href\)/);
    assert.match(appContextSrc, /verifyEmailWithActionCode\(action\.oobCode\)/);
    assert.match(appContextSrc, /setIsEmailVerified\(Boolean\(auth\.currentUser\.emailVerified\)\)/);
    assert.doesNotMatch(appContextSrc, /emailVerified \|\| true/);

    const appSrc = fs.readFileSync(path.resolve('src/App.tsx'), 'utf8');
    assert.match(appSrc, /emailVerificationActionState\.status !== 'idle'/);

    const gateSrc = fs.readFileSync(path.resolve('src/components/views/EmailVerificationGateView.tsx'), 'utf8');
    assert.match(gateSrc, /actionStatus === 'verifying'/);
    assert.match(gateSrc, /actionStatus === 'success'/);
    assert.match(gateSrc, /actionStatus === 'error'/);
    assert.match(gateSrc, /Connexion Vendeur/);
    assert.match(gateSrc, /Connexion Livreur/);

    const registerSrc = fs.readFileSync(path.resolve('src/components/views/RegisterPage.tsx'), 'utf8');
    assert.match(registerSrc, /if \(isNewUser && user\.email && user\.emailVerified\)/);

    const kycSrc = fs.readFileSync(path.resolve('src/components/modals/KYCSubmissionModal.tsx'), 'utf8');
    assert.match(kycSrc, /resendUserEmailVerification\(\)/);
    assert.doesNotMatch(kycSrc, /sendEmailVerification\(auth\.currentUser\)/);
  });
});
