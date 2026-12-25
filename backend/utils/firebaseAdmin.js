import { initializeApp, getApps, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getStorage } from 'firebase-admin/storage';
import path from 'path';
import { loadEnvFiles } from './loadEnv.js';

// Same file dotenv.config() reads by default; skipped under a test runner.
loadEnvFiles([path.resolve(process.cwd(), '.env')]);

let serviceAccount;
try {
  const jsonStr = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!jsonStr) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is not set in .env');
  }
  serviceAccount = JSON.parse(jsonStr);
} catch (error) {
  console.error('[Firebase Admin] Error reading service account JSON:', error.message);
}

let app;
if (serviceAccount && getApps().length === 0) {
  try {
    app = initializeApp({
      credential: cert(serviceAccount)
    });
    console.log('[Firebase Admin] Initialized successfully.');
  } catch (initErr) {
    console.error('[Firebase Admin] Initialization error:', initErr.message);
  }
} else if (getApps().length > 0) {
  app = getApps()[0];
}

export const auth = app
  ? getAuth(app)
  : {
      verifyIdToken: async () => {
        throw new Error('Firebase Admin is not configured (missing FIREBASE_SERVICE_ACCOUNT_JSON)');
      },
      createCustomToken: async () => {
        throw new Error('Firebase Admin is not configured (missing FIREBASE_SERVICE_ACCOUNT_JSON)');
      },
      getUser: async () => {
        throw new Error('Firebase Admin is not configured (missing FIREBASE_SERVICE_ACCOUNT_JSON)');
      },
      setCustomUserClaims: async () => {
        throw new Error('Firebase Admin is not configured (missing FIREBASE_SERVICE_ACCOUNT_JSON)');
      },
    };


/**
 * The bare bucket name from FIREBASE_STORAGE. Throws unless it is set and
 * belongs to the service account's own project, so storage never falls back to
 * a default or look-alike bucket.
 */
export function storageBucketName(env = process.env, projectId = serviceAccount?.project_id) {
  const name = String(env.FIREBASE_STORAGE || '').trim();
  let problem = null;
  if (!name) problem = 'FIREBASE_STORAGE is not set';
  else if (name.includes('/')) problem = 'FIREBASE_STORAGE must be the bare bucket name, without gs:// or a path';
  else if (![`${projectId}.firebasestorage.app`, `${projectId}.appspot.com`].includes(name)) {
    problem = 'FIREBASE_STORAGE does not belong to the service account project';
  }
  if (problem) throw Object.assign(new Error(problem), { code: 'STORAGE_NOT_CONFIGURED' });
  return name;
}

/** The private application bucket on the already-initialized Admin app. */
export function getStorageBucket() {
  if (!app) throw Object.assign(new Error('Firebase Admin is not configured'), { code: 'STORAGE_NOT_CONFIGURED' });
  return getStorage(app).bucket(storageBucketName());
}
