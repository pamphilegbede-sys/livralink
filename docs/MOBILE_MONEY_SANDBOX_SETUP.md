# Configuration Sandbox & Production Mobile Money — LivraLink (Bénin)

Ce document décrit les **contrats officiels vérifiés** pour chaque prestataire pris en charge dans `src/server/mobileMoneyAdapters.ts` et `src/server/mobileMoneyProvider.ts`.

> **Sécurité** : Le mode `simulator` est **strictement interdit** lorsque `NODE_ENV=production`. Aucun secret ne doit être commité dans le dépôt (utilisez Google Cloud Secret Manager / Firebase App Hosting secrets).

## 1. Tableau de disponibilité au Bénin (`XOF` / `BJ`)

| Prestataire | Statut LivraLink | Collectes (PAYIN) | Retraits (PAYOUT) | Signature Webhook | Vérification S2S |
| --- | :---: | :---: | :---: | --- | --- |
| **SasPay** | **Prestataire unique actif** | Oui (`POST /checkout-sessions/`) | Isolé / désactivé par défaut (liste blanche IP marchand requise) | `X-Webhook-Signature` + `X-Webhook-Timestamp` + `X-Webhook-Event` (HMAC-SHA256 `${timestamp}.${rawBody}`, fenêtre 5 min) | **Obligatoire** : `GET /api/v1/payments/{payment_id}/verify/` |
| **Kkiapay** | Secondaire | Oui | Non exposé via API REST publique simple (fail-closed) | `x-kkiapay-secret` (comparaison temps constant) | **Obligatoire** : `POST /api/v1/transactions/status` |
| **MTN MoMo** | Secondaire | Oui | Oui (asynchrone `202 Accepted`) | `x-callback-token` / `x-momo-callback-token` | **Obligatoire** : `GET /disbursement/v1_0/transfer/:ref` |
| **Wave Business** | Non natif (`+229`) | Hors Bénin | Hors Bénin (`+229` bloqué par défaut) | `Wave-Signature: t=...,v1=...` (HMAC-SHA256 `${t}.${rawBody}`) | `GET /v1/payout/:id` |

## 2. Variables d’environnement — SasPay (Prestataire principal)

Documentation officielle : https://docs.saspay.me/
Tableau de bord marchand : https://app.saspay.me/

- `SASPAY_ENVIRONMENT` : `sandbox` (tests) ou `live` (production)
- `SASPAY_API_BASE_URL` :
  - Sandbox : `https://sandbox-api.saspay.me/api/v1`
  - Production : `https://api.saspay.me/api/v1`
- `SASPAY_API_KEY` : clé API secrète serveur (jamais exposée en `VITE_*`)
- `SASPAY_WEBHOOK_SECRET` : secret de signature webhook serveur (>= 16 caractères, jamais exposé en `VITE_*`)
- `SASPAY_ENABLED_NETWORKS` : réseaux Bénin confirmés actifs (par défaut `mtn_bj` uniquement — ne pas ajouter Moov Money ou Celtiis sans confirmation effective sur le compte marchand)

Événements webhook supportés :
- `transaction.created` : accusé de réception `HTTP 200` sans crédit ni marquage payé
- `transaction.success` : vérification S2S obligatoire puis crédit/marquage idempotent
- `transaction.failed` : mise à jour vers échec après vérification S2S
- `transaction.cancelled` : mise à jour vers annulé après vérification S2S

URL webhook à déclarer dans SasPay :
`https://<votre-domaine>/api/webhooks/mobile-money`

### Isolation PAYIN / PAYOUT
- Les encaissements (PAYIN) pour les commandes clients en ligne et les recharges du portefeuille prépayé de commissions livreurs passent par SasPay `POST /api/v1/checkout-sessions/`.
- Cet endpoint ne documentant pas d'en-tête `Idempotency-Key`, LivraLink verrouille la création de session via une transaction Firestore (`payment_sessions` et `commission_topups`).
- Les paiements sortants (PAYOUT) via `POST /payouts/initialize/` exigent une **liste blanche IP marchand** chez SasPay (`403 ip_not_whitelisted`). Ils restent volontairement bloqués (`PAYOUT_REQUIRES_IP_WHITELIST`) jusqu'à activation et validation dédiée.

### Tarifs dynamiques
Ne jamais coder en dur des taux de frais exemples. Utilisez la route admin `GET /api/admin/saspay/rates` (qui interroge `GET /api/v1/pricing/my-rates/`) et respectez le `fee_charge_mode` retourné (`ADD_ON` ou `DEDUCTED`).

## 3. Autres prestataires (compatibilité / historique)

### FedaPay (définitivement retiré)
L'intégration exécutable FedaPay (API, création/vérification S2S, webhooks, CSP et variables d'environnement) a été définitivement supprimée. Les éventuels enregistrements historiques `provider: 'fedapay'` déjà présents en base restent **strictement en lecture seule** : aucun appel API sortant ni crédit automatique n'est effectué, et toute ancienne recharge non réconciliée exige une réconciliation administrative manuelle.

### Kkiapay / MTN MoMo / Wave
- **Kkiapay** : `PAYOUT_UNSUPPORTED_KKIAPAY` (collectes uniquement).
- **MTN MoMo** : transfert asynchrone `202 Accepted` avec vérification S2S obligatoire.
- **Wave** : bloqué sur `+229` par défaut (`WAVE_BENIN_UNSUPPORTED`).

## 4. Liste de vérification avant mise en production SasPay
1. Créer et vérifier le compte marchand sur https://app.saspay.me/.
2. Provisionner `SASPAY_API_KEY` et `SASPAY_WEBHOOK_SECRET` dans Secret Manager / variables serveur.
3. Configurer l’URL webhook `https://<votre-domaine>/api/webhooks/mobile-money` avec les 4 événements `transaction.*`.
4. Confirmer les réseaux Bénin actifs au-delà de `mtn_bj` avant de modifier `SASPAY_ENABLED_NETWORKS`.
5. Vérifier les tarifs réels via le bouton **« Consulter mes tarifs SasPay »** dans l'administration.
6. Valider des transactions réelles Sandbox puis une transaction Live avant ouverture générale.
7. Pour activer éventuellement les PAYOUT, fournir une IP sortante statique et l'ajouter à la liste blanche SasPay.
