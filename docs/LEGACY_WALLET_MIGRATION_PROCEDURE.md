# Procédure de Réconciliation et de Migration des Anciens Soldes (`walletBalanceFCFA`)

> **Statut** : Procédure validée (Lot P0-E). Aucune migration destructive ni conversion automatique en solde retirable n'est autorisée.

## 1. Principe directeur

L'ancien champ unique `users/{uid}.walletBalanceFCFA` mélangeait potentiellement :
1. des gains électroniques vendeurs légitimes (Option 3 `full_online`),
2. des rémunérations électroniques livreurs légitimes (Options 2 et 3),
3. des encaissements physiques en espèces (Option 1 `cash_on_delivery`, **non retirables**),
4. des écritures ambiguës, partielles ou non réconciliées.

**Règle absolue** :
- Tous les soldes historiques sont **gelés** dans un compartiment d'archive distinct (`legacyWalletBalanceFCFA`, `legacyWalletFrozen: true`, `legacyWalletFrozenAt`, collection `legacy_wallet_archives/{uid}`).
- Aucune conversion automatique vers `vendorWalletBalanceFCFA` ni `courierWalletBalanceFCFA` n'est exécutée.
- Le champ historique `walletBalanceFCFA` et toutes les écritures `wallet_transactions` sont **conservés intactement** (traçabilité d'audit).

## 2. Classification obligatoire en 4 catégories

Le script `scripts/reconcile-legacy-wallets.ts` classe chaque écriture dans :
1. `confirmed_electronic_vendor` : commande Option 3 `full_online` confirmée `paid`, crédit vendeur.
2. `confirmed_electronic_courier` : commande Option 2 ou 3 confirmée `paid`, crédit livreur.
3. `cash_option1_non_withdrawable` : encaissement espèces Option 1 (`cash_on_delivery`) — **jamais retirable**.
4. `ambiguous_or_unreconciled` : écritures sans mode clair, sans statut final (`committed`/`paid`/`settled`), ou divergentes.

Tout écart entre `walletBalanceFCFA` et la somme algébrique calculée sur `wallet_transactions` déclenche le statut `discrepancy_manual_review`.

## 3. Étapes d'exécution (dans l'ordre)

### Étape 1 — Audit en lecture seule (`--dry-run`)
```bash
npx tsx scripts/reconcile-legacy-wallets.ts --dry-run
```
- Aucune écriture Firestore n'est effectuée.
- Génère `reports/legacy-wallet-reconciliation-<timestamp>.json`.

### Étape 2 — Validation financière humaine
L'équipe Finance / SuperAdmin doit examiner :
- `totalLegacyBalanceFCFA`,
- `totalsByCategory`,
- chaque utilisateur ayant `reconciliationStatus = 'discrepancy_manual_review'`,
- chaque avertissement (`warnings`).

### Étape 3 — Gel additif et réversible (`--apply`)
Uniquement après sauvegarde complète Firestore et validation humaine :
```bash
npx tsx scripts/reconcile-legacy-wallets.ts --apply
```
Actions effectuées :
- Écrit un instantané local `reports/legacy-wallet-backup-before-freeze-<timestamp>.json`.
- Ajoute sur `users/{uid}` :
  - `legacyWalletBalanceFCFA`
  - `legacyWalletFrozen: true`
  - `legacyWalletFrozenAt`
  - `legacyWalletReconciliationStatus`
- Crée le document d'archive `legacy_wallet_archives/{uid}` avec `autoTransferredToWithdrawable: false`.
- **Ne modifie ni `walletBalanceFCFA`, ni `vendorWalletBalanceFCFA`, ni `courierWalletBalanceFCFA`, ni `wallet_transactions`.**

### Étape 4 — Régularisation individuelle (hors script automatique)
Chaque transfert éventuel d'une portion vérifiée (`confirmed_electronic_vendor` ou `confirmed_electronic_courier`) doit faire l'objet :
- d'une pièce justificative (commande + référence SasPay vérifiée),
- d'une écriture append-only distincte dans le journal cible (`vendor_wallet_transactions` ou `courier_wallet_transactions`),
- d'un journal d'audit administrateur motivé.

## 4. Plan de rollback (réversibilité)

En cas d'erreur avant toute régularisation manuelle :
1. Restaurer depuis `reports/legacy-wallet-backup-before-freeze-<timestamp>.json` les drapeaux `legacyWalletFrozen` / `legacyWalletFrozenAt` / `legacyWalletBalanceFCFA`.
2. Les champs `walletBalanceFCFA` et `wallet_transactions` n'ayant jamais été modifiés ni supprimés, l'intégrité historique est préservée à 100 %.

## 5. Date de coupure historique (`LEGACY_PAYOUT_CUTOFF_MS` = `2026-07-01`)

- **Valeur par défaut retenue dans le code** : `2026-07-01T00:00:00.000Z` (`DEFAULT_LEGACY_PAYOUT_CUTOFF_MS`).
- **Justification technique** : cette borne fixe une frontière stricte antérieure au basculement définitif vers les compartiments isolés (`vendorWalletBalanceFCFA` / `courierWalletBalanceFCFA` et `vendor_wallet_transactions` / `courier_wallet_transactions`). Toute opération horodatée à compter du `2026-07-01T00:00:00.000Z`, ou dépourvue d'horodatage vérifiable (`AMBIGUOUS_LEGACY_PAYOUT`), ne peut jamais réactiver ni modifier `walletBalanceFCFA` et ne peut pas être régularisée automatiquement vers `legacy_historical`.
- **Verrouillage en production (`NODE_ENV=production`)** : aucune variable d'environnement `LEGACY_PAYOUT_CUTOFF_MS` ne peut repousser cette coupure au-delà du `2026-07-01T00:00:00.000Z` ni dans le futur ; une configuration invalide ou excessive lève une erreur explicite de configuration (`CONFIGURATION_ERROR`) afin d'empêcher tout contournement en production. Les surcharges restent strictement réservées aux environnements de test.
- **Décision officielle de migration requise** : cette date (`2026-07-01T00:00:00.000Z`) doit être confirmée ou avancée (jamais reculée sans décision collégiale) lors de la validation officielle du calendrier de gel et de migration par la direction financière et le Super-Administrateur.

