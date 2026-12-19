# Configuration Sandbox & Production Mobile Money — LivraLink (Bénin)

Ce document décrit les **contrats officiels vérifiés** pour chaque prestataire pris en charge dans `src/server/mobileMoneyAdapters.ts` et `src/server/mobileMoneyProvider.ts`.

> **Sécurité** : Le mode `simulator` est **strictement interdit** lorsque `NODE_ENV=production`. Aucun secret ne doit être commité dans le dépôt (utilisez Google Cloud Secret Manager / Firebase App Hosting secrets).

## 1. Tableau de disponibilité au Bénin (`XOF`)

| Prestataire | Disponible Bénin | Collectes | Retraits (Payout) | Signature Webhook | Vérification S2S |
| --- | :---: | :---: | :---: | --- | --- |
| **FedaPay** | ✅ Oui | ✅ Oui | ✅ Oui (`mtn_open`, `moov`, `sbin`) | `X-FEDAPAY-SIGNATURE: t=...,s=...` (HMAC-SHA256 `${t}.${rawBody}`) | `GET /v1/transactions/:id` / `GET /v1/payouts/:id` |
| **Kkiapay** | ✅ Oui | ✅ Oui | ❌ Non exposé via API REST publique simple (fail-closed) | `x-kkiapay-secret` (comparaison temps constant) | **Obligatoire** : `POST /api/v1/transactions/status` |
| **MTN MoMo** | ✅ Oui | ✅ Oui | ✅ Oui (asynchrone `202 Accepted`) | `x-callback-token` / `x-momo-callback-token` | **Obligatoire** : `GET /disbursement/v1_0/transfer/:ref` |
| **Wave Business** | ❌ Non natif (`+229`) | ✅ (hors Bénin) | ✅ (hors Bénin ; `+229` bloqué par défaut) | `Wave-Signature: t=...,v1=...` (HMAC-SHA256 `${t}.${rawBody}`) | `GET /v1/payout/:id` |

## 2. Variables d’environnement requises par prestataire

### FedaPay (Recommandé pour démarrer au Bénin)
- `PAYOUT_PROVIDER_MODE=fedapay`
- `MOBILE_MONEY_API_BASE_URL=https://sandbox-api.fedapay.com/v1` (live : `https://api.fedapay.com/v1`)
- `MOBILE_MONEY_API_KEY` : clé secrète FedaPay (`sk_sandbox_...` ou `sk_live_...`)
- `MOBILE_MONEY_WEBHOOK_SECRET` : secret endpoint webhook (`wh_dev_...` ou `wh_live_...`)

Modes Bénin supportés : `mtn_open` (MTN Bénin), `moov` (Moov Bénin), `sbin` (Celtiis Bénin).

### Kkiapay (Collectes uniquement côté adaptateur actuel)
- `PAYOUT_PROVIDER_MODE=kkiapay`
- `MOBILE_MONEY_API_BASE_URL=https://api.kkiapay.me`
- `MOBILE_MONEY_API_KEY` : clé publique (`x-api-key`)
- `KKIAPAY_PRIVATE_KEY` : clé privée (`x-private-key`)
- `KKIAPAY_SECRET_KEY` : clé secrète (`x-secret`)
- `MOBILE_MONEY_WEBHOOK_SECRET` : secret hash webhook (`x-kkiapay-secret`)

> **Important** : l’adaptateur de retrait Kkiapay échoue volontairement en mode fermé (`PAYOUT_UNSUPPORTED_KKIAPAY`). Utilisez FedaPay ou MTN MoMo pour les retraits.

### MTN Mobile Money (Bénin Disbursement)
- `PAYOUT_PROVIDER_MODE=mtn_momo`
- `MOBILE_MONEY_API_BASE_URL=https://sandbox.momodeveloper.mtn.com` (live : `https://momoapi.momo.africa` ou URL régionale contractuelle)
- `MOBILE_MONEY_API_KEY` : jeton OAuth2 Bearer Disbursement
- `MTN_MOMO_SUBSCRIPTION_KEY` : `Ocp-Apim-Subscription-Key` produit Disbursements
- `MTN_MOMO_TARGET_ENVIRONMENT=sandbox` (live : `mtnbenin`)
- `MTN_MOMO_CALLBACK_URL=https://<votre-domaine>/api/webhooks/mobile-money` (le domaine doit correspondre au `providerCallbackHost`)
- `MOBILE_MONEY_WEBHOOK_SECRET` : jeton attendu dans `x-callback-token`

> **Asynchrone** : MTN MoMo répond `HTTP 202 Accepted`. LivraLink conserve le retrait en état **incertain / en attente** jusqu’à confirmation par callback + vérification S2S ou réconciliation admin.

### Wave Business API
- Non recommandé pour les numéros béninois `+229` car Wave n’y déploie pas de portefeuilles locaux grand public.
- Les transferts `+229` sont bloqués par défaut (`WAVE_BENIN_UNSUPPORTED`). N’activer `WAVE_ALLOW_BENIN_CORRIDOR=true` qu’avec un accord transfrontalier officiel.

## 3. Frais, plafonds et validation sandbox à effectuer

Les frais exacts, montants minimaux/maximaux par transaction et plafonds journaliers dépendent de votre **contrat marchand officiel** auprès de FedaPay, Kkiapay ou MTN Bénin (ne pas figer de taux supposés dans le code).

Étapes de validation sandbox restantes :
1. Créer un compte marchand **sandbox** FedaPay (recommandé) et/ou MTN MoMo Developer.
2. Configurer l’URL webhook `/api/webhooks/mobile-money` et renseigner les secrets de test hors dépôt.
3. Valider 1 collecte réussie, 1 collecte échouée, 1 montant divergent, 1 devise autre que `XOF`, 1 rejeu webhook, 1 retrait réussi et 1 retrait échoué/en attente `202`.
4. Vérifier la réconciliation dans la Console Admin avant toute bascule en production.
