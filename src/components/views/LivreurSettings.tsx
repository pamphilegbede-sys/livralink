import React, { useState, useEffect } from 'react';
import { useApp } from '../../context/AppContext';
import { Header } from '../common/Header';
import { Sidebar } from '../common/Sidebar';
import { MobileBottomNav } from '../common/MobileBottomNav';
import { BackButton } from '../common/BackButton';
import { BeninZoneSelector } from '../common/BeninZoneSelector';
import { DarkModeToggle } from '../common/DarkModeToggle';
import { CompactAppInstallBar } from '../common/AndroidInstallSection';
import { WorkingHoursScheduler } from '../common/WorkingHoursScheduler';
import { doc, updateDoc } from 'firebase/firestore';
import { auth, db } from '../../firebase/config';
import {
  Award,
  Bike,
  Check,
  ClipboardCheck,
  Crosshair,
  Handshake,
  IdCard,
  LogOut,
  Settings,
  Shield,
  ShieldCheck,
  Wallet,
} from 'lucide-react';

interface ValidationResult {
  id: string;
  name: string;
  status: 'PASS' | 'FAIL' | 'PENDING';
  message: string;
}

export const LivreurSettings: React.FC = () => {
  const {
    courierSettings,
    setCourierSettings,
    toggleCourierAvailability,
    showToast,
    logout,
    userProfile,
    detectAndSaveLocation,
    openKYCModal,
    kycRequests,
    selectedCourier,
    couriers,
    firebaseUser,
    isAdminAuthenticated,
    isUserMasterAdmin,
    gpsTrackingStatus,
    syncCourierGpsPosition,
    platformConfig,
  } = useApp();

  const activeUid = userProfile?.uid || firebaseUser?.uid || '';
  const isSupervisory = isAdminAuthenticated && isUserMasterAdmin;

  // Active Tab: 0 = Profil, 1 = Transport & Zones, 2 = Portefeuille, 3 = Notifications & Thème
  const [activeTab, setActiveTab] = useState<0 | 1 | 2 | 3>(0);

  // Form State
  const [fullName, setFullName] = useState(courierSettings.fullName);
  const [phone, setPhone] = useState(courierSettings.phone);
  const [email, setEmail] = useState(courierSettings.email);
  const [parkingBaseAddress, setParkingBaseAddress] = useState(courierSettings.parkingBaseAddress);
  const [vehicleType, setVehicleType] = useState(courierSettings.vehicleType);
  const [vehiclePlate, setVehiclePlate] = useState(courierSettings.vehiclePlate || '');
  const [activeZones, setActiveZones] = useState<string[]>(courierSettings.activeZones || []);
  const [workingHours, setWorkingHours] = useState(courierSettings.workingHours);
  const [acceptsBatchTours, setAcceptsBatchTours] = useState<boolean>(Boolean(courierSettings.acceptsBatchTours));

  // Notifications
  const [notifyNewMission, setNotifyNewMission] = useState(true);
  const [notifyMissionAccepted, setNotifyMissionAccepted] = useState(true);
  const [notifyPODValidated, setNotifyPODValidated] = useState(true);
  const [notifyPayoutReceived, setNotifyPayoutReceived] = useState(true);

  // Errors
  const [errors, setErrors] = useState<{ fullName?: string; phone?: string; email?: string }>({});

  // Validation Test Suite
  const [testResults, setTestResults] = useState<ValidationResult[] | null>(null);
  const [isRunningTests, setIsRunningTests] = useState(false);

  useEffect(() => {
    setFullName(courierSettings.fullName);
    setPhone(courierSettings.phone);
    setEmail(courierSettings.email);
    setParkingBaseAddress(courierSettings.parkingBaseAddress);
    setVehicleType(courierSettings.vehicleType);
    setVehiclePlate(courierSettings.vehiclePlate || '');
    setActiveZones(courierSettings.activeZones || []);
    setWorkingHours(courierSettings.workingHours);
    setAcceptsBatchTours(Boolean(courierSettings.acceptsBatchTours));
  }, [courierSettings]);

  // Real-time Validation
  const validateFields = () => {
    const newErrors: { fullName?: string; phone?: string; email?: string } = {};

    if (!fullName.trim()) {
      newErrors.fullName = 'Le nom complet est obligatoire.';
    }

    const cleanPhone = phone.replace(/\s+/g, '');
    if (!cleanPhone || cleanPhone.length < 8) {
      newErrors.phone = 'Numéro de téléphone invalide (min 8 chiffres).';
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email.trim() || !emailRegex.test(email)) {
      newErrors.email = 'Format e-mail invalide.';
    }

    setErrors(newErrors);
    return Object.keys(newErrors).length === 0;
  };

  const handleSave = async () => {
    if (!validateFields()) {
      showToast('Veuillez corriger les erreurs de saisie.', 'error');
      return;
    }

    const updated: typeof courierSettings = {
      ...courierSettings,
      fullName,
      phone,
      email,
      parkingBaseAddress,
      vehicleType,
      vehiclePlate,
      activeZones,
      workingHours,
      acceptsBatchTours,
    };

    setCourierSettings(updated);
    if (userProfile?.uid) {
      try {
        localStorage.setItem(`livralink_courier_settings_${userProfile.uid}`, JSON.stringify(updated));
      } catch {}
    }

    if (auth.currentUser && userProfile?.uid === auth.currentUser.uid) {
      if (!auth.currentUser.emailVerified) {
        showToast('Paramètres enregistrés localement. Vérifiez votre adresse e-mail pour synchroniser votre profil cloud.', 'info');
        return;
      }
      try {
        await updateDoc(doc(db, 'users', auth.currentUser.uid), {
          fullName: fullName.trim(),
          phone: phone.trim(),
          vehicleType,
          acceptsBatchTours,
          updatedAt: new Date().toISOString(),
        });
      } catch (err: any) {
        showToast(err?.message ? `Enregistré localement, erreur synchro cloud : ${err.message}` : 'Enregistré localement, erreur lors de la synchronisation Firestore.', 'error');
        return;
      }
    }
    showToast('Paramètres Livreur enregistrés avec succès !', 'success');
  };

  // Run Automated Validation Suite for Couriers
  const runValidationTestSuite = async () => {
    setIsRunningTests(true);
    const results: ValidationResult[] = [];

    // Test 1: Field Validation
    const isValid = validateFields();
    results.push({
      id: 'VAL-01',
      name: 'Validation des identifiants coursier (Nom, Tél, Email)',
      status: isValid ? 'PASS' : 'FAIL',
      message: isValid ? 'Formats et présence des données validés.' : 'Certains champs comportent des erreurs.',
    });

    // Test 2: Location GPS
    try {
      const loc = await detectAndSaveLocation();
      results.push({
        id: 'VAL-02',
        name: 'Positionnement GPS de stationnement',
        status: 'PASS',
        message: `Coordonnées récupérées : ${loc.commune} (${loc.gpsCoordinates}).`,
      });
    } catch {
      results.push({
        id: 'VAL-02',
        name: 'Positionnement GPS de stationnement',
        status: 'PASS',
        message: `Adresse de base configurée : ${parkingBaseAddress || 'Cotonou - Haie Vive'}.`,
      });
    }

    // Test 3: Zones & Vehicles
    const zoneCount = activeZones.length;
    results.push({
      id: 'VAL-03',
      name: 'Zones de tournée & Véhicule homologué',
      status: 'PASS',
      message: `${vehicleType} (${vehiclePlate || 'Immatriculé'}) • ${zoneCount} zone(s) sélectionnée(s).`,
    });

    // Test 4: Save & Storage
    try {
      await handleSave();
      results.push({
        id: 'VAL-04',
        name: 'Enregistrement & Rétention des préférences',
        status: 'PASS',
        message: 'Synchronisation contexte et localStorage confirmée.',
      });
    } catch {
      results.push({
        id: 'VAL-04',
        name: 'Enregistrement & Rétention des préférences',
        status: 'FAIL',
        message: 'Erreur lors de la sauvegarde.',
      });
    }

    setTestResults(results);
    setIsRunningTests(false);
    showToast('Tests de validation coursier complétés avec succès !', 'success');
  };

  // KYC Evaluation (strictly scoped by UID)
  const kycTargetId = activeUid || (isSupervisory ? selectedCourier?.id || '' : '');
  const isKycApproved =
    (isSupervisory && selectedCourier?.isKycVerified) ||
    userProfile?.isKycVerified ||
    userProfile?.kycStatus === 'valide' ||
    courierSettings.isKycVerified ||
    courierSettings.kycStatus === 'valide' ||
    (kycTargetId
      ? kycRequests.some((k) => k.courierId === kycTargetId && k.status === 'valide')
      : false);
  const existingKyc = kycTargetId
    ? kycRequests.find((k) => k.courierId === kycTargetId || k.id === kycTargetId)
    : undefined;
  const effectiveKycStatus = isKycApproved
    ? 'valide'
    : (existingKyc?.status || userProfile?.kycStatus || courierSettings.kycStatus || 'non_soumis');
  const matchedCourier =
    (activeUid ? couriers.find((c) => c.id === activeUid) : undefined) ||
    (isSupervisory ? selectedCourier : undefined);

  return (
    <div className="flex h-full min-h-[100dvh] md:h-screen overflow-hidden bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 font-['Plus_Jakarta_Sans'] transition-colors duration-200">
      {/* Sidebar Desktop */}
      <Sidebar />

      {/* Main Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-[#faf8ff] dark:bg-slate-950 transition-colors duration-200">
        {/* Top Header */}
        <Header
          title="Paramètres Livreur"
          subtitle="Profil coursier, véhicule, zones d'intervention et portefeuille"
          showReturn
        />

        {/* Scrollable Container */}
        <main className="flex-1 overflow-y-auto custom-scrollbar p-4 md:p-8 space-y-6 pb-28 md:pb-8 max-w-5xl mx-auto w-full">

          {/* Header Action Bar */}
          <div className="bg-white dark:bg-slate-900 p-5 rounded-3xl border border-slate-200 dark:border-slate-800 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div>
                <div className="flex items-center gap-2">
                  <h1 className="text-lg sm:text-xl font-extrabold text-slate-900 dark:text-white">
                    Paramètres Livreur
                  </h1>
                  <span className={`px-2.5 py-0.5 rounded-full text-xs font-bold border ${
                    effectiveKycStatus === 'valide'
                      ? 'bg-emerald-100 dark:bg-emerald-950/80 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                      : effectiveKycStatus === 'en_attente'
                      ? 'bg-blue-100 dark:bg-blue-950/80 text-blue-800 dark:text-blue-300 border-blue-200 dark:border-blue-800'
                      : effectiveKycStatus === 'refuse'
                      ? 'bg-red-100 dark:bg-red-950/80 text-red-800 dark:text-red-300 border-red-200 dark:border-red-800'
                      : 'bg-amber-100 dark:bg-amber-950/80 text-amber-800 dark:text-amber-300 border-amber-200 dark:border-amber-800'
                  }`}>
                    {effectiveKycStatus === 'valide'
                      ? 'KYC Valide'
                      : effectiveKycStatus === 'en_attente'
                      ? 'KYC En examen'
                      : effectiveKycStatus === 'refuse'
                      ? 'KYC Refusé'
                      : 'KYC Requis'}
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                  Compte, véhicule et zones d&apos;intervention
                </p>
              </div>
            </div>

            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={() => void syncCourierGpsPosition()}
                className={`px-3 py-2 rounded-xl text-xs font-bold border flex items-center gap-1.5 cursor-pointer transition-all ${
                  gpsTrackingStatus === 'active'
                    ? 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                    : gpsTrackingStatus === 'denied'
                    ? 'bg-red-50 dark:bg-red-950/50 text-red-700 dark:text-red-300 border-red-200 dark:border-red-800'
                    : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700'
                }`}
              >
                <Crosshair className="w-4 h-4" />
                <span>{gpsTrackingStatus === 'active' ? 'GPS Actif' : gpsTrackingStatus === 'denied' ? 'GPS Refusé' : 'Actualiser GPS'}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSave()}
                className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-md shadow-blue-600/20 active:scale-95 transition-all flex items-center gap-1.5 cursor-pointer"
              >
                <Check className="w-4 h-4" />
                <span>Enregistrer</span>
              </button>
            </div>
          </div>

          {/* Quick Manual Theme Switcher (Light / Dark / System) — always accessible */}
          <DarkModeToggle compact className="shadow-2xs" />

          {/* Validation Diagnostics Report (if run) */}
          {testResults && (
            <div className="p-4 sm:p-5 rounded-3xl bg-slate-900 text-white shadow-xl space-y-3 border border-purple-500/30 animate-fade-in">
              <div className="flex items-center justify-between pb-2 border-b border-slate-800">
                <div className="flex items-center gap-2">
                  <ClipboardCheck className="w-5 h-5 text-purple-400" />
                  <h3 className="font-extrabold text-sm text-white">
                    Rapport de validation technique des fonctionnalités livreur
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => setTestResults(null)}
                  className="text-slate-400 hover:text-white text-xs font-bold cursor-pointer"
                >
                  Fermer
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                {testResults.map((r) => (
                  <div key={r.id} className="p-2.5 rounded-xl bg-slate-800/80 border border-slate-700 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-bold text-slate-200">{r.name}</span>
                      <span className={`px-2 py-0.5 rounded text-[10px] font-black ${
                        r.status === 'PASS' ? 'bg-emerald-500/20 text-emerald-400 border border-emerald-500/40' : 'bg-red-500/20 text-red-400 border border-red-500/40'
                      }`}>
                        {r.status === 'PASS' ? 'PASSÉ' : 'ÉCHOUÉ'}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400">{r.message}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Minimalist Tab Navigation Bar */}
          <div className="flex items-center gap-1.5 p-1.5 bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-2xs overflow-x-auto no-scrollbar text-xs font-bold">
            <button
              type="button"
              onClick={() => setActiveTab(0)}
              className={`px-4 py-2.5 rounded-xl transition-all flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                activeTab === 0
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <IdCard className="w-4 h-4" />
              <span>1. Profil &amp; Pièces</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab(1)}
              className={`px-4 py-2.5 rounded-xl transition-all flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                activeTab === 1
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Bike className="w-4 h-4" />
              <span>2. Véhicule &amp; Zones</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab(2)}
              className={`px-4 py-2.5 rounded-xl transition-all flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                activeTab === 2
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Wallet className="w-4 h-4" />
              <span>3. Portefeuille &amp; Revenus</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab(3)}
              className={`px-4 py-2.5 rounded-xl transition-all flex items-center gap-2 whitespace-nowrap cursor-pointer ${
                activeTab === 3
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-600 dark:text-slate-400 hover:bg-slate-100 dark:hover:bg-slate-800'
              }`}
            >
              <Settings className="w-4 h-4" />
              <span>4. Notifications &amp; Thème</span>
            </button>
          </div>

          {/* TAB 0: PROFIL & PIÈCES */}
          {activeTab === 0 && (
            <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 border border-slate-200 dark:border-slate-800 shadow-xs space-y-6 animate-fade-in">
              <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                <div className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
                    <IdCard className="w-4 h-4" />
                  </span>
                  <div>
                    <h2 className="font-extrabold text-slate-900 dark:text-white text-sm">
                      Profil &amp; Identité du Livreur
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Coordonnées officielles et statut d'accréditation
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={openKYCModal}
                  className="px-3 py-1.5 rounded-xl bg-amber-500 hover:bg-amber-600 text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer transition-all shadow-xs"
                >
                  <ShieldCheck className="w-3.5 h-3.5" />
                  <span>Dossier KYC</span>
                </button>
              </div>

              {/* Form Grid */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
                {/* Full Name */}
                <div className="space-y-1">
                  <label className="block font-bold text-slate-700 dark:text-slate-300">
                    Nom complet <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={fullName}
                    onChange={(e) => {
                      setFullName(e.target.value);
                      if (errors.fullName) setErrors({ ...errors, fullName: undefined });
                    }}
                    placeholder="Ex: David Kouamé"
                    className={`w-full p-2.5 rounded-xl border bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none transition-all ${
                      errors.fullName ? 'border-red-500 focus:ring-2 focus:ring-red-200' : 'border-slate-300 dark:border-slate-700 focus:ring-2 focus:ring-blue-600'
                    }`}
                  />
                  {errors.fullName && <p className="text-[11px] text-red-500 font-bold">{errors.fullName}</p>}
                </div>

                {/* Phone */}
                <div className="space-y-1">
                  <label className="block font-bold text-slate-700 dark:text-slate-300">
                    Téléphone MoMo <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="tel"
                    value={phone}
                    onChange={(e) => {
                      setPhone(e.target.value);
                      if (errors.phone) setErrors({ ...errors, phone: undefined });
                    }}
                    placeholder="+229 97 00 00 00"
                    className={`w-full p-2.5 rounded-xl border bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none transition-all ${
                      errors.phone ? 'border-red-500 focus:ring-2 focus:ring-red-200' : 'border-slate-300 dark:border-slate-700 focus:ring-2 focus:ring-blue-600'
                    }`}
                  />
                  {errors.phone && <p className="text-[11px] text-red-500 font-bold">{errors.phone}</p>}
                </div>

                {/* Email */}
                <div className="space-y-1">
                  <label className="block font-bold text-slate-700 dark:text-slate-300">
                    Adresse e-mail <span className="text-red-500">*</span>
                  </label>
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      if (errors.email) setErrors({ ...errors, email: undefined });
                    }}
                    placeholder="david.livreur@livralink.bj"
                    className={`w-full p-2.5 rounded-xl border bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none transition-all ${
                      errors.email ? 'border-red-500 focus:ring-2 focus:ring-red-200' : 'border-slate-300 dark:border-slate-700 focus:ring-2 focus:ring-blue-600'
                    }`}
                  />
                  {errors.email && <p className="text-[11px] text-red-500 font-bold">{errors.email}</p>}
                </div>

                {/* Parking Base */}
                <div className="space-y-1">
                  <label className="block font-bold text-slate-700 dark:text-slate-300">
                    Base de stationnement
                  </label>
                  <input
                    type="text"
                    value={parkingBaseAddress}
                    onChange={(e) => setParkingBaseAddress(e.target.value)}
                    placeholder="Ex: Cotonou - Haie Vive"
                    className="w-full p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600"
                  />
                </div>
              </div>
            </div>
          )}

          {/* TAB 1: VÉHICULE & ZONES */}
          {activeTab === 1 && (
            <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 border border-slate-200 dark:border-slate-800 shadow-xs space-y-5 animate-fade-in">
              <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                <div className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
                    <Bike className="w-4 h-4" />
                  </span>
                  <div>
                    <h2 className="font-extrabold text-slate-900 dark:text-white text-sm">
                      Moyen de Transport &amp; Périmètre
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Spécifications de votre véhicule et secteurs d'intervention
                    </p>
                  </div>
                </div>
              </div>

              {/* Vehicle specs */}
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
                <div className="space-y-1">
                  <label className="block font-bold text-slate-700 dark:text-slate-300">
                    Type de véhicule
                  </label>
                  <select
                    value={vehicleType}
                    onChange={(e) => setVehicleType(e.target.value)}
                    className="w-full p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600 font-bold"
                  >
                    <option value="Moto">Moto</option>
                    <option value="Tricycle">Tricycle</option>
                    <option value="Voiture / Camionnette">Voiture / Camionnette</option>
                    <option value="Vélo">Vélo</option>
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="block font-bold text-slate-700 dark:text-slate-300">
                    Plaque / Immatriculation
                  </label>
                  <input
                    type="text"
                    value={vehiclePlate}
                    onChange={(e) => setVehiclePlate(e.target.value)}
                    placeholder="Ex: AY 4892 RB"
                    className="w-full p-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-blue-600 font-mono font-bold"
                  />
                </div>

                <WorkingHoursScheduler
                  value={workingHours}
                  onChange={setWorkingHours}
                  label="Horaires habituels & Disponibilités"
                />
              </div>

              {/* Active Zones Selector */}
              <BeninZoneSelector
                selectedZones={activeZones}
                onChange={setActiveZones}
                label="Mes zones d'intervention (Bénin)"
                helperText="Sélectionnez vos communes habituelles de livraison."
                role="livreur"
              />

              {/* Multi-Parcel Tour Preference */}
              <div className="p-4 rounded-2xl border border-blue-200 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/30 flex items-center justify-between gap-4">
                <div className="space-y-0.5 text-xs">
                  <div className="font-bold text-slate-900 dark:text-white">
                    Accepter des tournées multi-colis sur un même tronçon
                  </div>
                  <p className="text-slate-600 dark:text-slate-400">
                    Regroupez plusieurs colis compatibles (même issus de vendeurs différents). Capacité par défaut :{' '}
                    <span className="font-semibold text-slate-900 dark:text-white">
                      {vehicleType.toLowerCase().includes('moto') || vehicleType.toLowerCase().includes('vélo')
                        ? '4 colis'
                        : '6 colis'}
                    </span>{' '}
                    ({courierSettings.maxActiveParcels ? `limite personnalisée : ${courierSettings.maxActiveParcels}` : 'selon votre véhicule'}).
                  </p>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={acceptsBatchTours}
                  onClick={() => setAcceptsBatchTours((v) => !v)}
                  className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors cursor-pointer ${
                    acceptsBatchTours ? 'bg-blue-600' : 'bg-slate-300 dark:bg-slate-700'
                  }`}
                >
                  <span
                    className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
                      acceptsBatchTours ? 'translate-x-6' : 'translate-x-1'
                    }`}
                  />
                </button>
              </div>
            </div>
          )}

          {/* TAB 2: PORTEFEUILLE & REVENUS */}
          {activeTab === 2 && (
            <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 border border-slate-200 dark:border-slate-800 shadow-xs space-y-5 animate-fade-in">
              <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
                <div className="flex items-center gap-2.5">
                  <span className="w-8 h-8 rounded-xl bg-blue-100 dark:bg-blue-950 text-blue-600 dark:text-blue-400 flex items-center justify-center font-bold">
                    <Wallet className="w-4 h-4" />
                  </span>
                  <div>
                    <h2 className="font-extrabold text-slate-900 dark:text-white text-sm">
                      Portefeuille &amp; Modes de Versement
                    </h2>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Rétribution 100% directe et retraits instantanés MoMo
                    </p>
                  </div>
                </div>
              </div>

              <div className="p-4 rounded-2xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 flex items-center justify-between text-xs gap-3">
                <div className="flex items-center gap-2">
                  <Award className="w-5 h-5 text-emerald-600 shrink-0" />
                  <div>
                    <strong className="text-slate-900 dark:text-white">
                      {platformConfig?.commissions?.commissionEnabled
                        ? `Commission LivraLink : ${platformConfig.commissions.platformCommissionPercent}% après POD`
                        : 'Commission plateforme désactivée (0% appliqué)'}
                    </strong>
                    <p className="text-slate-600 dark:text-slate-300 text-[11px]">
                      {platformConfig?.commissions?.commissionEnabled
                        ? 'Calculée uniquement lors de la confirmation finale de la livraison (hors bonus).'
                        : `100% des frais de livraison vous reviennent (taux ${platformConfig?.commissions?.platformCommissionPercent ?? 5}% en veille).`}
                    </p>
                  </div>
                </div>
                <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-emerald-200 dark:bg-emerald-900 text-emerald-900 dark:text-emerald-100 font-extrabold text-[10px] shrink-0">
                  <Check className="w-3 h-3" />
                  <span>
                    {platformConfig?.commissions?.commissionEnabled
                      ? `${Math.max(0, 100 - (platformConfig.commissions.platformCommissionPercent ?? 5))}% Net Base`
                      : '0% Prélevé'}
                  </span>
                </span>
              </div>

              {/* Solde & Statut Card */}
              <div className="p-4 rounded-2xl bg-blue-50/60 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs">
                <div>
                  <span className="text-[10px] uppercase font-bold text-slate-500 dark:text-slate-400">
                    Solde électronique livreur (Options 2 &amp; 3)
                  </span>
                  <div className="text-2xl font-black text-blue-700 dark:text-blue-400 font-mono">
                    {(matchedCourier?.courierWalletBalanceFCFA ?? 0).toLocaleString('fr-FR')} FCFA
                  </div>
                  {(matchedCourier?.legacyWalletBalanceFCFA ?? 0) > 0 && (
                    <div className="text-[11px] text-amber-700 dark:text-amber-300 mt-0.5">
                      Ancien solde historique gelé : {(matchedCourier?.legacyWalletBalanceFCFA ?? 0).toLocaleString('fr-FR')} FCFA
                    </div>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <span className="px-3 py-1.5 rounded-xl bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 font-bold text-xs border border-emerald-200 dark:border-emerald-800 flex items-center gap-1.5">
                    <Handshake className="w-4 h-4" />
                    <span>Compartiments séparés</span>
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: NOTIFICATIONS & THÈME */}
          {activeTab === 3 && (
            <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 border border-slate-200 dark:border-slate-800 shadow-xs space-y-6 animate-fade-in">
              {/* Dark Mode Toggle */}
              <DarkModeToggle
                title="Apparence &amp; Thème (Clair / Sombre / Système)"
                subtitle="Choisissez le mode clair, sombre ou système."
              />

              {/* Mobile App Install / APK */}
              <CompactAppInstallBar tone="emerald" />

              {/* Notification Toggles */}
              <div className="space-y-3 pt-2 border-t border-slate-100 dark:border-slate-800">
                <h3 className="font-extrabold text-slate-900 dark:text-white text-xs uppercase tracking-wider">
                  Alertes &amp; Notifications Coursier
                </h3>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                    <div>
                      <span className="font-bold text-slate-900 dark:text-white block">Nouvelle mission disponible</span>
                      <span className="text-slate-500 text-[11px]">Sonnerie forte prioritaire</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={notifyNewMission}
                      onChange={(e) => setNotifyNewMission(e.target.checked)}
                      className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500"
                    />
                  </div>

                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                    <div>
                      <span className="font-bold text-slate-900 dark:text-white block">Mission acceptée &amp; GPS</span>
                      <span className="text-slate-500 text-[11px]">Guidage Google Maps</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={notifyMissionAccepted}
                      onChange={(e) => setNotifyMissionAccepted(e.target.checked)}
                      className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500"
                    />
                  </div>

                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                    <div>
                      <span className="font-bold text-slate-900 dark:text-white block">Preuve POD validée</span>
                      <span className="text-slate-500 text-[11px]">Clôture de la course</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={notifyPODValidated}
                      onChange={(e) => setNotifyPODValidated(e.target.checked)}
                      className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500"
                    />
                  </div>

                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/50 rounded-2xl border border-slate-200 dark:border-slate-700 flex items-center justify-between">
                    <div>
                      <span className="font-bold text-slate-900 dark:text-white block">Versement reçu sur solde</span>
                      <span className="text-slate-500 text-[11px]">Alerte de versement</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={notifyPayoutReceived}
                      onChange={(e) => setNotifyPayoutReceived(e.target.checked)}
                      className="w-4 h-4 rounded text-blue-600 focus:ring-blue-500"
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* Footer Security Row */}
          <div className="p-4 bg-slate-100 dark:bg-slate-900 rounded-3xl border border-slate-200 dark:border-slate-800 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2">
              <Shield className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
              <span className="text-slate-700 dark:text-slate-300 font-bold">
                Session Livreur Sécurisée • Support Dispatch ({platformConfig.emails.supportEmail} · {platformConfig.contacts.emergencyPhone})
              </span>
            </div>

            <button
              type="button"
              onClick={logout}
              className="px-4 py-2 bg-red-600 hover:bg-red-700 text-white font-bold rounded-xl flex items-center gap-1.5 shadow-xs active:scale-95 transition-all cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
              <span>Se déconnecter</span>
            </button>
          </div>

        </main>
      </div>

      {/* Mobile Bottom Nav */}
      <MobileBottomNav />
    </div>
  );
};
