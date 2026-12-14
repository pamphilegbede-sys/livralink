# Commission Plateforme 5% après Confirmation de Livraison — Guide Technique & Opérationnel

## 1. Résumé & Règle de Sécurité Production
- **Taux configurable par défaut :** `5%` (`commissions.platformCommissionPercent = 5`).
- **État par défaut en production :** **DÉSACTIVÉE** (`commissions.commissionEnabled = false`).
  - Tant qu'un administrateur autorisé n'active pas l'interrupteur depuis l'interface d'administration, **aucune commission n'est prélevée** (`0 FCFA`, 100% des frais de livraison reviennent au livreur).
- **Moment du calcul :** Uniquement **après confirmation finale de la livraison** (`status === 'livree'`) dans la transaction atomique serveur `completeDeliveryPod()` (`POST /api/deliveries/:orderId/complete-pod`).
  - Les commandes annulées (`echec`), en attente (`en_attente`) ou en cours (`en_cours`) ne génèrent **jamais** de commission réelle.

---

## 2. Paramètre Configurable & Persistance
Stocké dans Firestore sous `system_config/platform_settings` (section `commissions`) :
```json
{
  "commissions": {
    "commissionEnabled": false,
    "platformCommissionPercent": 5,
    "vendorCommissionPercent": 0,
    "courierCommissionPercent": 0,
    "serviceFeePercent": 0,
    "withdrawalFeePercent": 0,
    "withdrawalFixedFeeFCFA": 0,
    "transactionFeePercent": 0,
    "feeMode": "percentage"
  }
}
```
- Lorsque `commissionEnabled === false`, le taux configuré (`5%`) reste **conservé en base** mais le calcul effectif renvoie `0 FCFA`.
- Toute modification passe par `POST /api/platform/config` avec contrôle RBAC (`finance.manage` ou `pricing.manage`), validation des bornes (`0%` à `50%`, booléen strict) et enregistrement dans `admin_audit_logs`.

---

## 3. Flux Transactionnel Serveur (Post-Livraison)
Dans `src/server/p0Security.ts` (`completeDeliveryPod`) :
1. Lecture transactionnelle de `deliveries/{id}`, `system_config/platform_settings`, `wallet_transactions/wtx_pod_{id}` et `wallet_transactions/wtx_comm_{id}` avant toute écriture.
2. Vérification du code OTP client + signature tactile et passage atomique au statut `livree`.
3. Calcul via `calculatePostDeliveryCommission()` :
   - Si `commissionEnabled === true` :
     - `commissionFCFA = Math.round(deliveryFeeFCFA * rate / 100)` *(ex. 5% de 1 500 FCFA = 75 FCFA)*
     - `netCourierFCFA = Math.max(0, deliveryFeeFCFA - commissionFCFA)` *(1 425 FCFA)*
   - Si `commissionEnabled === false` :
     - `commissionFCFA = 0`, `netCourierFCFA = deliveryFeeFCFA` *(1 500 FCFA)*.
4. Écritures atomiques et idempotentes :
   - Crédit portefeuille livreur (`wtx_pod_{id}`) avec détail brut / commission / net.
   - Si `commissionFCFA > 0`, écriture grand livre plateforme (`wtx_comm_{id}`, `type: 'platform_commission'`, `idempotencyKey: 'pod_commission_{id}'`).
   - Scellement de `commissionSnapshot` (`calculatedOnConfirmation: true`, `confirmedAt`) et `remunerationSnapshot` sur le document de livraison.

---

## 4. Fichiers Modifiés & Ajoutés

### Serveur & Logique Métier
- `src/types/index.ts` : ajout de `commissionEnabled` dans `CommissionsConfig` et des métadonnées de confirmation dans `DeliveryCommissionSnapshot` et `DeliveryRemunerationSnapshot`.
- `src/utils/pricingCalculator.ts` : valeur par défaut `commissionEnabled: false`, `platformCommissionPercent: 5`, fonction pure `calculatePostDeliveryCommission()`, respect de `commissionEnabled` dans `calculateCourierRemuneration()` et `calculateCommissionBreakdown()`.
- `src/server/platformConfigService.ts` : normalisation et sauvegarde de `commissionEnabled`, synchronisation `pricingRules.commissionRatePercent`, exposition non sensible dans `/api/public/config`.
- `src/server/p0Security.ts` : calcul et écriture atomique/idempotente de la commission dans `completeDeliveryPod()` après validation POD.
- `server.ts` : validation et audit log sur `POST /api/platform/config`, exposition des champs de commission sur `POST /api/deliveries/:orderId/complete-pod`, alignement `GET /api/admin/finance/summary` et `GET /api/admin/couriers/:uid` sur les livraisons `livree`.

### Interface Administrateur, Livreur & Vendeur
- `src/components/admin/AdminPricingFinancePanel.tsx` : ajout de l’interrupteur **ON/OFF** dans **Finance > Barème Commissions & Frais Plateforme** et indicateur d’état dans le simulateur tarifaire.
- `src/components/views/AdminOverviewDashboard.tsx` : calcul du KPI *Commissions Plateforme* restreint aux courses confirmées (`status === 'livree'`).
- `src/utils/adminReconciliation.ts` : transmission complète des snapshots (`pricingSnapshot`, `remunerationSnapshot`, `commissionSnapshot`) vers le client.
- `src/context/AppContext.tsx` : synchronisation de `commissions` depuis `/api/public/config`.
- `src/components/views/LivreurDeliveryHistory.tsx`, `LivreurDashboard.tsx`, `LivreurMissions.tsx` : affichage du gain net réel après commission ou `0%` si désactivée.
- `src/components/views/VendeurSettings.tsx` : affichage dynamique du statut réel de la commission au lieu du texte figé `0%`.

### Tests Sandbox (Sans Paiements Réels)
- `src/tests/deliveryCommissionSandbox.test.ts` : suite automatisée en mémoire isolée (aucune écriture Firestore réelle, aucun paiement réel).
- `src/utils/deliveryValidationTests.ts` : vérification pure ON (5%) / OFF (0%) intégrée aux tests sandbox de la console admin.

---

## 5. Procédure de Validation avant Activation Production
1. Exécuter `npm test` et vérifier le succès de `deliveryCommissionSandbox.test.ts` ainsi que des suites financières P0/P1.
2. En console Admin, vérifier dans **Finance > Barème Commissions & Frais Plateforme** que l’interrupteur affiche bien **`Désactivée (0% appliqué)`** et le taux **`5%`**.
3. Lorsque vous êtes prêt à activer en production après recette, basculer simplement l’interrupteur sur **ON** (`Activée (5%)`) : seules les livraisons confirmées (`livree`) à partir de cet instant prélèveront 5%.
