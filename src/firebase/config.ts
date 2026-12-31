
import { initializeApp, getApps, getApp, FirebaseApp } from 'firebase/app';
import { getAuth, Auth, connectAuthEmulator } from 'firebase/auth';
import {
  initializeFirestore,
  getFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  connectFirestoreEmulator,
  Firestore,
  setLogLevel,
  doc,
  getDocFromServer,
} from 'firebase/firestore';
import {
  getStorage,
  FirebaseStorage,
  connectStorageEmulator,
} from 'firebase/storage';
import appletConfig from '../../firebase-applet-config.json';
import {
  EMULATOR_PROJECT_ID,
  getViteEnvVar,
  shouldRunFirestoreStartupProbe,
  shouldUseFirebaseEmulators,
} from '../config/viteEnv';

// Silence non-critical network / offline timeout warnings in preview environments
try {
  setLogLevel('silent');
} catch {}

// Emulator mode is available only in local Vite development
// and requires an explicit opt-in.
const useFirebaseEmulators = shouldUseFirebaseEmulators();

const emulatorProjectId = EMULATOR_PROJECT_ID;

// Firebase configuration
export const firebaseConfig = {
  apiKey: (appletConfig as any)?.apiKey || getViteEnvVar('VITE_FIREBASE_API_KEY'),
  authDomain:
    (appletConfig as any)?.authDomain ||
    getViteEnvVar('VITE_FIREBASE_AUTH_DOMAIN', 'gen-lang-client-0654978401.firebaseapp.com'),
  projectId: useFirebaseEmulators
    ? emulatorProjectId
    : (appletConfig as any)?.projectId ||
      getViteEnvVar('VITE_FIREBASE_PROJECT_ID', 'gen-lang-client-0654978401'),
  storageBucket: useFirebaseEmulators
    ? `${emulatorProjectId}.firebasestorage.app`
    : (appletConfig as any)?.storageBucket ||
      getViteEnvVar('VITE_FIREBASE_STORAGE_BUCKET', 'gen-lang-client-0654978401.firebasestorage.app'),
  messagingSenderId:
    (appletConfig as any)?.messagingSenderId ||
    getViteEnvVar('VITE_FIREBASE_MESSAGING_SENDER_ID', '246764611458'),
  appId:
    (appletConfig as any)?.appId ||
    getViteEnvVar('VITE_FIREBASE_APP_ID', '1:246764611458:web:0a0b8caabbf011afb0519b'),
  measurementId: (appletConfig as any)?.measurementId || getViteEnvVar('VITE_FIREBASE_MEASUREMENT_ID'),
};

// Initialize Firebase singleton
let firebaseApp: FirebaseApp;

if (!getApps().length) {
  try {
    firebaseApp = initializeApp(firebaseConfig);
  } catch (err) {
    console.error('Erreur d\'initialisation Firebase:', err);
    firebaseApp = initializeApp(firebaseConfig, 'LIVRALINK_APP');
  }
} else {
  firebaseApp = getApp();
}

export const app = firebaseApp;
export const auth: Auth = getAuth(app);

// Initialize Firestore.
// In emulator mode, always use the default database.
const firestoreDbId = useFirebaseEmulators
  ? undefined
  : (appletConfig as any)?.firestoreDatabaseId;

const targetDbId =
  firestoreDbId && firestoreDbId !== '(default)'
    ? firestoreDbId
    : undefined;

let firestoreDb: Firestore;

try {
  firestoreDb = initializeFirestore(
    app,
    {
      experimentalForceLongPolling: true,
      localCache: persistentLocalCache({
        tabManager: persistentMultipleTabManager(),
      }),
    },
    targetDbId
  );
} catch {
  try {
    firestoreDb = initializeFirestore(
      app,
      { experimentalForceLongPolling: true },
      targetDbId
    );
  } catch {
    firestoreDb = getFirestore(app, targetDbId);
  }
}

export const db: Firestore = firestoreDb;
export const storage: FirebaseStorage = getStorage(app);

// Connect all Firebase client services to local emulators.
// This must happen before application components make Firebase requests.
if (useFirebaseEmulators) {
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', {
    disableWarnings: true,
  });

  connectFirestoreEmulator(db, '127.0.0.1', 8080);
  connectStorageEmulator(storage, '127.0.0.1', 9199);

  console.info(
    `[FIREBASE-CLIENT] Émulateurs locaux actifs — projet ${emulatorProjectId}`
  );
} else {
  console.info('[FIREBASE-CLIENT] Configuration Firebase habituelle active.');
}

try {
  storage.maxUploadRetryTime = 30000;
  storage.maxOperationRetryTime = 30000;
} catch {}

// Validate Firestore connection asynchronously without blocking app render
async function testFirestoreConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.warn('Firestore operating in offline/resilient cache mode.');
    }
  }
}

if (shouldRunFirestoreStartupProbe()) {
  testFirestoreConnection();
}

// Helper to check if project credentials have been configured
export const isCustomFirebaseConfigured = (): boolean => {
  return Boolean(firebaseConfig.apiKey && firebaseConfig.projectId);
};
