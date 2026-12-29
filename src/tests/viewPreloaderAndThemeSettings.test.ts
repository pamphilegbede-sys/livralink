import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import {
  lazyWithPreload,
  PRIORITY_PRELOAD_MAP,
  createViewPreloadManager,
  shouldSkipBackgroundPreload,
} from '../utils/viewPreloader';
import {
  MAIN_ROUTER_VIEW_VARIANTS,
  NO_BLANK_EXIT_MIN_OPACITY,
  computeViewTransitionContext,
  getViewNavigationDirection,
  getViewTransitionKind,
  shouldShowSessionResolvingScreen,
  VIEW_TRANSITION_DURATION_ENTER,
  VIEW_TRANSITION_DURATION_EXIT,
} from '../utils/viewTransitions';

test('Système de préchargement des vues prioritaires React.Suspense et commutateurs manuels de thème', async (t) => {
  await t.test('lazyWithPreload déduplique les appels concurrents et réinitialise le cache en cas d\'erreur', async () => {
    let calls = 0;
    const DummyComp: React.FC = () => null;

    const LazyDummy = lazyWithPreload(async () => {
      calls += 1;
      return { default: DummyComp };
    });

    assert.equal(typeof LazyDummy.preload, 'function');

    const [first, second] = await Promise.all([LazyDummy.preload(), LazyDummy.preload()]);
    assert.equal(first.default, DummyComp);
    assert.equal(second.default, DummyComp);
    assert.equal(calls, 1);

    // Cache hit on subsequent preload
    await LazyDummy.preload();
    assert.equal(calls, 1);

    // Retry behavior when a chunk fails transiently
    let failingAttempts = 0;
    const RetryComp = lazyWithPreload(async () => {
      failingAttempts += 1;
      if (failingAttempts === 1) {
        throw new Error('Network chunk failure');
      }
      return { default: DummyComp };
    });

    await assert.rejects(() => RetryComp.preload(), /Network chunk failure/);
    const recovered = await RetryComp.preload();
    assert.equal(recovered.default, DummyComp);
    assert.equal(failingAttempts, 2);

    // Automatic recovery for transient browser dynamic-import fetch errors
    let dynAttempts = 0;
    const DynamicRetryComp = lazyWithPreload(async () => {
      dynAttempts += 1;
      if (dynAttempts < 3) {
        throw new TypeError('Failed to fetch dynamically imported module: /src/components/views/AdminConsole.tsx');
      }
      return { default: DummyComp };
    });
    const autoRecovered = await DynamicRetryComp.preload();
    assert.equal(autoRecovered.default, DummyComp);
    assert.equal(dynAttempts, 3);
  });

  await t.test('PRIORITY_PRELOAD_MAP relie de façon bidirectionnelle le dashboard et les paramètres (Vendeur & Livreur)', () => {
    assert.ok(PRIORITY_PRELOAD_MAP.vendeur_dashboard?.includes('vendeur_settings'));
    assert.ok(PRIORITY_PRELOAD_MAP.vendeur_dashboard?.includes('vendeur_new_delivery'));
    assert.ok(PRIORITY_PRELOAD_MAP.vendeur_settings?.includes('vendeur_dashboard'));

    assert.ok(PRIORITY_PRELOAD_MAP.livreur_dashboard?.includes('livreur_settings'));
    assert.ok(PRIORITY_PRELOAD_MAP.livreur_dashboard?.includes('livreur_missions'));
    assert.ok(PRIORITY_PRELOAD_MAP.livreur_settings?.includes('livreur_dashboard'));

    assert.ok(PRIORITY_PRELOAD_MAP.landing?.includes('login_vendeur'));
    assert.ok(PRIORITY_PRELOAD_MAP.landing?.includes('login_livreur'));
  });

  await t.test('createViewPreloadManager précharge les vues prioritaires en arrière-plan et gère l\'annulation', async () => {
    const loaded: string[] = [];
    const manager = createViewPreloadManager({
      vendeur_dashboard: async () => {
        loaded.push('vendeur_dashboard');
      },
      vendeur_settings: async () => {
        loaded.push('vendeur_settings');
      },
      vendeur_new_delivery: async () => {
        loaded.push('vendeur_new_delivery');
      },
      vendeur_tracking: async () => {
        loaded.push('vendeur_tracking');
      },
      vendeur_chat: async () => {
        loaded.push('vendeur_chat');
      },
      livreur_settings: async () => {
        throw new Error('Transient error');
      },
    });

    // Direct preload on intent (hover/focus)
    const ok = await manager.preloadView('vendeur_settings');
    assert.equal(ok, true);
    assert.equal(manager.isPreloaded('vendeur_settings'), true);

    // Failed preload returns false without throwing
    const failed = await manager.preloadView('livreur_settings');
    assert.equal(failed, false);

    // Cancellation before timer fires prevents unnecessary background load
    loaded.length = 0;
    const cancelImmediate = manager.schedulePriorityViewsForView('vendeur_dashboard', {
      delayMs: 30,
      respectSaveData: false,
    });
    cancelImmediate();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(loaded.length, 0);

    // Active schedule triggers all priority targets for vendeur_dashboard
    const cancel = manager.schedulePriorityViewsForView('vendeur_dashboard', {
      delayMs: 15,
      respectSaveData: false,
    });
    await new Promise((r) => setTimeout(r, 60));
    cancel();

    assert.ok(loaded.includes('vendeur_settings'));
    assert.ok(loaded.includes('vendeur_new_delivery'));
    assert.ok(loaded.includes('vendeur_tracking'));
    assert.ok(loaded.includes('vendeur_chat'));
  });

  await t.test('shouldSkipBackgroundPreload respecte saveData et les connexions 2g/slow-2g', () => {
    assert.equal(shouldSkipBackgroundPreload({ connection: { saveData: true } }), true);
    assert.equal(shouldSkipBackgroundPreload({ connection: { effectiveType: '2g' } }), true);
    assert.equal(shouldSkipBackgroundPreload({ connection: { effectiveType: 'slow-2g' } }), true);
    assert.equal(shouldSkipBackgroundPreload({ connection: { saveData: false, effectiveType: '4g' } }), false);
    assert.equal(shouldSkipBackgroundPreload(undefined), false);
  });

  await t.test('Intégration UI : VendeurSettings, LivreurSettings, DarkModeToggle, App.tsx et navigation', () => {
    const darkToggleSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/DarkModeToggle.tsx'), 'utf8');
    const vendeurSettingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/VendeurSettings.tsx'), 'utf8');
    const livreurSettingsSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/LivreurSettings.tsx'), 'utf8');
    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const sidebarSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/Sidebar.tsx'), 'utf8');
    const mobileNavSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/MobileBottomNav.tsx'), 'utf8');
    const headerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/Header.tsx'), 'utf8');

    // DarkModeToggle exposes Light / Dark / System override controls + systemTheme
    assert.match(darkToggleSrc, /systemTheme/);
    assert.match(darkToggleSrc, /data-theme-option="light"/);
    assert.match(darkToggleSrc, /data-theme-option="dark"/);
    assert.match(darkToggleSrc, /data-theme-option="system"/);
    assert.match(darkToggleSrc, /setThemeMode\('light'\)/);
    assert.match(darkToggleSrc, /setThemeMode\('dark'\)/);
    assert.match(darkToggleSrc, /setThemeMode\('system'\)/);
    assert.match(darkToggleSrc, /aria-pressed=/);

    // VendeurSettings & LivreurSettings always display compact theme switcher + Tab 3 full switcher
    assert.match(vendeurSettingsSrc, /<DarkModeToggle compact/);
    assert.match(vendeurSettingsSrc, /<DarkModeToggle[\s\S]*Clair \/ Sombre \/ Système/);
    assert.match(livreurSettingsSrc, /<DarkModeToggle compact/);
    assert.match(livreurSettingsSrc, /<DarkModeToggle[\s\S]*Clair \/ Sombre \/ Système/);

    // App.tsx wires lazyWithPreload, registerViewPreloaders, schedulePriorityViewsForView inside Suspense
    assert.match(appSrc, /lazyWithPreload\(/);
    assert.match(appSrc, /registerViewPreloaders\(/);
    assert.match(appSrc, /schedulePriorityViewsForView\(effectiveView\)/);
    assert.match(appSrc, /<React\.Suspense/);

    // Sidebar, MobileBottomNav, Header trigger preloadView on navigation intent
    assert.match(sidebarSrc, /preloadView\(/);
    assert.match(sidebarSrc, /preloadHandlers\('vendeur_settings'\)/);
    assert.match(sidebarSrc, /preloadHandlers\('livreur_settings'\)/);
    assert.match(mobileNavSrc, /preloadView\(/);
    assert.match(headerSrc, /preloadView\(/);
    assert.match(headerSrc, /preloadViews\(/);

    // App.tsx wires Framer Motion AnimatePresence (popLayout overlap), MotionConfig, inner Suspense & motion.div
    assert.match(appSrc, /from 'motion\/react'/);
    assert.match(appSrc, /<MotionConfig reducedMotion="user">/);
    assert.match(appSrc, /<AnimatePresence mode="popLayout" initial=\{false\}/);
    assert.match(appSrc, /MAIN_ROUTER_VIEW_VARIANTS/);
    assert.match(appSrc, /data-router-view=\{activeRouteKey\}/);
    assert.doesNotMatch(appSrc, /mode="wait"/);
    assert.doesNotMatch(appSrc, /will-change-\[transform,opacity\]/);
    // React.Suspense must live inside motion.div so lazy loading never unmounts AnimatePresence
    assert.ok(
      appSrc.indexOf('<AnimatePresence') < appSrc.indexOf('<React.Suspense fallback={<FullViewSkeleton'),
      'React.Suspense doit être placé à l\'intérieur de AnimatePresence / motion.div'
    );
    // Admin console preloaded proactively when user has admin access
    assert.match(appSrc, /preloadViews\(\['admin_console'/);
  });

  await t.test('Transitions Framer Motion natives (push/pop/modal/reducedMotion) dans viewTransitions', () => {
    assert.equal(getViewNavigationDirection(null, 'landing'), 0);
    assert.equal(getViewNavigationDirection('landing', 'login_vendeur'), 1);
    assert.equal(getViewNavigationDirection('vendeur_dashboard', 'vendeur_settings'), 1);
    assert.equal(getViewNavigationDirection('vendeur_settings', 'vendeur_dashboard'), -1);
    assert.equal(getViewNavigationDirection('livreur_dashboard', 'livreur_settings'), 1);
    assert.equal(getViewNavigationDirection('livreur_settings', 'livreur_dashboard'), -1);

    assert.equal(getViewTransitionKind('vendeur_dashboard', 'vendeur_new_delivery'), 'modal_up');
    assert.equal(getViewTransitionKind('vendeur_dashboard', 'vendeur_settings'), 'tab');
    assert.equal(getViewTransitionKind('landing', 'login_livreur'), 'stack');

    const pushCtx = computeViewTransitionContext('vendeur_dashboard', 'vendeur_settings', false);
    const popCtx = computeViewTransitionContext('vendeur_settings', 'vendeur_dashboard', false);
    const modalCtx = computeViewTransitionContext('vendeur_dashboard', 'vendeur_new_delivery', false);
    const reducedCtx = computeViewTransitionContext('vendeur_dashboard', 'vendeur_settings', true);

    const resolveInitial = MAIN_ROUTER_VIEW_VARIANTS.initial as (ctx?: any) => Record<string, any>;
    const resolveExit = MAIN_ROUTER_VIEW_VARIANTS.exit as (ctx?: any) => Record<string, any>;

    assert.equal(resolveInitial(pushCtx).x, 18);
    assert.equal(resolveExit(pushCtx).x, -12);
    assert.equal(resolveInitial(popCtx).x, -18);
    assert.equal(resolveExit(popCtx).x, 12);
    assert.equal(resolveInitial(modalCtx).y, 20);

    // Reduced motion removes spatial offsets
    assert.equal(resolveInitial(reducedCtx).x, 0);
    assert.equal(resolveInitial(reducedCtx).y, 0);
    assert.equal(resolveExit(reducedCtx).x, 0);

    // Budgets de latence <= 200ms
    assert.ok(VIEW_TRANSITION_DURATION_ENTER <= 0.2);
    assert.ok(VIEW_TRANSITION_DURATION_EXIT <= 0.15);
  });

  await t.test('Anti-flash écran noir : opacité >= 0.9, pas de __auth_loading__ pendant le login, préchargement et thème cohérent', () => {
    const resolveInitial = MAIN_ROUTER_VIEW_VARIANTS.initial as (ctx?: any) => Record<string, any>;
    const resolveExit = MAIN_ROUTER_VIEW_VARIANTS.exit as (ctx?: any) => Record<string, any>;

    const contexts = [
      computeViewTransitionContext('login_vendeur', 'vendeur_dashboard', false),
      computeViewTransitionContext('login_livreur', 'livreur_dashboard', false),
      computeViewTransitionContext('vendeur_dashboard', 'vendeur_tracking', false),
      computeViewTransitionContext('vendeur_dashboard', 'vendeur_new_delivery', false),
      computeViewTransitionContext('landing', 'login_vendeur', false),
      computeViewTransitionContext('vendeur_dashboard', 'vendeur_settings', true),
    ];

    for (const ctx of contexts) {
      assert.ok(resolveInitial(ctx).opacity >= NO_BLANK_EXIT_MIN_OPACITY, `initial opacity trop faible pour ${ctx.kind}`);
      assert.ok(resolveExit(ctx).opacity >= NO_BLANK_EXIT_MIN_OPACITY, `exit opacity trop faible pour ${ctx.kind}`);
      assert.ok((resolveInitial(ctx).zIndex ?? 0) > (resolveExit(ctx).zIndex ?? 0), `initial doit être au-dessus de exit pour ${ctx.kind}`);
      assert.equal(resolveExit(ctx).pointerEvents, 'none', `exit doit désactiver pointerEvents pour ${ctx.kind}`);
    }

    // Pendant un login actif, onAuthStateChanged peut poser firebaseUser avant userProfile
    assert.equal(
      shouldShowSessionResolvingScreen({
        isAuthLoading: false,
        hasFirebaseUser: true,
        hasUserProfile: false,
        currentView: 'login_vendeur',
      }),
      false
    );
    assert.equal(
      shouldShowSessionResolvingScreen({
        isAuthLoading: false,
        hasFirebaseUser: true,
        hasUserProfile: false,
        currentView: 'login_livreur',
      }),
      false
    );
    assert.equal(
      shouldShowSessionResolvingScreen({
        isAuthLoading: false,
        hasFirebaseUser: true,
        hasUserProfile: false,
        currentView: 'register',
      }),
      false
    );
    assert.equal(
      shouldShowSessionResolvingScreen({
        isAuthLoading: false,
        hasFirebaseUser: true,
        hasUserProfile: false,
        currentView: 'landing',
      }),
      false
    );
    // En boot initial ou sur vue protégée sans profil, la résolution de session reste active
    assert.equal(
      shouldShowSessionResolvingScreen({
        isAuthLoading: true,
        hasFirebaseUser: false,
        hasUserProfile: false,
        currentView: 'login_vendeur',
      }),
      true
    );
    assert.equal(
      shouldShowSessionResolvingScreen({
        isAuthLoading: false,
        hasFirebaseUser: true,
        hasUserProfile: false,
        currentView: 'vendeur_dashboard',
      }),
      true
    );

    const appSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/App.tsx'), 'utf8');
    const appCtxSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/context/AppContext.tsx'), 'utf8');
    const loginVendeurSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/LoginVendeurPage.tsx'), 'utf8');
    const loginLivreurSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/LoginLivreurPage.tsx'), 'utf8');
    const registerSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/RegisterPage.tsx'), 'utf8');
    const landingSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/views/LandingPage.tsx'), 'utf8');
    const initialLoaderCss = fs.readFileSync(path.resolve(process.cwd(), 'public/initial-loader.css'), 'utf8');
    const indexCss = fs.readFileSync(path.resolve(process.cwd(), 'src/index.css'), 'utf8');
    const skeletonSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/components/common/LoadingSkeleton.tsx'), 'utf8');

    // App.tsx utilise shouldShowSessionResolvingScreen et surface sombre cohérente #0f172a
    assert.match(appSrc, /shouldShowSessionResolvingScreen\(/);
    assert.match(appSrc, /dark:bg-\[#0f172a\]/);
    assert.match(skeletonSrc, /dark:bg-\[#0f172a\]/);
    assert.match(indexCss, /background-color:\s*#0f172a/);

    // AppContext utilise React.startTransition pour éviter les flashes Suspense
    assert.match(appCtxSrc, /React\.startTransition\(/);

    // Préchargement proactif sur les vues d'authentification et la landing page
    assert.match(loginVendeurSrc, /preloadViews\(\['vendeur_dashboard'/);
    assert.match(loginLivreurSrc, /preloadViews\(\['livreur_dashboard'/);
    assert.match(registerSrc, /preloadViews\(\['verify_email'/);
    assert.match(landingSrc, /preloadView\('login_vendeur'\)/);
    assert.match(landingSrc, /preloadView\('login_livreur'\)/);
    assert.ok(PRIORITY_PRELOAD_MAP.verify_email?.includes('vendeur_dashboard'));
    assert.ok(PRIORITY_PRELOAD_MAP.verify_email?.includes('livreur_dashboard'));

    // initial-loader.css respecte le mode clair par défaut et html.dark pour le mode sombre
    assert.match(initialLoaderCss, /background:\s*#f8fafc/);
    assert.match(initialLoaderCss, /html\.dark\s+#initial-loader/);
  });
});
