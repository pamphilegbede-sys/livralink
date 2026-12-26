import React, { useState, useEffect, useRef } from 'react';
import { resendUserEmailVerification } from '../../firebase/authService';
import {
  AlertCircle,
  ArrowLeftRight,
  Camera,
  Car,
  Check,
  CheckCircle2,
  Clock,
  FileBadge,
  FileText,
  FolderCheck,
  IdCard,
  ImagePlus,
  MailWarning,
  RefreshCw,
  RotateCw,
  Send,
  Shield,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from 'lucide-react';
import { auth } from '../../firebase/config';
import { useApp } from '../../context/AppContext';
import {
  KYCUserRequest,
  KycDocumentSlotKey,
  KycStorageDocType,
} from '../../types';
import {
  UploadedKYCDocumentResult,
  cleanupOrphanKYCDocument,
  fetchAuthorizedKYCDocumentBlob,
  formatFileSizeFr,
  isAllowedKycMimeType,
  normalizeMimeType,
} from '../../firebase/storageService';
import {
  KYC_ACTIVE_DOCUMENT_SLOTS,
  KycFormSlotDescriptor,
  getKycDocumentSlotsForIdType,
  getMissingRequiredKycSlots,
  isSingleSidedIdType,
} from '../../utils/kycSlots';

const KYC_DOCUMENT_SLOTS: KycFormSlotDescriptor[] = KYC_ACTIVE_DOCUMENT_SLOTS;

const KYC_ID_TYPE_OPTIONS: Array<{ value: 'CIP' | 'CNI' | 'PASSPORT' | 'PERMIS'; label: string }> = [
  { value: 'CIP', label: "CIP (Certificat d'Identification Personnelle)" },
  { value: 'CNI', label: 'CNI Biométrique' },
  { value: 'PASSPORT', label: 'Passeport' },
  { value: 'PERMIS', label: 'Permis de conduire' },
];

interface KycSlotUiState {
  file: File | null;
  previewUrl: string | null;
  originalFileName: string;
  mimeType: string;
  size: number | null;
  uploadedAsset: UploadedKYCDocumentResult | null;
  isLoadingExisting: boolean;
  uploadStatus: 'idle' | 'ready' | 'uploading' | 'uploaded' | 'error';
  progress: number;
  error: string | null;
}

const createEmptySlotState = (): KycSlotUiState => ({
  file: null,
  previewUrl: null,
  originalFileName: '',
  mimeType: '',
  size: null,
  uploadedAsset: null,
  isLoadingExisting: false,
  uploadStatus: 'idle',
  progress: 0,
  error: null,
});

const createInitialSlotsState = (): Record<KycDocumentSlotKey, KycSlotUiState> => ({
  idFront: createEmptySlotState(),
  idBack: createEmptySlotState(),
  drivingLicenseFront: createEmptySlotState(),
  drivingLicenseBack: createEmptySlotState(),
});

const formatMimeBadge = (mime?: string, fileName?: string): string => {
  const norm = normalizeMimeType(mime, fileName);
  if (norm === 'application/pdf') return 'PDF';
  if (norm === 'image/png') return 'PNG';
  if (norm === 'image/webp') return 'WebP';
  if (norm === 'image/jpeg') return 'JPG';
  return norm ? norm.toUpperCase() : 'FICHIER';
};

const sanitizeUserFacingKycMessage = (message: unknown, fallback: string): string => {
  const raw = typeof message === 'string' ? message.trim() : '';
  const cleaned = raw.replace(/^\[KYC-STEP-[A-Z0-9]+\]\s*/i, '').trim();
  return cleaned || fallback;
};

interface KYCSubmissionModalProps {
  isOpen: boolean;
  onClose: () => void;
}

export const KYCSubmissionModal: React.FC<KYCSubmissionModalProps> = ({ isOpen, onClose }) => {
  const {
    userProfile,
    firebaseUser,
    selectedCourier,
    kycRequests,
    submitKYCRequest,
    showToast,
  } = useApp();

  const activeCourierId = userProfile?.uid || firebaseUser?.uid || '';

  // Strict UID matching only (never match by name or phone)
  const existingKyc = activeCourierId
    ? kycRequests.find((k) => k.courierId === activeCourierId || k.id === activeCourierId)
    : undefined;

  const isSelectedCourierSelf = Boolean(activeCourierId && selectedCourier?.id === activeCourierId);
  const currentStatus: 'non_soumis' | 'en_attente' | 'valide' | 'refuse' =
    existingKyc?.status ||
    userProfile?.kycStatus ||
    (isSelectedCourierSelf && selectedCourier?.isKycVerified ? 'valide' : 'non_soumis');

  const isSubmissionLocked = currentStatus === 'en_attente' || currentStatus === 'valide';

  const [emailVerified, setEmailVerified] = useState<boolean>(
    Boolean(auth.currentUser?.emailVerified ?? firebaseUser?.emailVerified)
  );
  const [isCheckingEmail, setIsCheckingEmail] = useState(false);
  const [isResendingEmail, setIsResendingEmail] = useState(false);

  const [lastName, setLastName] = useState(existingKyc?.lastName || '');
  const [firstName, setFirstName] = useState(existingKyc?.firstName || '');
  const [vehiclePlate, setVehiclePlate] = useState(existingKyc?.vehiclePlate || '');
  const [idType, setIdType] = useState<'CIP' | 'CNI' | 'PASSPORT' | 'PERMIS'>(
    existingKyc?.idType || 'CIP'
  );
  const [hasAgreedTerms, setHasAgreedTerms] = useState(true);

  const [slots, setSlots] = useState<Record<KycDocumentSlotKey, KycSlotUiState>>(createInitialSlotsState);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [uploadProgress, setUploadProgress] = useState<number | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const slotObjectUrlsRef = useRef<Partial<Record<KycDocumentSlotKey, string>>>({});
  const sessionUploadedPathsRef = useRef<Set<string>>(new Set());
  const replacedSavedPathsRef = useRef<Set<string>>(new Set());
  const uploadAbortRef = useRef<AbortController | null>(null);
  const isSubmittingRef = useRef<boolean>(false);

  const revokeSlotObjectUrl = (slotKey: KycDocumentSlotKey) => {
    const existingUrl = slotObjectUrlsRef.current[slotKey];
    if (existingUrl && existingUrl.startsWith('blob:')) {
      try {
        URL.revokeObjectURL(existingUrl);
      } catch {}
    }
    delete slotObjectUrlsRef.current[slotKey];
  };

  const revokeAllSlotObjectUrls = () => {
    (Object.keys(slotObjectUrlsRef.current) as KycDocumentSlotKey[]).forEach((key) => {
      revokeSlotObjectUrl(key);
    });
  };

  useEffect(() => {
    return () => {
      try {
        uploadAbortRef.current?.abort();
      } catch {}
      revokeAllSlotObjectUrls();
    };
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    const currentVerified = Boolean(auth.currentUser?.emailVerified ?? firebaseUser?.emailVerified);
    setEmailVerified(currentVerified);

    let cancelled = false;
    if (!currentVerified && auth.currentUser && typeof auth.currentUser.reload === 'function') {
      auth.currentUser
        .reload()
        .then(async () => {
          if (cancelled || !auth.currentUser) return;
          if (auth.currentUser.emailVerified) {
            await auth.currentUser.getIdToken(true).catch(() => {});
            if (!cancelled) {
              setEmailVerified(true);
            }
          }
        })
        .catch(() => {});
    }

    const fallbackParts = (existingKyc?.fullName || userProfile?.fullName || '').trim().split(/\s+/).filter(Boolean);
    setLastName(existingKyc?.lastName || fallbackParts[0] || '');
    setFirstName(existingKyc?.firstName || fallbackParts.slice(1).join(' ') || '');
    setVehiclePlate(existingKyc?.vehiclePlate || (isSelectedCourierSelf ? selectedCourier?.vehiclePlate : '') || '');
    setIdType(existingKyc?.idType || 'CIP');
    setSubmitError(null);
    setUploadProgress(null);

    revokeAllSlotObjectUrls();
    sessionUploadedPathsRef.current.clear();
    replacedSavedPathsRef.current.clear();

    const nextSlots = createInitialSlotsState();
    const docsToFetch: Array<{
      slotKey: KycDocumentSlotKey;
      docType: KycStorageDocType;
      storagePath?: string;
      legacyUrl?: string;
      fileName?: string;
      mimeType?: string;
      size?: number;
      uploadedAt?: string;
    }> = [];

    for (const def of KYC_DOCUMENT_SLOTS) {
      const existingSlotMeta = existingKyc?.documents?.[def.slotKey];
      if (existingSlotMeta && existingSlotMeta.uploaded !== false && existingSlotMeta.storagePath) {
        nextSlots[def.slotKey] = {
          file: null,
          previewUrl: null,
          originalFileName: existingSlotMeta.originalFileName || existingSlotMeta.fileName || '',
          mimeType: existingSlotMeta.mimeType || '',
          size: existingSlotMeta.size ?? null,
          uploadedAsset: {
            storagePath: existingSlotMeta.storagePath,
            docType: existingSlotMeta.docType || def.docType,
            contentType: existingSlotMeta.mimeType || 'image/jpeg',
            fileName: existingSlotMeta.fileName || existingSlotMeta.storagePath.split('/').pop() || `${def.docType}.jpg`,
            originalFileName: existingSlotMeta.originalFileName,
            size: existingSlotMeta.size || 0,
            uploadedAt: existingSlotMeta.uploadedAt || '',
          },
          isLoadingExisting: true,
          uploadStatus: 'uploaded',
          progress: 100,
          error: null,
        };
        docsToFetch.push({
          slotKey: def.slotKey,
          docType: def.docType,
          storagePath: existingSlotMeta.storagePath,
          fileName: existingSlotMeta.originalFileName || existingSlotMeta.fileName,
          mimeType: existingSlotMeta.mimeType,
          size: existingSlotMeta.size,
          uploadedAt: existingSlotMeta.uploadedAt,
        });
      } else if (
        def.slotKey === 'idFront' &&
        !existingKyc?.documents?.idFront &&
        (existingKyc?.documentStoragePath || existingKyc?.documentPhotoUrl)
      ) {
        nextSlots.idFront = {
          file: null,
          previewUrl: null,
          originalFileName: existingKyc.documentFileName || 'justificatif_existant',
          mimeType: existingKyc.documentMimeType || '',
          size: null,
          uploadedAsset: existingKyc.documentStoragePath
            ? {
                storagePath: existingKyc.documentStoragePath,
                docType: 'id_front',
                contentType: existingKyc.documentMimeType || 'image/jpeg',
                fileName: existingKyc.documentFileName || 'justificatif_existant',
                originalFileName: existingKyc.documentFileName,
                size: 0,
                uploadedAt: existingKyc.submittedAt || '',
              }
            : null,
          isLoadingExisting: true,
          uploadStatus: existingKyc.documentStoragePath ? 'uploaded' : 'idle',
          progress: existingKyc.documentStoragePath ? 100 : 0,
          error: null,
        };
        docsToFetch.push({
          slotKey: 'idFront',
          docType: 'id_front',
          storagePath: existingKyc.documentStoragePath,
          legacyUrl: existingKyc.documentPhotoUrl,
          fileName: existingKyc.documentFileName,
          mimeType: existingKyc.documentMimeType,
        });
      }
    }

    setSlots(nextSlots);

    docsToFetch.forEach((entry) => {
      fetchAuthorizedKYCDocumentBlob({
        storagePath: entry.storagePath,
        legacyUrl: entry.legacyUrl,
      })
        .then(({ blob, mimeType, fileName }) => {
          if (cancelled) return;
          revokeSlotObjectUrl(entry.slotKey);
          const objUrl = URL.createObjectURL(blob);
          slotObjectUrlsRef.current[entry.slotKey] = objUrl;
          setSlots((prev) => ({
            ...prev,
            [entry.slotKey]: {
              ...prev[entry.slotKey],
              previewUrl: objUrl,
              mimeType: mimeType || prev[entry.slotKey].mimeType,
              originalFileName: prev[entry.slotKey].originalFileName || fileName,
              size: prev[entry.slotKey].size || blob.size || null,
              isLoadingExisting: false,
            },
          }));
        })
        .catch(() => {
          if (cancelled) return;
          setSlots((prev) => ({
            ...prev,
            [entry.slotKey]: {
              ...prev[entry.slotKey],
              isLoadingExisting: false,
            },
          }));
        });
    });

    return () => {
      cancelled = true;
    };
  }, [
    isOpen,
    existingKyc?.id,
    existingKyc?.status,
    existingKyc?.documentStoragePath,
    existingKyc?.documentPhotoUrl,
    firebaseUser?.emailVerified,
  ]);

  if (!isOpen) return null;

  const handleCloseModal = () => {
    if (uploadAbortRef.current) {
      try {
        uploadAbortRef.current.abort();
      } catch {}
      uploadAbortRef.current = null;
    }
    for (const tempPath of sessionUploadedPathsRef.current) {
      void cleanupOrphanKYCDocument(tempPath);
    }
    sessionUploadedPathsRef.current.clear();
    replacedSavedPathsRef.current.clear();
    revokeAllSlotObjectUrls();
    setSubmitError(null);
    setUploadProgress(null);
    onClose();
  };

  const handleCancelOngoingUpload = () => {
    if (uploadAbortRef.current) {
      try {
        uploadAbortRef.current.abort();
      } catch {}
      uploadAbortRef.current = null;
    }
  };

  const handleResendVerificationEmail = async () => {
    if (!auth.currentUser) {
      showToast('Session requise pour renvoyer le lien de vérification.', 'error');
      return;
    }
    setIsResendingEmail(true);
    try {
      const result = await resendUserEmailVerification();
      if (result.ok) {
        showToast(result.message, 'success');
      } else {
        showToast(result.message, 'error');
      }
    } catch (err: any) {
      showToast(err?.message || "Impossible d'envoyer l'e-mail de vérification pour le moment.", 'error');
    } finally {
      setIsResendingEmail(false);
    }
  };

  const handleRefreshVerificationStatus = async () => {
    if (!auth.currentUser) {
      showToast('Session introuvable.', 'error');
      return;
    }
    setIsCheckingEmail(true);
    try {
      await auth.currentUser.reload();
      await auth.currentUser.getIdToken(true);
      const verified = Boolean(auth.currentUser.emailVerified);
      setEmailVerified(verified);
      if (verified) {
        setSubmitError(null);
        showToast('Adresse e-mail vérifiée. Vous pouvez maintenant soumettre votre dossier KYC.', 'success');
      } else {
        showToast('E-mail pas encore confirmé. Cliquez sur le lien reçu dans votre boîte mail.', 'info');
      }
    } catch (err: any) {
      showToast(err?.message || 'Erreur lors de la vérification du statut e-mail.', 'error');
    } finally {
      setIsCheckingEmail(false);
    }
  };

  const handleSlotFileChange = (slotDef: KycFormSlotDescriptor, e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const resolvedMime = normalizeMimeType(file.type, file.name);
    if (!isAllowedKycMimeType(resolvedMime)) {
      const msg = `${slotDef.shortTitle} : format non supporté. Formats acceptés : JPG, JPEG, PNG, WebP ou PDF.`;
      setSlots((prev) => ({
        ...prev,
        [slotDef.slotKey]: {
          ...prev[slotDef.slotKey],
          uploadStatus: 'error',
          error: msg,
        },
      }));
      setSubmitError(msg);
      showToast(msg, 'error');
      e.target.value = '';
      return;
    }

    const maxBytes = 10 * 1024 * 1024;
    if (file.size <= 0 || file.size >= maxBytes) {
      const msg =
        file.size <= 0
          ? `${slotDef.shortTitle} : le fichier sélectionné est vide.`
          : `${slotDef.shortTitle} : le fichier dépasse la taille maximale autorisée de 10 Mo.`;
      setSlots((prev) => ({
        ...prev,
        [slotDef.slotKey]: {
          ...prev[slotDef.slotKey],
          uploadStatus: 'error',
          error: msg,
        },
      }));
      setSubmitError(msg);
      showToast(msg, 'error');
      e.target.value = '';
      return;
    }

    const previousSlot = slots[slotDef.slotKey];
    if (previousSlot.uploadedAsset?.storagePath) {
      const prevPath = previousSlot.uploadedAsset.storagePath;
      if (sessionUploadedPathsRef.current.has(prevPath)) {
        sessionUploadedPathsRef.current.delete(prevPath);
        void cleanupOrphanKYCDocument(prevPath);
      } else {
        replacedSavedPathsRef.current.add(prevPath);
      }
    }

    revokeSlotObjectUrl(slotDef.slotKey);
    const localObjectUrl = URL.createObjectURL(file);
    slotObjectUrlsRef.current[slotDef.slotKey] = localObjectUrl;

    setSlots((prev) => ({
      ...prev,
      [slotDef.slotKey]: {
        file,
        previewUrl: localObjectUrl,
        originalFileName: file.name,
        mimeType: resolvedMime,
        size: file.size,
        uploadedAsset: null,
        isLoadingExisting: false,
        uploadStatus: 'ready',
        progress: 0,
        error: null,
      },
    }));
    setSubmitError(null);
    e.target.value = '';
  };

  const handleDeleteSlot = (slotDef: KycFormSlotDescriptor) => {
    const previousSlot = slots[slotDef.slotKey];
    if (previousSlot.uploadedAsset?.storagePath) {
      const prevPath = previousSlot.uploadedAsset.storagePath;
      if (sessionUploadedPathsRef.current.has(prevPath)) {
        sessionUploadedPathsRef.current.delete(prevPath);
        void cleanupOrphanKYCDocument(prevPath);
      } else {
        replacedSavedPathsRef.current.add(prevPath);
      }
    }
    revokeSlotObjectUrl(slotDef.slotKey);
    setSlots((prev) => ({
      ...prev,
      [slotDef.slotKey]: createEmptySlotState(),
    }));
    setSubmitError(null);
  };

  const isSingleFaceId = isSingleSidedIdType(idType);
  const activeDocumentSlots = getKycDocumentSlotsForIdType(idType);
  const requiredSlotsList = activeDocumentSlots.filter((def) => !def.optional);
  const optionalLicenseSlotsList = activeDocumentSlots.filter((def) => def.optional);

  const handleIdTypeChange = (nextType: 'CIP' | 'CNI' | 'PASSPORT' | 'PERMIS') => {
    setIdType(nextType);
    setSubmitError(null);
    if (isSingleSidedIdType(nextType)) {
      const prevBack = slots.idBack;
      if (prevBack.uploadedAsset?.storagePath) {
        const prevPath = prevBack.uploadedAsset.storagePath;
        if (sessionUploadedPathsRef.current.has(prevPath)) {
          sessionUploadedPathsRef.current.delete(prevPath);
          void cleanupOrphanKYCDocument(prevPath);
        } else {
          replacedSavedPathsRef.current.add(prevPath);
        }
      }
      revokeSlotObjectUrl('idBack');
      setSlots((prev) => ({
        ...prev,
        idBack: createEmptySlotState(),
      }));
    }
  };

  const countCompletedRequiredSlots = (): number => {
    return requiredSlotsList.filter((def) => {
      const s = slots[def.slotKey];
      return Boolean(s.file || s.uploadedAsset?.storagePath);
    }).length;
  };

  const countCompletedOptionalLicenseSlots = (): number => {
    return optionalLicenseSlotsList.filter((def) => {
      const s = slots[def.slotKey];
      return Boolean(s.file || s.uploadedAsset?.storagePath);
    }).length;
  };

  const performSubmit = async () => {
    if (isSubmittingRef.current) {
      return;
    }
    setSubmitError(null);

    if (!activeCourierId || !auth.currentUser) {
      const msg = 'Authentification requise pour soumettre votre dossier KYC.';
      setSubmitError(msg);
      showToast(msg, 'error');
      return;
    }

    if (!emailVerified) {
      const msg = 'Veuillez vérifier votre adresse e-mail avant de soumettre votre dossier KYC.';
      setSubmitError(msg);
      showToast(msg, 'error');
      return;
    }

    if (currentStatus === 'en_attente') {
      const msg = "Votre dossier est déjà en cours d'examen par l'administrateur.";
      setSubmitError(msg);
      showToast(msg, 'info');
      return;
    }

    if (currentStatus === 'valide') {
      const msg = 'Votre dossier KYC est déjà validé.';
      setSubmitError(msg);
      showToast(msg, 'info');
      return;
    }

    if (!lastName.trim() || !firstName.trim()) {
      const msg = 'Veuillez renseigner votre Nom et votre Prénom.';
      setSubmitError(msg);
      showToast(msg, 'error');
      return;
    }

    if (!vehiclePlate.trim()) {
      const msg = "Veuillez renseigner votre numéro d'immatriculation.";
      setSubmitError(msg);
      showToast(msg, 'error');
      return;
    }

    if (!idType) {
      const msg = 'Veuillez sélectionner le type de pièce justificative.';
      setSubmitError(msg);
      showToast(msg, 'error');
      return;
    }

    const missingSlots = getMissingRequiredKycSlots(
      {
        idFront: { hasFile: Boolean(slots.idFront.file), storagePath: slots.idFront.uploadedAsset?.storagePath },
        idBack: { hasFile: Boolean(slots.idBack.file), storagePath: slots.idBack.uploadedAsset?.storagePath },
        drivingLicenseFront: {
          hasFile: Boolean(slots.drivingLicenseFront.file),
          storagePath: slots.drivingLicenseFront.uploadedAsset?.storagePath,
        },
        drivingLicenseBack: {
          hasFile: Boolean(slots.drivingLicenseBack.file),
          storagePath: slots.drivingLicenseBack.uploadedAsset?.storagePath,
        },
      },
      idType
    );

    if (missingSlots.length > 0) {
      const missingNames = missingSlots.map((m) => m.shortTitle).join(', ');
      const msg = `Tous les justificatifs obligatoires doivent être fournis avant la soumission. Manquant(s) : ${missingNames}.`;
      setSlots((prev) => {
        const updated = { ...prev };
        missingSlots.forEach((m) => {
          updated[m.slotKey] = {
            ...updated[m.slotKey],
            uploadStatus: 'error',
            error: 'Document obligatoire requis.',
          };
        });
        return updated;
      });
      setSubmitError(msg);
      showToast(msg, 'error');
      return;
    }

    if (!hasAgreedTerms) {
      const msg = 'Veuillez accepter les conditions de vérification KYC.';
      setSubmitError(msg);
      showToast(msg, 'error');
      return;
    }

    const pendingFiles: Partial<Record<KycDocumentSlotKey, File>> = {};
    const reuseUploadedAssetsBySlot: Partial<Record<KycDocumentSlotKey, UploadedKYCDocumentResult>> = {};
    let hasPendingUpload = false;

    for (const def of activeDocumentSlots) {
      const slot = slots[def.slotKey];
      if (slot.file) {
        pendingFiles[def.slotKey] = slot.file;
        hasPendingUpload = true;
      } else if (slot.uploadedAsset) {
        reuseUploadedAssetsBySlot[def.slotKey] = slot.uploadedAsset;
      }
    }

    isSubmittingRef.current = true;
    setIsSubmitting(true);
    setUploadProgress(hasPendingUpload ? 5 : null);

    setSlots((prev) => {
      const updated = { ...prev };
      activeDocumentSlots.forEach((def) => {
        const current = updated[def.slotKey];
        if (current.file) {
          updated[def.slotKey] = {
            ...current,
            uploadStatus: 'uploading',
            progress: 5,
            error: null,
          };
        }
      });
      return updated;
    });

    const fullFormattedName = `${lastName.trim()} ${firstName.trim()}`.trim();
    const resolvedPhone = (
      existingKyc?.phone ||
      userProfile?.phone ||
      (isSelectedCourierSelf ? selectedCourier?.phone : '') ||
      ''
    )
      .trim()
      .slice(0, 32);
    const resolvedVehicleType = (
      existingKyc?.vehicleType ||
      (isSelectedCourierSelf ? selectedCourier?.vehicle : '') ||
      userProfile?.vehicleType ||
      'Moto'
    ).trim();
    const resolvedOperatingZone = (
      existingKyc?.operatingZone ||
      userProfile?.locationCommune ||
      'Cotonou'
    ).trim();

    const retainedDocuments: KYCUserRequest['documents'] = {};
    for (const def of activeDocumentSlots) {
      const slot = slots[def.slotKey];
      if (!slot.file && slot.uploadedAsset?.storagePath && existingKyc?.documents?.[def.slotKey]) {
        retainedDocuments[def.slotKey] = existingKyc.documents[def.slotKey];
      }
    }

    const newKycData: Partial<KYCUserRequest> = {
      courierId: activeCourierId,
      lastName: lastName.trim(),
      firstName: firstName.trim(),
      fullName: fullFormattedName,
      phone: resolvedPhone,
      role: 'coursier',
      vehicleType: resolvedVehicleType,
      vehiclePlate: vehiclePlate.trim().toUpperCase(),
      idType,
      idNumber: existingKyc?.idNumber || '',
      operatingZone: resolvedOperatingZone,
      pendingFiles,
      documents: retainedDocuments,
      status: 'en_attente',
    };

    const abortController = new AbortController();
    uploadAbortRef.current = abortController;

    try {
      await submitKYCRequest(newKycData, {
        onProgress: (pct) => setUploadProgress(pct),
        onSlotProgress: (slotKey, pct) => {
          setSlots((prev) => ({
            ...prev,
            [slotKey]: {
              ...prev[slotKey],
              uploadStatus: pct >= 100 ? 'uploaded' : 'uploading',
              progress: pct,
              error: null,
            },
          }));
        },
        onSlotUploaded: (slotKey, asset) => {
          sessionUploadedPathsRef.current.add(asset.storagePath);
          setSlots((prev) => ({
            ...prev,
            [slotKey]: {
              ...prev[slotKey],
              file: null,
              uploadedAsset: asset,
              uploadStatus: 'uploaded',
              progress: 100,
              error: null,
            },
          }));
        },
        reuseUploadedAssetsBySlot,
        replacedStoragePaths: Array.from(replacedSavedPathsRef.current),
        signal: abortController.signal,
      });

      sessionUploadedPathsRef.current.clear();
      replacedSavedPathsRef.current.clear();
      setSubmitError(null);
      onClose();
    } catch (err: any) {
      const uploadedBySlot = err?.uploadedAssetsBySlot as
        | Partial<Record<KycDocumentSlotKey, UploadedKYCDocumentResult>>
        | undefined;
      if (uploadedBySlot) {
        setSlots((prev) => {
          const updated = { ...prev };
          (Object.keys(uploadedBySlot) as KycDocumentSlotKey[]).forEach((k) => {
            const asset = uploadedBySlot[k];
            if (asset) {
              sessionUploadedPathsRef.current.add(asset.storagePath);
              updated[k] = {
                ...updated[k],
                file: null,
                uploadedAsset: asset,
                uploadStatus: 'uploaded',
                progress: 100,
                error: null,
              };
            }
          });
          return updated;
        });
      }
      const errMsg = sanitizeUserFacingKycMessage(
        err?.message,
        'Erreur lors de la soumission du dossier KYC. Veuillez réessayer.'
      );
      setSubmitError(errMsg);
      showToast(errMsg, 'error');
    } finally {
      uploadAbortRef.current = null;
      isSubmittingRef.current = false;
      setIsSubmitting(false);
      setUploadProgress(null);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await performSubmit();
  };

  const completedRequiredCount = countCompletedRequiredSlots();
  const completedOptionalLicenseCount = countCompletedOptionalLicenseSlots();

  const renderSlotIcon = (slotKey: KycDocumentSlotKey) => {
    if (slotKey === 'drivingLicenseFront' || slotKey === 'drivingLicenseBack') {
      return <Car className="w-4 h-4 text-blue-600 shrink-0" />;
    }
    if (slotKey === 'idBack') {
      return <IdCard className="w-4 h-4 text-blue-600 shrink-0" />;
    }
    return <FileBadge className="w-4 h-4 text-blue-600 shrink-0" />;
  };

  const renderSlotCard = (slotDef: KycFormSlotDescriptor) => {
    const slot = slots[slotDef.slotKey];
    const hasDoc = Boolean(slot.file || slot.uploadedAsset?.storagePath);
    const isPdf = normalizeMimeType(slot.mimeType, slot.originalFileName) === 'application/pdf';
    const formatBadge = hasDoc ? formatMimeBadge(slot.mimeType, slot.originalFileName) : null;

    return (
      <div
        key={slotDef.slotKey}
        data-testid={`kyc-slot-${slotDef.slotKey}`}
        className={`p-3.5 rounded-2xl border transition-all flex flex-col justify-between gap-2.5 ${
          slot.uploadStatus === 'error'
            ? 'bg-red-50/50 dark:bg-red-950/20 border-red-300 dark:border-red-800'
            : slot.uploadStatus === 'uploaded'
            ? 'bg-emerald-50/40 dark:bg-emerald-950/20 border-emerald-300 dark:border-emerald-800'
            : hasDoc
            ? 'bg-blue-50/40 dark:bg-blue-950/20 border-blue-200 dark:border-blue-800'
            : 'bg-slate-50 dark:bg-slate-800/70 border-slate-200 dark:border-slate-700'
        }`}
      >
        <div className="space-y-1">
          <div className="flex items-start justify-between gap-2">
            <span className="font-bold text-slate-900 dark:text-white flex items-center gap-1.5 text-xs">
              {renderSlotIcon(slotDef.slotKey)}
              <span>{slotDef.title}</span>
            </span>

            {slot.uploadStatus === 'uploading' ? (
              <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-bold shrink-0">
                {slot.progress}%
              </span>
            ) : slot.uploadStatus === 'uploaded' ? (
              <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-bold shrink-0 inline-flex items-center gap-1">
                <Check className="w-3 h-3" />
                <span>Téléversé</span>
              </span>
            ) : slot.file ? (
              <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-bold shrink-0">
                Prêt
              </span>
            ) : slotDef.optional ? (
              <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300 text-[10px] font-bold shrink-0">
                Facultatif
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 dark:bg-slate-700 dark:text-slate-300 text-[10px] font-bold shrink-0">
                Requis
              </span>
            )}
          </div>
          <p className="text-[11px] text-slate-500 dark:text-slate-400 leading-snug">
            {slotDef.description}
          </p>
        </div>

        {/* Preview Area */}
        {slot.isLoadingExisting ? (
          <div className="h-28 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 flex flex-col items-center justify-center text-slate-400 bg-white/60 dark:bg-slate-900/40">
            <RefreshCw className="w-5 h-5 animate-spin" />
            <span className="text-[10px] mt-1">Chargement sécurisé...</span>
          </div>
        ) : hasDoc ? (
          <div className="space-y-2 p-2 rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700">
            {isPdf ? (
              <div className="h-24 rounded-lg bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 flex flex-col items-center justify-center text-red-700 dark:text-red-300 gap-1">
                <FileText className="w-7 h-7" />
                {slot.previewUrl && (
                  <a
                    href={slot.previewUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-[10px] font-bold underline"
                  >
                    Ouvrir le PDF
                  </a>
                )}
              </div>
            ) : slot.previewUrl ? (
              <div className="w-full h-32 rounded-lg overflow-hidden border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-950 flex items-center justify-center">
                <img
                  src={slot.previewUrl}
                  alt={slotDef.shortTitle}
                  loading="lazy"
                  decoding="async"
                  className="w-full h-full object-contain"
                />
              </div>
            ) : (
              <div className="h-24 rounded-lg bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-500">
                <FileText className="w-7 h-7" />
              </div>
            )}

            <div className="min-w-0 space-y-1 px-0.5">
              <p className="font-bold text-slate-800 dark:text-slate-100 text-[11px] truncate" title={slot.originalFileName}>
                {slot.originalFileName || 'Document enregistré'}
              </p>
              <div className="flex items-center gap-1.5 flex-wrap text-[10px] text-slate-500 dark:text-slate-400">
                {formatBadge && (
                  <span className="px-1.5 py-0.2 rounded bg-slate-100 dark:bg-slate-800 font-mono font-bold text-slate-700 dark:text-slate-300">
                    {formatBadge}
                  </span>
                )}
                {slot.size ? <span>{formatFileSizeFr(slot.size)}</span> : null}
              </div>
              {slot.uploadStatus === 'uploading' && (
                <div className="w-full h-1.5 rounded-full bg-slate-200 dark:bg-slate-700 overflow-hidden">
                  <div
                    className="h-full bg-blue-600 transition-all duration-200"
                    style={{ width: `${Math.max(10, slot.progress)}%` }}
                  />
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="h-24 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 flex flex-col items-center justify-center text-slate-400 bg-white/50 dark:bg-slate-900/30">
            <ImagePlus className="w-5 h-5" />
            <span className="text-[10px] mt-1">
              {slotDef.optional ? 'Optionnel • Photo ou fichier (< 10 Mo)' : 'JPG, PNG, WebP ou PDF (< 10 Mo)'}
            </span>
          </div>
        )}

        {slot.error && (
          <p className="text-[10px] font-bold text-red-700 dark:text-red-300 leading-tight">
            {sanitizeUserFacingKycMessage(slot.error, 'Document invalide.')}
          </p>
        )}

        {/* Action Buttons */}
        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
          <label
            className={`flex-1 min-w-[110px] justify-center px-2.5 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-xl text-slate-800 dark:text-slate-200 font-bold text-[11px] shadow-2xs transition-colors inline-flex items-center gap-1.5 ${
              isSubmissionLocked || isSubmitting
                ? 'opacity-50 pointer-events-none'
                : 'cursor-pointer'
            }`}
          >
            <Camera className="w-3.5 h-3.5" />
            <span>{hasDoc ? 'Reprendre' : 'Prendre une photo'}</span>
            <input
              type="file"
              accept="image/*"
              capture="environment"
              disabled={isSubmissionLocked || isSubmitting}
              onChange={(e) => handleSlotFileChange(slotDef, e)}
              className="hidden"
            />
          </label>

          <label
            className={`flex-1 min-w-[110px] justify-center px-2.5 py-1.5 bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-600 hover:bg-slate-100 dark:hover:bg-slate-700 rounded-xl text-slate-800 dark:text-slate-200 font-bold text-[11px] shadow-2xs transition-colors inline-flex items-center gap-1.5 ${
              isSubmissionLocked || isSubmitting
                ? 'opacity-50 pointer-events-none'
                : 'cursor-pointer'
            }`}
          >
            {hasDoc ? <ArrowLeftRight className="w-3.5 h-3.5" /> : <ImagePlus className="w-3.5 h-3.5" />}
            <span>{hasDoc ? 'Remplacer' : 'Galerie / Fichier'}</span>
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp,application/pdf,.jpg,.jpeg,.png,.webp,.pdf"
              disabled={isSubmissionLocked || isSubmitting}
              onChange={(e) => handleSlotFileChange(slotDef, e)}
              className="hidden"
            />
          </label>

          {hasDoc && !isSubmissionLocked && (
            <button
              type="button"
              disabled={isSubmitting}
              onClick={() => handleDeleteSlot(slotDef)}
              aria-label={`Supprimer ${slotDef.shortTitle}`}
              className="px-2.5 py-1.5 bg-red-50 hover:bg-red-100 dark:bg-red-950/40 dark:hover:bg-red-900/50 border border-red-200 dark:border-red-800 text-red-700 dark:text-red-300 rounded-xl font-bold text-[11px] inline-flex items-center justify-center gap-1 transition-colors cursor-pointer disabled:opacity-50"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>Supprimer</span>
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-4 overflow-y-auto"
      onClick={handleCloseModal}
    >
      <div
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-3xl w-full max-w-3xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden animate-in fade-in zoom-in-95 duration-200 my-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="p-4 sm:p-6 border-b border-slate-100 dark:border-slate-800 flex items-center justify-between gap-4 bg-gradient-to-r from-blue-500/10 via-slate-500/5 to-transparent shrink-0">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-2xl bg-blue-600 text-white flex items-center justify-center shadow-md shadow-blue-600/20 shrink-0">
              <ShieldCheck className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                  Vérification KYC Livreur
                </h2>
                {currentStatus === 'valide' && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 inline-flex items-center gap-1">
                    <CheckCircle2 className="w-3 h-3" />
                    <span>Validé</span>
                  </span>
                )}
                {currentStatus === 'en_attente' && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 inline-flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    <span>En attente</span>
                  </span>
                )}
                {currentStatus === 'refuse' && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-extrabold bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300 inline-flex items-center gap-1">
                    <XCircle className="w-3 h-3" />
                    <span>Refusé</span>
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                Renseignez vos 4 informations essentielles et téléversez votre pièce d&apos;identité.
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCloseModal}
            className="w-9 h-9 rounded-full bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 hover:bg-slate-200 dark:hover:bg-slate-700 flex items-center justify-center transition-colors shrink-0 cursor-pointer"
            title="Fermer"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Status Callout Banner */}
        <div className="p-4 sm:p-5 bg-slate-50 dark:bg-slate-800/50 border-b border-slate-100 dark:border-slate-800 shrink-0 space-y-3">
          {!emailVerified && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3 rounded-2xl bg-amber-50 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-200 text-xs">
              <div className="flex items-start gap-2.5">
                <MailWarning className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold">Vérification d&apos;adresse e-mail requise</p>
                  <p className="text-[11px] text-amber-900 dark:text-amber-300 mt-0.5">
                    Confirmez votre adresse e-mail avant d&apos;envoyer vos pièces justificatives.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={handleResendVerificationEmail}
                  disabled={isResendingEmail}
                  className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-bold text-[11px] disabled:opacity-50 cursor-pointer"
                >
                  {isResendingEmail ? 'Envoi...' : 'Renvoyer le lien'}
                </button>
                <button
                  type="button"
                  onClick={handleRefreshVerificationStatus}
                  disabled={isCheckingEmail}
                  className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-amber-300 text-amber-900 dark:text-amber-200 font-bold text-[11px] disabled:opacity-50 cursor-pointer"
                >
                  {isCheckingEmail ? 'Vérification...' : "J'ai vérifié"}
                </button>
              </div>
            </div>
          )}

          {currentStatus === 'valide' ? (
            <div className="flex items-center gap-3 p-3 rounded-2xl bg-emerald-100/80 dark:bg-emerald-950/60 border border-emerald-300 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200 text-xs">
              <CheckCircle2 className="w-6 h-6 text-emerald-600 shrink-0" />
              <div>
                <p className="font-bold">Votre dossier KYC est validé et approuvé</p>
                <p className="text-[11px] text-emerald-800 dark:text-emerald-300 mt-0.5">
                  Vous êtes autorisé à passer en ligne et effectuer vos livraisons.
                </p>
              </div>
            </div>
          ) : currentStatus === 'en_attente' ? (
            <div className="flex items-center gap-3 p-3 rounded-2xl bg-amber-100/80 dark:bg-amber-950/60 border border-amber-300 dark:border-amber-800 text-amber-950 dark:text-amber-200 text-xs">
              <RotateCw className="w-6 h-6 text-amber-600 shrink-0 animate-spin" />
              <div className="flex-1">
                <p className="font-bold">Dossier en cours de vérification</p>
                <p className="text-[11px] text-amber-900 dark:text-amber-300 mt-0.5">
                  Votre dossier est verrouillé pendant l&apos;examen par l&apos;administration.
                </p>
              </div>
            </div>
          ) : currentStatus === 'refuse' ? (
            <div className="flex items-center gap-3 p-3 rounded-2xl bg-red-100/80 dark:bg-red-950/60 border border-red-300 dark:border-red-800 text-red-950 dark:text-red-200 text-xs">
              <AlertCircle className="w-6 h-6 text-red-600 shrink-0" />
              <div>
                <p className="font-bold">Votre dossier KYC a été refusé</p>
                <p className="text-[11px] text-red-900 dark:text-red-300 mt-0.5">
                  Motif : {existingKyc?.rejectionReason || 'Documents illisibles ou informations non conformes. Veuillez corriger puis soumettre à nouveau.'}
                </p>
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-3 p-3 rounded-2xl bg-blue-100/70 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 text-blue-900 dark:text-blue-200 text-xs">
              <Shield className="w-6 h-6 text-blue-600 shrink-0" />
              <div>
                <p className="font-bold">
                  Pièce d&apos;identité obligatoire ({completedRequiredCount}/{requiredSlotsList.length}{' '}
                  {requiredSlotsList.length === 1 ? 'pièce prête' : 'pièces prêtes'}
                  {completedOptionalLicenseCount > 0 ? ` • permis ${completedOptionalLicenseCount}/2` : ''})
                </p>
                <p className="text-[11px] text-blue-800 dark:text-blue-300 mt-0.5">
                  {isSingleFaceId
                    ? 'Le CIP du Bénin comporte 1 seule face : téléversez uniquement la face unique de votre CIP (JPG, PNG, WebP ou PDF, < 10 Mo). Le permis est facultatif.'
                    : 'Téléversez le recto et le verso de votre pièce (JPG, PNG, WebP ou PDF, < 10 Mo). Le permis est facultatif.'}
                </p>
              </div>
            </div>
          )}
        </div>

        {/* Simplified KYC Form Content: strictly 4 fields + documents */}
        <form onSubmit={handleSubmit} className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-5 custom-scrollbar text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-bold mb-1">
                Nom *
              </label>
              <input
                type="text"
                required
                disabled={isSubmissionLocked || isSubmitting}
                value={lastName}
                onChange={(e) => setLastName(e.target.value)}
                placeholder="ex: GBÉDÉ"
                className="w-full p-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white font-semibold outline-none focus:ring-2 focus:ring-blue-500 uppercase disabled:opacity-60"
              />
            </div>

            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-bold mb-1">
                Prénom *
              </label>
              <input
                type="text"
                required
                disabled={isSubmissionLocked || isSubmitting}
                value={firstName}
                onChange={(e) => setFirstName(e.target.value)}
                placeholder="ex: Pamphile"
                className="w-full p-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white font-semibold outline-none focus:ring-2 focus:ring-blue-500 capitalize disabled:opacity-60"
              />
            </div>

            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-bold mb-1">
                Numéro d&apos;immatriculation *
              </label>
              <input
                type="text"
                required
                disabled={isSubmissionLocked || isSubmitting}
                value={vehiclePlate}
                onChange={(e) => setVehiclePlate(e.target.value)}
                placeholder="ex: BJ-8492-RB"
                className="w-full p-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white font-mono outline-none focus:ring-2 focus:ring-blue-500 uppercase disabled:opacity-60"
              />
            </div>

            <div>
              <label className="block text-slate-700 dark:text-slate-300 font-bold mb-1">
                Type de pièce justificative *
              </label>
              <select
                required
                disabled={isSubmissionLocked || isSubmitting}
                value={idType}
                onChange={(e) => handleIdTypeChange(e.target.value as 'CIP' | 'CNI' | 'PASSPORT' | 'PERMIS')}
                className="w-full p-2.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white font-medium outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60"
              >
                {KYC_ID_TYPE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* 1. REQUIRED IDENTITY DOCUMENTS (CIP 1 FACE OR RECTO / VERSO) */}
          <div className="space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2">
                <FolderCheck className="w-4 h-4 text-blue-600" />
                <span className="font-extrabold text-slate-900 dark:text-white text-xs sm:text-sm">
                  {isSingleFaceId
                    ? 'Pièce justificative obligatoire (CIP — 1 seule face)'
                    : 'Pièce justificative obligatoire (Recto & Verso)'}
                </span>
              </div>
              <span
                className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold ${
                  completedRequiredCount === requiredSlotsList.length
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                    : 'bg-blue-50 text-blue-700 dark:bg-blue-950 dark:text-blue-300'
                }`}
              >
                {completedRequiredCount}/{requiredSlotsList.length}{' '}
                {requiredSlotsList.length === 1 ? 'obligatoire' : 'obligatoires'}
              </span>
            </div>

            <div className={requiredSlotsList.length === 1 ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 sm:grid-cols-2 gap-3'}>
              {requiredSlotsList.map((slotDef) => renderSlotCard(slotDef))}
            </div>
          </div>

          {/* 2. OPTIONAL DRIVING LICENSE SECTION (RECTO / VERSO) */}
          <div className="space-y-3 pt-1">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <div className="flex items-center gap-2">
                <Car className="w-4 h-4 text-blue-600" />
                <span className="font-extrabold text-slate-900 dark:text-white text-xs sm:text-sm">
                  Permis de conduire (facultatif)
                </span>
              </div>
              <span className="px-2.5 py-0.5 rounded-full text-[10px] font-extrabold bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300">
                Facultatif • {completedOptionalLicenseCount}/2 photo{completedOptionalLicenseCount > 1 ? 's' : ''}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {optionalLicenseSlotsList.map((slotDef) => renderSlotCard(slotDef))}
            </div>
          </div>

          {/* Certification */}
          <div className="space-y-2 pt-1">
            <label className="flex items-start gap-2.5 cursor-pointer">
              <input
                type="checkbox"
                checked={hasAgreedTerms}
                disabled={isSubmissionLocked || isSubmitting}
                onChange={(e) => setHasAgreedTerms(e.target.checked)}
                className="mt-0.5 rounded text-blue-600 focus:ring-blue-500"
              />
              <span className="text-slate-600 dark:text-slate-400 text-[11px]">
                Je certifie l&apos;exactitude des informations et des pièces justificatives fournies pour la vérification de mon compte LivraLink.
              </span>
            </label>
          </div>

          {/* Inline Global Upload Progress & Error Alert */}
          {isSubmitting && (
            <div className="p-3 rounded-2xl bg-blue-50 dark:bg-blue-950/50 border border-blue-200 dark:border-blue-800 space-y-2">
              <div className="flex items-center justify-between gap-2 text-[11px] font-bold text-blue-900 dark:text-blue-200">
                <span className="flex items-center gap-1.5">
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>
                    {uploadProgress !== null && uploadProgress < 100
                      ? `Téléversement sécurisé des justificatifs (${uploadProgress}%)...`
                      : 'Enregistrement du dossier KYC...'}
                  </span>
                </span>
                <div className="flex items-center gap-2">
                  {uploadProgress !== null && <span className="font-mono">{uploadProgress}%</span>}
                  <button
                    type="button"
                    onClick={handleCancelOngoingUpload}
                    className="px-2 py-0.5 rounded-lg bg-blue-100 hover:bg-red-100 text-blue-900 hover:text-red-700 text-[10px] font-bold cursor-pointer transition-colors"
                  >
                    Annuler
                  </button>
                </div>
              </div>
              <div className="w-full h-2 rounded-full bg-blue-200/70 dark:bg-blue-900 overflow-hidden">
                <div
                  className="h-full bg-blue-600 transition-all duration-200"
                  style={{ width: `${uploadProgress !== null ? Math.max(8, uploadProgress) : 100}%` }}
                />
              </div>
            </div>
          )}

          {submitError && (
            <div
              role="alert"
              className="p-3.5 rounded-2xl bg-red-50 dark:bg-red-950/60 border border-red-300 dark:border-red-800 text-red-950 dark:text-red-200 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold text-xs">Impossible de soumettre le dossier</p>
                  <p className="text-[11px] mt-0.5 leading-relaxed">{submitError}</p>
                </div>
              </div>
              {!isSubmissionLocked && (
                <button
                  type="button"
                  onClick={() => void performSubmit()}
                  disabled={isSubmitting}
                  className="px-3.5 py-2 bg-red-600 hover:bg-red-700 text-white rounded-xl text-[11px] font-bold shrink-0 cursor-pointer disabled:opacity-50"
                >
                  Réessayer
                </button>
              )}
            </div>
          )}

          {/* Modal Actions */}
          <div className="pt-3 border-t border-slate-100 dark:border-slate-800 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={handleCloseModal}
              className="px-4 py-2 bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-xl font-bold transition-all cursor-pointer"
            >
              {isSubmissionLocked ? 'Fermer' : 'Annuler'}
            </button>
            {!isSubmissionLocked && (
              <button
                type="submit"
                disabled={isSubmitting || !emailVerified}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed text-white rounded-xl font-bold shadow-md shadow-blue-600/20 transition-all active:scale-95 flex items-center gap-1.5 cursor-pointer"
              >
                {isSubmitting ? <RefreshCw className="w-4 h-4 animate-spin" /> : <Send className="w-4 h-4" />}
                <span>
                  {isSubmitting
                    ? uploadProgress !== null && uploadProgress < 100
                      ? `Téléversement (${uploadProgress}%)...`
                      : 'Enregistrement...'
                    : submitError
                    ? 'Réessayer'
                    : currentStatus === 'refuse'
                    ? 'Soumettre à nouveau'
                    : 'Soumettre mon dossier'}
                </span>
              </button>
            )}
          </div>
        </form>
      </div>
    </div>
  );
};
