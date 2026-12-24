# Guide de génération et publication de l’APK Android LivraLink (TWA)

LivraLink est déjà entièrement préparé pour Android :
- Manifeste PWA complet (`lang: "fr"`, `display: "standalone"`, `start_url: "/"`)
- Icône `any` (`pwa-192x192.png`, `pwa-512x512.png`) et icône `maskable` dédiée (`pwa-maskable-512x512.png`)
- Section de téléchargement APK et bouton d’installation PWA intégrés sur la landing page (`#application-mobile`), les pages de connexion et les paramètres
- Routes serveur prêtes :
  - `GET /.well-known/assetlinks.json` (suppression de la barre Chrome en mode plein écran)
  - `GET /api/public/mobile-app` (détection automatique de la disponibilité de l’APK — zéro lien mort 404)
  - `GET /downloads/livralink.apk` (téléchargement avec en-têtes `application/vnd.android.package-archive` et redirection HTTPS optionnelle)

---

## Méthode A — La plus rapide : PWABuilder (10 minutes, sans code)

1. Rendez-vous sur [https://www.pwabuilder.com/](https://www.pwabuilder.com/).
2. Saisissez `https://livralink.oxy-dev.cc/` puis lancez l’analyse.
3. Vérifiez que le manifeste et l’icône `maskable` sont bien détectés, puis cliquez sur **Package for stores → Android**.
4. Renseignez :
   - **Package ID** : `cc.oxydev.livralink`
   - **App name** : `LivraLink`
   - **Signing key** : laissez PWABuilder créer une nouvelle clé (et **conservez précieusement le fichier `.keystore` et ses mots de passe** pour toutes vos futures mises à jour).
5. Téléchargez le ZIP généré : il contient :
   - `LivraLink.apk` (à installer directement sur Android et partager sur WhatsApp)
   - `LivraLink.aab` (pour une future publication sur le Google Play Store)
   - `assetlinks.json` (contenant votre empreinte **SHA-256**).

---

## Méthode B — Automatisée : GitHub Actions

Un workflow prêt à l’emploi est disponible dans `.github/workflows/build-android-apk.yml`.

1. Générez une clé de signature Android une seule fois sur votre poste :
   ```bash
   keytool -genkeypair -v -keystore livralink.keystore -alias livralink -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Ajoutez ces 4 secrets dans **GitHub → Settings → Secrets and variables → Actions** :
   - `ANDROID_KEYSTORE_BASE64` (contenu encodé en base64 de `livralink.keystore`)
   - `ANDROID_KEYSTORE_PASSWORD`
   - `ANDROID_KEY_ALIAS` (ex : `livralink`)
   - `ANDROID_KEY_PASSWORD`
3. Dans **GitHub → Actions → Build LivraLink Android APK (TWA)**, cliquez sur **Run workflow**.
4. Récupérez `app-release-signed.apk` et `app-release-bundle.aab` dans les **Artifacts**, et notez l’empreinte `SHA256:` affichée dans le journal.

---

## Activer le plein écran sans barre Chrome (`assetlinks.json`)

Pour que l’APK s’ouvre comme une application 100 % native (sans la barre d’adresse du navigateur) :

Ajoutez cette variable d’environnement dans votre hébergement (App Hosting / Cloud Run / Render) :

```env
ANDROID_PACKAGE_NAME=cc.oxydev.livralink
ANDROID_SHA256_FINGERPRINTS=AA:BB:CC:...   # Empreinte SHA-256 exacte de votre clé de signature
```

Vous pouvez aussi passer le JSON complet via `ANDROID_ASSETLINKS_JSON`.
Vérification : `https://livralink.oxy-dev.cc/.well-known/assetlinks.json` doit répondre `HTTP 200` avec votre tableau JSON.

---

## Publier le fichier APK sur la landing page

Deux options au choix (dès que l’une des deux est active, le bouton **« Télécharger l’APK Android »** s’active automatiquement sur toute la plateforme) :

1. **Recommandé (léger pour le serveur)** : téléversez `LivraLink.apk` sur **Firebase Storage** (public en lecture) ou **GitHub Releases**, puis configurez :
   ```env
   ANDROID_APK_URL=https://votre-lien-https-direct/LivraLink.apk
   ANDROID_APK_VERSION=2.4.0
   ANDROID_APK_SIZE_LABEL=2,1 Mo
   ```
2. **Hébergement local direct** : placez le fichier renommé `livralink.apk` dans :
   ```text
   public/downloads/livralink.apk
   ```
   Puis redéployez l’application (Workbox exclut déjà `**/*.apk` du cache service worker).

---

## Évolutions possibles plus tard

- **Google Play Store** : créez un compte Google Play Console (25 $ à vie) et publiez le `.aab` généré pour supprimer définitivement l’avertissement Android « source inconnue ».
- **GPS continu écran éteint pour les livreurs** : si le suivi en arrière-plan écran verrouillé devient indispensable, une application dédiée livreurs pourra être encapsulée avec **Capacitor** (en adaptant alors Google Sign-In natif et les origines Google Maps).
