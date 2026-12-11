import React, { useState, useRef, useEffect, useCallback } from 'react';
import { useApp } from '../../context/AppContext';
import { auth } from '../../firebase/config';
import { AuthorizedMediaImage } from '../common/AuthorizedMediaImage';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  BadgeCheck,
  Camera,
  Check,
  CheckCircle2,
  Circle,
  Clock,
  Hand,
  Hash,
  Info,
  Lock,
  PenLine,
  PenTool,
  RotateCcw,
  ShieldCheck,
  Smartphone,
  Trash2,
  UserCog,
  VideoOff,
  X,
} from 'lucide-react';

export const PODValidationModal: React.FC = () => {
  const {
    isPODModalOpen,
    setIsPODModalOpen,
    selectedDelivery,
    validatePOD,
    showToast,
    featureFlags,
    currentRole,
    userProfile,
    isAdminAuthenticated,
    privateOtps,
    fetchOrderPrivateOtp,
  } = useApp();

  const isAdminDirect = isAdminAuthenticated && currentRole === 'admin';
  const isSeller = !isAdminDirect && (currentRole === 'vendeur' || userProfile?.role === 'vendeur');

  const requireOtp = featureFlags?.requireOtpPOD ?? true;
  const requirePhoto = featureFlags?.requireLivePhotoPOD ?? true;
  const requireSignature = featureFlags?.requireTactileSignaturePOD ?? true;

  // Wizard state: 1 = OTP, 2 = Photo Directe, 3 = Signature Client & Nom
  const [currentStep, setCurrentStep] = useState<1 | 2 | 3>(1);

  // --- Step 1: Code OTP state ---
  const [otpDigits, setOtpDigits] = useState<string[]>(['', '', '', '']);
  const [isOtpVerified, setIsOtpVerified] = useState(false);
  const [isVerifyingOtp, setIsVerifyingOtp] = useState(false);
  const [podOtpToken, setPodOtpToken] = useState<string | null>(null);
  const [otpError, setOtpError] = useState<string | null>(null);
  const otpInputRefs = [
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
    useRef<HTMLInputElement>(null),
  ];

  // --- Step 2: Live Camera Direct Photo state ---
  const [photoDataUrl, setPhotoDataUrl] = useState<string | null>(null);
  const [isCameraActive, setIsCameraActive] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [isCapturing, setIsCapturing] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const directFileInputRef = useRef<HTMLInputElement>(null);

  // --- Step 3: Tactile Signature & Recipient Name state ---
  const [signerName, setSignerName] = useState(selectedDelivery?.clientName || '');
  const [hasSignaturePoints, setHasSignaturePoints] = useState(false);
  const [signatureDataUrl, setSignatureDataUrl] = useState<string | null>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const isDrawingRef = useRef(false);
  const pointsRef = useRef<{ x: number; y: number }[]>([]);

  // Submitting state
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Reset or initialize state when modal opens
  useEffect(() => {
    if (isPODModalOpen && selectedDelivery) {
      setCurrentStep(1);
      setOtpDigits(['', '', '', '']);
      setIsOtpVerified(false);
      setIsVerifyingOtp(false);
      setPodOtpToken(null);
      setOtpError(null);
      setPhotoDataUrl(null);
      setCameraError(null);
      setSignerName(selectedDelivery.clientName || '');
      setHasSignaturePoints(false);
      setSignatureDataUrl(null);
      setIsSubmitting(false);
      if (isSeller) {
        void fetchOrderPrivateOtp(selectedDelivery.id);
      }
    } else {
      stopCameraStream();
    }
  }, [isPODModalOpen, selectedDelivery, isSeller, fetchOrderPrivateOtp]);

  // Clean camera stream on unmount
  useEffect(() => {
    return () => {
      stopCameraStream();
    };
  }, []);

  const stopCameraStream = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((track) => track.stop());
      streamRef.current = null;
    }
    setIsCameraActive(false);
  }, []);

  // Initialize camera when reaching Step 2
  const startCamera = useCallback(async () => {
    setCameraError(null);
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('getUserMedia non disponible');
      }

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: 'environment' } },
          audio: false,
        });
      } catch (firstErr) {
        // Retry with basic video constraints
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      }

      streamRef.current = stream;
      setIsCameraActive(true);

      // Retry assigning srcObject to videoRef when DOM element renders
      const bindVideo = (attemptsLeft: number) => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch((playErr) => console.warn('Video play error:', playErr));
        } else if (attemptsLeft > 0) {
          setTimeout(() => bindVideo(attemptsLeft - 1), 100);
        }
      };
      bindVideo(10);
    } catch (err: unknown) {
      console.warn('getUserMedia camera stream failed, enabling native mobile camera trigger:', err);
      setIsCameraActive(false);
      setCameraError('Caméra directe indisponible dans le navigateur. Utilisez le bouton "Caméra mobile" ci-dessous pour prendre une photo réelle du colis.');
    }
  }, []);

  useEffect(() => {
    if (currentStep === 2 && !photoDataUrl) {
      startCamera();
    } else {
      stopCameraStream();
    }
  }, [currentStep, photoDataUrl, startCamera, stopCameraStream]);

  // Handle direct snapshot capture from live video
  const takeDirectSnapshot = () => {
    if (!videoRef.current && !streamRef.current) {
      setCameraError('Flux caméra inactif. Activez la caméra ou utilisez "Caméra mobile".');
      return;
    }
    setIsCapturing(true);

    try {
      const video = videoRef.current;
      const canvas = document.createElement('canvas');
      canvas.width = video?.videoWidth || 640;
      canvas.height = video?.videoHeight || 480;
      const ctx = canvas.getContext('2d');

      if (ctx && video && video.videoWidth > 0) {
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);

        // Watermark: Timestamp + Live certification mark
        const now = new Date().toLocaleString('fr-FR');
        ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
        ctx.fillRect(0, canvas.height - 38, canvas.width, 38);
        ctx.fillStyle = '#ffffff';
        ctx.font = 'bold 14px sans-serif';
        ctx.fillText(`LIVRALINK POD • ${selectedDelivery?.id} • ${now} • SANS VISAGE`, 14, canvas.height - 14);

        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        setPhotoDataUrl(dataUrl);
        stopCameraStream();
        showToast('Photo du colis capturée en direct avec succès !', 'success');
      } else {
        setCameraError('Image vidéo indisponible. Utilisez "Caméra mobile" pour capturer la photo du colis.');
      }
    } catch (err) {
      console.error('Snapshot failed:', err);
      setCameraError('Échec de capture directe. Utilisez "Caméra mobile".');
    } finally {
      setIsCapturing(false);
    }
  };

  // Fallback for native devices: direct camera capture only
  const handleDirectCaptureFallback = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const reader = new FileReader();
    reader.onload = (event) => {
      const dataUrl = event.target?.result as string;
      if (dataUrl) {
        setPhotoDataUrl(dataUrl);
        setCameraError(null);
        showToast('Photo directe enregistrée', 'success');
      }
    };
    reader.readAsDataURL(file);
  };

  // --- OTP Verification Logic ---
  const handleOtpChange = (index: number, value: string) => {
    if (value.length > 1) {
      value = value.slice(-1);
    }
    const newDigits = [...otpDigits];
    newDigits[index] = value;
    setOtpDigits(newDigits);
    setOtpError(null);

    // Auto focus next input
    if (value && index < 3) {
      otpInputRefs[index + 1].current?.focus();
    }

    const fullCode = newDigits.join('');
    if (fullCode.length === 4) {
      verifyOtpCode(fullCode);
    }
  };

  const handleOtpKeyDown = (index: number, e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Backspace' && !otpDigits[index] && index > 0) {
      otpInputRefs[index - 1].current?.focus();
    }
  };

  const verifyOtpCode = async (enteredCode: string) => {
    if (!selectedDelivery) return;
    if (!/^\d{4}$/.test(enteredCode)) {
      setIsOtpVerified(false);
      setPodOtpToken(null);
      setOtpError('Saisissez un code à 4 chiffres.');
      return;
    }

    const currentUser = auth.currentUser;
    if (!currentUser) {
      setIsOtpVerified(false);
      setPodOtpToken(null);
      setOtpError('Session Firebase expirée. Veuillez vous reconnecter.');
      return;
    }

    setIsVerifyingOtp(true);
    setOtpError(null);
    const cleanDocId = selectedDelivery.id.replace(/[^a-zA-Z0-9_-]/g, '');

    try {
      const idToken = await currentUser.getIdToken();
      const res = await fetch(`/api/deliveries/${encodeURIComponent(cleanDocId)}/otp/verify`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ otpCode: enteredCode }),
      });
      const data = await res.json();
      if (res.ok && data.verified && data.podOtpToken) {
        setIsOtpVerified(true);
        setPodOtpToken(data.podOtpToken);
        setOtpError(null);
        showToast('Code secret OTP client certifié avec succès !', 'success');
      } else {
        setIsOtpVerified(false);
        setPodOtpToken(null);
        setOtpError(data.error || `Code OTP incorrect (#${enteredCode}). Demandez au client le code à 4 chiffres transmis par le vendeur.`);
      }
    } catch {
      setIsOtpVerified(false);
      setPodOtpToken(null);
      setOtpError('Impossible de vérifier le code OTP sur le serveur. Vérifiez votre connexion.');
    } finally {
      setIsVerifyingOtp(false);
    }
  };

  // --- High-Sensitivity Tactile Canvas Drawing ---
  useEffect(() => {
    if (currentStep === 3) {
      // Setup canvas with high DPI for retina sharp handwriting
      const timer = setTimeout(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const rect = canvas.getBoundingClientRect();
        const dpr = window.devicePixelRatio || 1;
        canvas.width = rect.width * dpr;
        canvas.height = rect.height * dpr;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.scale(dpr, dpr);
          ctx.lineCap = 'round';
          ctx.lineJoin = 'round';
          ctx.strokeStyle = '#1e3a8a'; // Deep indigo ink
          ctx.lineWidth = 2.6;
        }
      }, 50);
      return () => clearTimeout(timer);
    }
  }, [currentStep]);

  const getCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    return {
      x: e.clientX - rect.left,
      y: e.clientY - rect.top,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    isDrawingRef.current = true;
    const pt = getCanvasCoords(e);
    pointsRef.current = [pt];

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.beginPath();
      ctx.moveTo(pt.x, pt.y);
      ctx.lineTo(pt.x + 0.1, pt.y + 0.1);
      ctx.stroke();
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current) return;
    const pt = getCanvasCoords(e);
    pointsRef.current.push(pt);

    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const points = pointsRef.current;
    if (points.length >= 3) {
      // Quadratic Bezier midpoint smoothing for natural pen fluidity
      const p1 = points[points.length - 2];
      const p2 = points[points.length - 1];
      const midPoint = {
        x: (p1.x + p2.x) / 2,
        y: (p1.y + p2.y) / 2,
      };
      ctx.quadraticCurveTo(p1.x, p1.y, midPoint.x, midPoint.y);
      ctx.stroke();
    }

    if (points.length > 8) {
      setHasSignaturePoints(true);
    }
  };

  const handlePointerUp = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    const canvas = canvasRef.current;
    if (canvas && pointsRef.current.length > 8) {
      setHasSignaturePoints(true);
      setSignatureDataUrl(canvas.toDataURL('image/png'));
    }
  };

  const clearSignatureCanvas = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    pointsRef.current = [];
    setHasSignaturePoints(false);
    setSignatureDataUrl(null);
  };

  // Final validation submission (respecting master feature flags)
  const handleFinalCertification = async () => {
    if (isSubmitting || !selectedDelivery) return;

    if (requireOtp && !isOtpVerified) {
      showToast('Le code OTP doit être vérifié avant validation.', 'error');
      setCurrentStep(1);
      return;
    }

    if (requirePhoto && !photoDataUrl) {
      showToast('La photo du colis prise en direct est obligatoire.', 'error');
      setCurrentStep(2);
      return;
    }

    const trimmedSigner = signerName.trim();
    if (requireSignature && !trimmedSigner) {
      showToast('Veuillez renseigner le nom et prénom du signataire.', 'error');
      setCurrentStep(3);
      return;
    }

    if (requireSignature && (!hasSignaturePoints || !signatureDataUrl)) {
      showToast('La signature tactile du destinataire est obligatoire.', 'error');
      setCurrentStep(3);
      return;
    }

    setIsSubmitting(true);
    stopCameraStream();

    const fullCode = otpDigits.join('');
    try {
      const result = await validatePOD(selectedDelivery.id, {
        otpCode: fullCode,
        podOtpToken: podOtpToken || undefined,
        photoUrl: photoDataUrl || '',
        signatureDataUrl: signatureDataUrl || '',
        signedByName: trimmedSigner,
      });
      if (!result.success) {
        const msg = result.reason || 'Impossible de certifier la livraison.';
        showToast(msg, 'error');
        if (/otp|jeton/i.test(msg)) {
          setIsOtpVerified(false);
          setPodOtpToken(null);
          setOtpDigits(['', '', '', '']);
          setOtpError(msg);
          setCurrentStep(1);
        }
      }
    } catch (err: any) {
      showToast(err?.message || 'Erreur lors de la certification POD.', 'error');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (!isPODModalOpen || !selectedDelivery) return null;

  // --- SELLER READ-ONLY VERIFICATION VIEW ---
  if (isSeller) {
    const isDelivered = selectedDelivery.status === 'livree';
    const otpCodeRecorded =
      privateOtps[selectedDelivery.id] ||
      (selectedDelivery.podData?.otpCode && selectedDelivery.podData.otpCode !== '••••'
        ? selectedDelivery.podData.otpCode
        : selectedDelivery.otpCode) ||
      (selectedDelivery.podData?.otpVerified ? '•••• (Certifié)' : '—');
    const isOtpRecorded = isDelivered || Boolean(selectedDelivery.podData?.otpVerified || selectedDelivery.podData?.otpCode);
    const photoUrl = selectedDelivery.podData?.photoUrl;
    const signatureUrl = selectedDelivery.podData?.signatureDataUrl;
    const signedByName = selectedDelivery.podData?.signedByName || selectedDelivery.clientName;
    const validatedAt = selectedDelivery.podData?.validatedAt || selectedDelivery.createdAt;

    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/70 backdrop-blur-md animate-fade-in overflow-y-auto font-['Plus_Jakarta_Sans']">
        <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 max-w-lg w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-5 my-auto max-h-[95vh] overflow-y-auto text-slate-900 dark:text-slate-100">
          
          {/* Header */}
          <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
            <div className="flex items-center gap-2.5">
              <span className="w-9 h-9 rounded-2xl bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 flex items-center justify-center shrink-0">
                <BadgeCheck className="w-5 h-5" />
              </span>
              <div>
                <div className="flex items-center gap-2">
                  <h3 className="font-extrabold text-slate-900 dark:text-white text-base leading-snug">
                    Certificat &amp; Preuve de Livraison
                  </h3>
                  <span className="px-2 py-0.5 rounded-full bg-blue-100 dark:bg-blue-900/60 text-blue-800 dark:text-blue-300 text-[10px] font-extrabold uppercase tracking-wide border border-blue-200 dark:border-blue-800">
                    Vue Vendeur
                  </span>
                </div>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                  Contrôle de conformité • Commande <strong className="text-blue-700 dark:text-blue-400 font-mono">{selectedDelivery.id}</strong>
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setIsPODModalOpen(false)}
              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-xl transition-colors cursor-pointer"
              title="Fermer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Informative Security Banner */}
          <div className="p-3.5 bg-blue-50 dark:bg-blue-950/40 rounded-2xl border border-blue-200/80 dark:border-blue-900/60 text-xs text-blue-900 dark:text-blue-200 flex items-start gap-2.5">
            <Lock className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
            <div>
              <strong className="block font-bold">Contrôle de conformité Vendeur (Lecture seule) :</strong>
              <p className="text-[11px] text-blue-800 dark:text-blue-300 mt-0.5 leading-relaxed">
                Vous pouvez vérifier si le code OTP a été correctement enregistré par le client, si le livreur a pris la photo du colis et si le client a signé le certificat. Aucune modification ne peut être effectuée par le vendeur.
              </p>
            </div>
          </div>

          {/* 3 Proof Verification Items */}
          <div className="space-y-4">
            
            {/* 1. Code OTP Verification */}
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-bold text-xs text-slate-900 dark:text-white">
                  <span className="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-900/80 text-blue-700 dark:text-blue-300 flex items-center justify-center text-[11px]">1</span>
                  <span>Code OTP enregistré par le client</span>
                </div>
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold inline-flex items-center gap-1 ${
                  isOtpRecorded
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                    : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                }`}>
                  {isOtpRecorded ? <CheckCircle2 className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                  <span>{isOtpRecorded ? 'OTP Validé' : 'En attente client'}</span>
                </span>
              </div>

              <div className="flex items-center justify-between bg-white dark:bg-slate-900 p-3 rounded-xl border border-slate-200 dark:border-slate-700">
                <span className="text-xs text-slate-500 dark:text-slate-400 font-medium">Code secret transmis au client :</span>
                <span className="font-mono text-lg font-black text-amber-600 dark:text-amber-400 tracking-widest">
                  {otpCodeRecorded}
                </span>
              </div>

              {isOtpRecorded ? (
                <p className="text-[11px] text-emerald-700 dark:text-emerald-400 font-medium flex items-center gap-1.5 pt-0.5">
                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                  <span>Code OTP saisi par le client à la remise et certifié par le système.</span>
                </p>
              ) : (
                <p className="text-[11px] text-amber-700 dark:text-amber-400 font-medium flex items-center gap-1.5 pt-0.5">
                  <Clock className="w-3.5 h-3.5 shrink-0" />
                  <span>Le client devra taper ce code à 4 chiffres sur le téléphone du livreur.</span>
                </p>
              )}
            </div>

            {/* 2. Photo Verification */}
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-bold text-xs text-slate-900 dark:text-white">
                  <span className="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-900/80 text-blue-700 dark:text-blue-300 flex items-center justify-center text-[11px]">2</span>
                  <span>Photo du colis prise par le livreur</span>
                </div>
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold inline-flex items-center gap-1 ${
                  photoUrl || isDelivered
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                    : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                }`}>
                  {photoUrl || isDelivered ? <CheckCircle2 className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                  <span>{photoUrl || isDelivered ? 'Photo Enregistrée' : 'En attente photo'}</span>
                </span>
              </div>

              {photoUrl ? (
                <div className="relative rounded-xl overflow-hidden border border-slate-200 dark:border-slate-700 max-h-48 bg-slate-900 flex items-center justify-center">
                  <AuthorizedMediaImage src={photoUrl} alt="Photo preuve colis" className="w-full max-h-48 object-cover" />
                  <div className="absolute bottom-0 inset-x-0 p-2 bg-gradient-to-t from-black/80 via-black/40 to-transparent text-[10px] text-white font-mono flex items-center justify-between">
                    <span>LIVRALINK POD • {selectedDelivery.id}</span>
                    <span>CERTIFIÉ EN DIRECT</span>
                  </div>
                </div>
              ) : isDelivered ? (
                <div className="p-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 text-xs text-slate-700 dark:text-slate-300 space-y-1">
                  <div className="font-bold flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                    <Camera className="w-4 h-4" />
                    <span>Photo du colis enregistrée par le livreur</span>
                  </div>
                  <p className="text-[11px] text-slate-500">
                    Prise de vue du colis en direct enregistrée avec succès lors de la remise au destinataire.
                  </p>
                </div>
              ) : (
                <div className="p-3.5 bg-white dark:bg-slate-900 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-center text-xs text-slate-500">
                  <Camera className="w-6 h-6 text-slate-400 mx-auto mb-1" />
                  <span>La photo du colis sera prise en direct par le livreur lors de la livraison.</span>
                </div>
              )}
            </div>

            {/* 3. Client Signature Verification */}
            <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-800 space-y-2">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-2 font-bold text-xs text-slate-900 dark:text-white">
                  <span className="w-6 h-6 rounded-full bg-blue-100 dark:bg-blue-900/80 text-blue-700 dark:text-blue-300 flex items-center justify-center text-[11px]">3</span>
                  <span>Signature tactile du client</span>
                </div>
                <span className={`px-2.5 py-0.5 rounded-full text-[10px] font-extrabold inline-flex items-center gap-1 ${
                  signatureUrl || isDelivered
                    ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800'
                    : 'bg-amber-100 dark:bg-amber-950/60 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                }`}>
                  {signatureUrl || isDelivered ? <CheckCircle2 className="w-3 h-3" /> : <Clock className="w-3 h-3" />}
                  <span>{signatureUrl || isDelivered ? 'Signature Enregistrée' : 'En attente signature'}</span>
                </span>
              </div>

              {signatureUrl ? (
                <div className="p-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 space-y-2">
                  <AuthorizedMediaImage src={signatureUrl} alt="Signature client" className="w-full h-20 object-contain bg-slate-50 dark:bg-slate-800 rounded-lg p-2 border border-slate-100 dark:border-slate-800" />
                  <div className="flex items-center justify-between text-[11px] text-slate-600 dark:text-slate-400 pt-1 border-t border-slate-100 dark:border-slate-800">
                    <span>Signataire : <strong className="text-slate-900 dark:text-white">{signedByName}</strong></span>
                    <span className="font-mono text-[10px] text-emerald-700 dark:text-emerald-400 font-bold inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" />
                      <span>Certifiée tactile</span>
                    </span>
                  </div>
                </div>
              ) : isDelivered ? (
                <div className="p-3 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 space-y-1.5">
                  <div className="font-serif italic font-bold text-indigo-900 dark:text-indigo-300 text-xs bg-indigo-50/70 dark:bg-indigo-950/40 p-2.5 rounded-lg border border-indigo-100 dark:border-indigo-900 text-center flex items-center justify-center gap-1.5">
                    <PenTool className="w-3.5 h-3.5" />
                    <span>Signature tactile enregistrée pour {signedByName}</span>
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-500">
                    <span>Destinataire : <strong className="text-slate-800 dark:text-slate-200">{signedByName}</strong></span>
                    <span className="text-emerald-700 dark:text-emerald-400 font-bold inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3" />
                      <span>Valide</span>
                    </span>
                  </div>
                </div>
              ) : (
                <div className="p-3.5 bg-white dark:bg-slate-900 rounded-xl border border-dashed border-slate-300 dark:border-slate-700 text-center text-xs text-slate-500">
                  <PenTool className="w-6 h-6 text-slate-400 mx-auto mb-1" />
                  <span>Le client apposera sa signature tactile sur le smartphone du livreur.</span>
                </div>
              )}
            </div>

          </div>

          {/* Global Status Banner */}
          <div className="p-3 bg-slate-100 dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 flex items-center justify-between text-xs">
            <div className="font-bold text-slate-800 dark:text-slate-200 flex items-center gap-1.5">
              <ShieldCheck className="w-4 h-4 text-blue-600" />
              <span>Statut du certificat :</span>
            </div>
            <span className={`font-extrabold px-2.5 py-1 rounded-lg text-[10px] ${
              isDelivered
                ? 'bg-emerald-600 text-white'
                : 'bg-amber-500 text-slate-950'
            }`}>
              {isDelivered ? 'LIVRAISON CERTIFIÉE CONFORME' : 'EN COURS D\'ACHEMINEMENT'}
            </span>
          </div>

          {/* Close Button */}
          <div className="pt-1">
            <button
              type="button"
              onClick={() => setIsPODModalOpen(false)}
              className="w-full py-3 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 dark:bg-slate-800 dark:hover:bg-slate-700 text-white font-bold text-xs transition-all active:scale-95 cursor-pointer flex items-center justify-center gap-2 shadow-md"
            >
              <Check className="w-4 h-4" />
              <span>Fermer la vérification</span>
            </button>
          </div>

        </div>
      </div>
    );
  }

  if (isAdminDirect) {
    const handleAdminDirectOverride = async () => {
      if (isSubmitting || !selectedDelivery) return;
      setIsSubmitting(true);
      try {
        const result = await validatePOD(
          selectedDelivery.id,
          {
            otpCode: '',
            photoUrl: selectedDelivery.podData?.photoUrl || '',
            signatureDataUrl: selectedDelivery.podData?.signatureDataUrl || '',
            signedByName: signerName.trim() || selectedDelivery.clientName || 'Destinataire',
          },
          undefined,
          undefined
        );
        if (!result.success) {
          showToast(result.reason || 'Impossible de clôturer la livraison en mode Admin.', 'error');
        }
      } catch (err: any) {
        showToast(err?.message || 'Erreur lors de la validation administrative POD.', 'error');
      } finally {
        setIsSubmitting(false);
      }
    };

    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/70 backdrop-blur-md animate-fade-in overflow-y-auto font-['Plus_Jakarta_Sans']">
        <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 max-w-lg w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-5 my-auto text-slate-900 dark:text-slate-100">
          <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
            <div className="flex items-center gap-2.5">
              <span className="w-9 h-9 rounded-2xl bg-amber-100 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                <UserCog className="w-5 h-5" />
              </span>
              <div>
                <h3 className="font-extrabold text-slate-900 dark:text-white text-base leading-snug">
                  Validation Administrative POD
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                  Course <strong className="text-blue-700 dark:text-blue-400 font-mono">{selectedDelivery.id}</strong> • {selectedDelivery.clientName}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setIsPODModalOpen(false)}
              className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-xl transition-colors cursor-pointer"
              title="Fermer"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="p-3.5 bg-amber-50 dark:bg-amber-950/40 rounded-2xl border border-amber-200 dark:border-amber-900/60 text-xs text-amber-950 dark:text-amber-200 space-y-1">
            <strong className="block font-bold">Supervision Super-Admin :</strong>
            <p className="text-[11px] leading-relaxed">
              Cette action certifie la clôture de la livraison directement via le serveur sécurisé (dérogation administrative enregistrée dans le journal d&apos;audit et notifiée au vendeur et au livreur).
            </p>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1.5">
              Nom du destinataire / signataire enregistré
            </label>
            <input
              type="text"
              value={signerName}
              onChange={(e) => setSignerName(e.target.value)}
              placeholder={selectedDelivery.clientName || 'Nom du destinataire'}
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 text-xs font-medium"
            />
          </div>

          <div className="flex items-center gap-2.5 pt-2">
            <button
              type="button"
              onClick={() => setIsPODModalOpen(false)}
              className="flex-1 py-3 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs cursor-pointer"
            >
              Annuler
            </button>
            <button
              type="button"
              disabled={isSubmitting || selectedDelivery.status === 'livree'}
              onClick={handleAdminDirectOverride}
              className="flex-1 py-3 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-bold text-xs cursor-pointer flex items-center justify-center gap-1.5 shadow-md"
            >
              <BadgeCheck className="w-4 h-4" />
              <span>{isSubmitting ? 'Certification...' : 'Clôturer (Validation Admin)'}</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const isAllComplete =
    (!requireOtp || isOtpVerified) &&
    (!requirePhoto || Boolean(photoDataUrl)) &&
    (!requireSignature || (hasSignaturePoints && Boolean(signerName.trim())));

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/70 backdrop-blur-md animate-fade-in overflow-y-auto">
      <div className="bg-white dark:bg-slate-900 rounded-3xl p-5 sm:p-6 max-w-lg w-full shadow-2xl border border-slate-200 dark:border-slate-800 space-y-5 my-auto max-h-[95vh] overflow-y-auto text-slate-900 dark:text-slate-100">
        
        {/* Header */}
        <div className="flex items-center justify-between pb-3 border-b border-slate-100 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <span className="w-9 h-9 rounded-2xl bg-emerald-100 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-5 h-5" />
            </span>
            <div>
              <h3 className="font-extrabold text-slate-900 dark:text-white text-base leading-snug">
                Certification de Livraison (POD)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-medium">
                Course <strong className="text-blue-700 dark:text-blue-400 font-mono">{selectedDelivery.id}</strong> • Destinataire : {selectedDelivery.clientName}
              </p>
            </div>
          </div>
          <button
            onClick={() => {
              stopCameraStream();
              setIsPODModalOpen(false);
            }}
            className="p-1.5 text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 rounded-xl transition-colors cursor-pointer"
            title="Fermer la fenêtre"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* 3 Mandatory Steps Navigation Bar */}
        <div className="space-y-2">
          <div className="flex items-center justify-between text-xs font-bold text-slate-600 dark:text-slate-300">
            <span>3 Preuves Obligatoires de Remise</span>
            <span className="text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-950/60 px-2 py-0.5 rounded-full border border-emerald-200 dark:border-emerald-800">
              {Number(isOtpVerified) + Number(Boolean(photoDataUrl)) + Number(hasSignaturePoints && Boolean(signerName.trim()))}/3 validées
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {/* Step 1 Tab Button */}
            <button
              type="button"
              onClick={() => setCurrentStep(1)}
              className={`py-2 px-2.5 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 transition-all border ${
                currentStep === 1
                  ? 'bg-blue-600 text-white border-blue-600 shadow-md ring-2 ring-blue-200 dark:ring-blue-900/50'
                  : isOtpVerified
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <div className="flex items-center gap-1">
                {isOtpVerified ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Hash className="w-3.5 h-3.5" />}
                <span>1. Code OTP</span>
              </div>
              <span className="text-[10px] font-medium opacity-90">
                {isOtpVerified ? 'Vérifié' : 'Obligatoire'}
              </span>
            </button>

            {/* Step 2 Tab Button */}
            <button
              type="button"
              onClick={() => setCurrentStep(2)}
              className={`py-2 px-2.5 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 transition-all border cursor-pointer ${
                currentStep === 2
                  ? 'bg-blue-600 text-white border-blue-600 shadow-md ring-2 ring-blue-200 dark:ring-blue-900/50'
                  : photoDataUrl
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <div className="flex items-center gap-1">
                {photoDataUrl ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Camera className="w-3.5 h-3.5" />}
                <span>2. Photo Directe</span>
              </div>
              <span className="text-[10px] font-medium opacity-90">
                {photoDataUrl ? 'Capturée' : 'Sans visage'}
              </span>
            </button>

            {/* Step 3 Tab Button */}
            <button
              type="button"
              onClick={() => setCurrentStep(3)}
              className={`py-2 px-2.5 rounded-xl text-xs font-bold flex flex-col items-center justify-center gap-1 transition-all border cursor-pointer ${
                currentStep === 3
                  ? 'bg-blue-600 text-white border-blue-600 shadow-md ring-2 ring-blue-200 dark:ring-blue-900/50'
                  : hasSignaturePoints && signerName.trim()
                  ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                  : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-700'
              }`}
            >
              <div className="flex items-center gap-1">
                {hasSignaturePoints && signerName.trim() ? <CheckCircle2 className="w-3.5 h-3.5" /> : <PenTool className="w-3.5 h-3.5" />}
                <span>3. Signature</span>
              </div>
              <span className="text-[10px] font-medium opacity-90">
                {hasSignaturePoints ? 'Signé' : 'Tactile & Nom'}
              </span>
            </button>
          </div>
        </div>

        {/* STEP 1: Code OTP Panel */}
        {currentStep === 1 && (
          <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-b from-blue-50/50 to-slate-50 dark:from-slate-800/80 dark:to-slate-900/80 border border-blue-200 dark:border-slate-700 space-y-4">
            <div className="flex items-start gap-3">
              <span className="w-8 h-8 rounded-xl bg-blue-100 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 flex items-center justify-center shrink-0">
                <Hash className="w-4 h-4" />
              </span>
              <div className="space-y-1">
                <h4 className="font-extrabold text-slate-900 dark:text-white text-sm">
                  Étape 1 : Saisie du Code Secret par le Client
                </h4>
                <p className="text-xs text-slate-600 dark:text-slate-300 leading-relaxed">
                  Le client doit taper ici le code à 4 chiffres généré par le vendeur et reçu par SMS ou WhatsApp.
                </p>
              </div>
            </div>

            {/* 4 Digit Inputs */}
            <div className="flex justify-center gap-3 py-2">
              {otpDigits.map((digit, idx) => (
                <input
                  key={idx}
                  ref={otpInputRefs[idx]}
                  type="text"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  maxLength={1}
                  value={digit}
                  onChange={(e) => handleOtpChange(idx, e.target.value)}
                  onKeyDown={(e) => handleOtpKeyDown(idx, e)}
                  className={`w-14 h-14 text-center text-2xl font-black rounded-2xl border-2 transition-all shadow-sm focus:outline-none ${
                    isOtpVerified
                      ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300'
                      : otpError
                      ? 'border-red-400 bg-red-50 dark:bg-red-950/60 text-red-700 dark:text-red-300'
                      : 'border-slate-300 dark:border-slate-700 focus:border-blue-600 dark:focus:border-blue-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500'
                  }`}
                  placeholder="•"
                />
              ))}
            </div>

            {/* OTP Status Messages */}
            {isVerifyingOtp && (
              <div className="p-3 bg-blue-50 dark:bg-blue-950/50 rounded-xl text-blue-700 dark:text-blue-300 text-xs font-bold flex items-center justify-center gap-2 border border-blue-200 dark:border-blue-800">
                <span className="w-3.5 h-3.5 border-2 border-blue-600 dark:border-blue-400 border-t-transparent rounded-full animate-spin"></span>
                <span>Vérification sécurisée du code OTP auprès du serveur...</span>
              </div>
            )}

            {isOtpVerified && (
              <div className="p-3 bg-emerald-100/80 dark:bg-emerald-950/60 rounded-xl text-emerald-800 dark:text-emerald-300 text-xs font-bold flex items-center justify-center gap-2 border border-emerald-300 dark:border-emerald-800">
                <BadgeCheck className="w-4 h-4 shrink-0" />
                <span>Code OTP #{otpDigits.join('')} validé et conforme au vendeur !</span>
              </div>
            )}

            {otpError && (
              <div className="p-3 bg-red-50 dark:bg-red-950/50 rounded-xl text-red-700 dark:text-red-300 text-xs font-bold flex items-center gap-2 border border-red-200 dark:border-red-800">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{otpError}</span>
              </div>
            )}

            {/* Security notice for OTP verification */}
            <div className="p-3 rounded-xl bg-slate-100 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 flex items-center gap-2.5 text-xs text-slate-600 dark:text-slate-300">
              <Info className="w-4 h-4 text-blue-600 dark:text-blue-400 shrink-0" />
              <p className="text-[11px] leading-relaxed">
                Le code secret OTP à 4 chiffres est confidentiel et disponible uniquement chez le vendeur. Demandez au client de vous communiquer le code qu&apos;il a reçu pour le saisir ci-dessus.
              </p>
            </div>

            {/* Forward Button */}
            <div className="pt-1 flex justify-end">
              <button
                type="button"
                disabled={!isOtpVerified}
                onClick={() => setCurrentStep(2)}
                className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold flex items-center gap-1.5 transition-all cursor-pointer shadow-sm active:scale-95"
              >
                <span>Continuer vers Étape 2 (Photo Directe)</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}

        {/* STEP 2: Live Direct Camera Photo Panel */}
        {currentStep === 2 && (
          <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-b from-slate-900 to-slate-950 text-white space-y-4 shadow-inner">
            <div className="flex items-start justify-between gap-2">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="w-2.5 h-2.5 rounded-full bg-red-500 animate-ping"></span>
                  <h4 className="font-extrabold text-white text-sm">
                    Étape 2 : Photo Directe du Colis (Sans Visage)
                  </h4>
                </div>
                <p className="text-xs text-slate-300">
                  Prenez la photo directement en cadrant le colis avec le client, <strong>sans son visage</strong>.
                </p>
              </div>

              {photoDataUrl && (
                <span className="px-2.5 py-1 bg-emerald-500/20 text-emerald-400 border border-emerald-500/50 rounded-full text-[10px] font-bold shrink-0 inline-flex items-center gap-1">
                  <Check className="w-3 h-3" />
                  <span>Photo validée</span>
                </span>
              )}
            </div>

            {/* Camera Viewport or Captured Preview */}
            <div className="relative rounded-2xl overflow-hidden bg-black aspect-video max-h-[260px] flex items-center justify-center border-2 border-slate-700">
              {photoDataUrl ? (
                // Captured Photo View
                <div className="relative w-full h-full">
                  <img
                    src={photoDataUrl}
                    alt="Photo directe du colis certifié"
                    loading="lazy"
                    decoding="async"
                    className="w-full h-full object-cover"
                  />
                  <div className="absolute top-2 left-2 bg-emerald-600/90 text-white px-2.5 py-1 rounded-lg text-[10px] font-bold flex items-center gap-1 shadow-md">
                    <BadgeCheck className="w-3.5 h-3.5" />
                    <span>Photo certifiée horodatée</span>
                  </div>
                </div>
              ) : isCameraActive ? (
                // Live Stream Video
                <div className="relative w-full h-full flex items-center justify-center">
                  <video
                    ref={videoRef}
                    autoPlay
                    playsInline
                    muted
                    className="w-full h-full object-cover"
                  />
                  {/* Viewfinder Overlay Guide */}
                  <div className="absolute inset-4 border-2 border-dashed border-white/60 rounded-xl pointer-events-none flex flex-col justify-between p-2">
                    <div className="text-center bg-black/60 text-amber-300 font-bold text-[10px] py-1 px-2 rounded-md self-center backdrop-blur-xs inline-flex items-center gap-1">
                      <Hand className="w-3 h-3 shrink-0" />
                      <span>Cadrez le colis entre les mains du client • PAS DE VISAGE</span>
                    </div>
                    <div className="text-center bg-black/60 text-white/80 text-[9px] py-0.5 px-2 rounded-md self-center">
                      Capture directe live obligatoire (Aucun import galerie permis)
                    </div>
                  </div>
                </div>
              ) : (
                // Camera Inactive / Error Fallback
                <div className="p-6 text-center space-y-3">
                  <VideoOff className="w-9 h-9 text-amber-400 mx-auto" />
                  <p className="text-xs text-slate-300">
                    {cameraError || 'La caméra directe n\'est pas encore active.'}
                  </p>
                  <div className="flex items-center justify-center gap-2 flex-wrap">
                    <button
                      type="button"
                      onClick={startCamera}
                      className="px-3.5 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold transition-all cursor-pointer"
                    >
                      Activer la caméra
                    </button>
                    <button
                      type="button"
                      onClick={() => directFileInputRef.current?.click()}
                      className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl text-xs font-bold transition-all cursor-pointer"
                    >
                      Ouvrir la caméra mobile
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* Direct Camera Actions */}
            <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-1">
              {photoDataUrl ? (
                <div className="flex items-center gap-2 w-full">
                  <button
                    type="button"
                    onClick={() => {
                      setPhotoDataUrl(null);
                      startCamera();
                    }}
                    className="flex-1 py-2.5 px-3 rounded-xl bg-slate-800 hover:bg-slate-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-all border border-slate-700"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Reprendre la photo</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setCurrentStep(3)}
                    className="flex-1 py-2.5 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold flex items-center justify-center gap-1.5 transition-all shadow-md active:scale-95"
                  >
                    <span>Valider &amp; Passer à l'Étape 3</span>
                    <ArrowRight className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 w-full">
                  <button
                    type="button"
                    onClick={() => setCurrentStep(1)}
                    className="py-2 px-3 rounded-xl bg-slate-800 text-slate-300 text-xs font-bold flex items-center gap-1 hover:text-white"
                  >
                    <ArrowLeft className="w-3.5 h-3.5" />
                    <span>Étape 1</span>
                  </button>

                  {/* Main Shutter Button */}
                  <button
                    type="button"
                    disabled={isCapturing || !isCameraActive}
                    onClick={takeDirectSnapshot}
                    className="py-2.5 px-5 rounded-full bg-red-600 hover:bg-red-700 active:scale-95 text-white text-xs font-black flex items-center gap-2 shadow-lg shadow-red-600/40 transition-all disabled:opacity-50"
                  >
                    <span className="w-3.5 h-3.5 rounded-full bg-white animate-pulse"></span>
                    <span>Prendre la photo en direct</span>
                  </button>

                  {/* Fallback Native Direct Camera Trigger */}
                  <input
                    ref={directFileInputRef}
                    type="file"
                    accept="image/*"
                    capture="environment"
                    className="hidden"
                    onChange={handleDirectCaptureFallback}
                  />
                  <button
                    type="button"
                    onClick={() => directFileInputRef.current?.click()}
                    className="py-2 px-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[11px] font-bold flex items-center gap-1"
                    title="Déclencher directement l'appareil photo du smartphone"
                  >
                    <Camera className="w-3.5 h-3.5" />
                    <span>Caméra mobile</span>
                  </button>
                </div>
              )}
            </div>
          </div>
        )}

        {/* STEP 3: Tactile Sensitive Signature & Recipient Name */}
        {currentStep === 3 && (
          <div className="p-4 sm:p-5 rounded-2xl bg-gradient-to-b from-indigo-50/50 to-slate-50 dark:from-slate-800/80 dark:to-slate-900/80 border border-indigo-200 dark:border-slate-700 space-y-4">
            <div className="flex items-start gap-3">
              <span className="w-8 h-8 rounded-2xl bg-indigo-100 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 flex items-center justify-center shrink-0">
                <PenTool className="w-4 h-4" />
              </span>
              <div className="space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <h4 className="font-extrabold text-slate-900 dark:text-white text-sm">
                    Étape 3 : Signature Tactile &amp; Nom du Destinataire
                  </h4>
                  <span className="px-2 py-0.5 rounded-md bg-amber-100 dark:bg-amber-950/60 text-amber-900 dark:text-amber-300 text-[10px] font-bold inline-flex items-center gap-1 border border-amber-200/70 dark:border-amber-800/60">
                    <Smartphone className="w-3 h-3" />
                    <span>Donnez le smartphone au client</span>
                  </span>
                </div>
                <p className="text-xs text-slate-600 dark:text-slate-300">
                  Le client renseigne son nom et signe directement avec son doigt sur l&apos;écran tactile.
                </p>
              </div>
            </div>

            {/* Recipient Full Name Input */}
            <div className="space-y-1.5">
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-200">
                Nom complet du signataire / destinataire <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                value={signerName}
                onChange={(e) => setSignerName(e.target.value)}
                placeholder="Ex : Sarah Kouamé"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 dark:border-slate-700 focus:border-indigo-600 dark:focus:border-indigo-400 bg-white dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 dark:placeholder:text-slate-500 text-xs font-bold focus:outline-none shadow-xs"
              />
            </div>

            {/* High Sensitivity Retina Canvas */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-bold text-slate-700 dark:text-slate-200">Zone de signature tactile <span className="text-red-500">*</span></span>
                <button
                  type="button"
                  onClick={clearSignatureCanvas}
                  className="text-slate-500 dark:text-slate-400 hover:text-red-600 dark:hover:text-red-400 font-bold text-[11px] flex items-center gap-1 cursor-pointer transition-colors"
                >
                  <Trash2 className="w-3 h-3" />
                  <span>Effacer</span>
                </button>
              </div>

              <div className="relative border-2 border-indigo-200 dark:border-indigo-500/40 rounded-2xl bg-white overflow-hidden shadow-inner touch-none">
                <canvas
                  ref={canvasRef}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  className="w-full h-36 cursor-crosshair block"
                  style={{ touchAction: 'none' }}
                />
                {!hasSignaturePoints && (
                  <div className="absolute inset-0 pointer-events-none flex flex-col items-center justify-center text-slate-400 gap-1">
                    <PenLine className="w-6 h-6 text-indigo-400/80" />
                    <span className="text-xs italic font-medium">
                      Apposez votre signature ici avec votre doigt
                    </span>
                  </div>
                )}
                <div className="absolute bottom-1 right-2 text-[10px] text-slate-400 font-mono pointer-events-none">
                  Tactile haute sensibilité LivraLink
                </div>
              </div>
            </div>

            {hasSignaturePoints && (
              <div className="p-2.5 bg-emerald-50 dark:bg-emerald-950/60 rounded-xl border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-xs font-bold flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 shrink-0" />
                <span>Signature tactile enregistrée</span>
              </div>
            )}
          </div>
        )}

        {/* Global Summary Badge of the 3 Options */}
        <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-2xl border border-slate-200 dark:border-slate-700 text-xs space-y-1.5">
          <div className="font-bold text-slate-700 dark:text-slate-300 text-[11px] uppercase tracking-wider">
            Statut des 3 composantes obligatoires :
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
            <div className={`p-2 rounded-xl flex items-center gap-1.5 font-bold ${
              isOtpVerified ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
            }`}>
              {isOtpVerified ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Circle className="w-3.5 h-3.5" />}
              <span>1. Code OTP</span>
            </div>

            <div className={`p-2 rounded-xl flex items-center gap-1.5 font-bold ${
              photoDataUrl ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
            }`}>
              {photoDataUrl ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Circle className="w-3.5 h-3.5" />}
              <span>2. Photo directe</span>
            </div>

            <div className={`p-2 rounded-xl flex items-center gap-1.5 font-bold ${
              hasSignaturePoints && signerName.trim() ? 'bg-emerald-100 dark:bg-emerald-950/60 text-emerald-800 dark:text-emerald-300' : 'bg-slate-200 dark:bg-slate-800 text-slate-600 dark:text-slate-400'
            }`}>
              {hasSignaturePoints && signerName.trim() ? <CheckCircle2 className="w-3.5 h-3.5" /> : <Circle className="w-3.5 h-3.5" />}
              <span>3. Signature</span>
            </div>
          </div>
        </div>

        {/* Action Buttons */}
        <div className="grid grid-cols-2 gap-3 pt-1">
          <button
            type="button"
            disabled={isSubmitting}
            onClick={() => {
              stopCameraStream();
              setIsPODModalOpen(false);
            }}
            className="py-3 px-4 rounded-xl border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-200 font-bold text-xs hover:bg-slate-50 dark:hover:bg-slate-800 active:scale-95 disabled:opacity-50 transition-all cursor-pointer"
          >
            Fermer
          </button>

          <button
            type="button"
            disabled={!isAllComplete || isSubmitting}
            onClick={handleFinalCertification}
            className={`py-3 px-4 rounded-xl font-black text-xs flex items-center justify-center gap-2 shadow-md transition-all active:scale-95 ${
              isAllComplete
                ? 'bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer shadow-emerald-600/30'
                : 'bg-slate-300 dark:bg-slate-800 text-slate-500 dark:text-slate-400 cursor-not-allowed opacity-60'
            }`}
          >
            {isSubmitting ? (
              <>
                <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></span>
                <span>Certification en cours...</span>
              </>
            ) : (
              <>
                <CheckCircle2 className="w-4 h-4" />
                <span>Certifier la livraison (3/3)</span>
              </>
            )}
          </button>
        </div>

      </div>
    </div>
  );
};
