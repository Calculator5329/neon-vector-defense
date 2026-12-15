// In-memory stand-in for the Firebase SDK (app, app-check, auth, firestore, functions),
// loaded through firebase-hooks.mjs. A test drives it through globalThis.__firebaseFake:
// `writes` and `calls` record what was sent; `signIn`, `restoredUser`, `commit`,
// `getDoc` and `call` decide the answers.
const fake = globalThis.__firebaseFake ??= {
  writes: [],
  calls: [],
  callableOptions: {},
  restoredUser: null,
  signIn: async () => ({ user: { uid: 'fakeuid0001' } }),
  commit: async () => undefined,
  getDoc: async () => null,
  call: async () => ({ data: { accepted: true } }),
};

// app + app-check
export function initializeApp() { return {}; }
export function initializeAppCheck() { return {}; }
export class ReCaptchaEnterpriseProvider {}

// auth
export function getAuth() { return {}; }
export function onAuthStateChanged(_auth, next) {
  queueMicrotask(() => next(fake.restoredUser));
  return () => {};
}
export function signInAnonymously() { return fake.signIn(); }
export async function signOut() { fake.writes.push({ op: 'signOut' }); }

// firestore
export function getFirestore() { return {}; }
export function doc(_db, ...path) { return { path: path.join('/') }; }
export function collection(_db, ...path) { return { path: path.join('/') }; }
export function serverTimestamp() { return 'server-timestamp'; }
export const Timestamp = { fromMillis: (ms) => ({ ms }) };
export function writeBatch() {
  const sets = [];
  return {
    set: (ref, data) => { sets.push({ path: ref.path, data }); },
    commit: async () => {
      await fake.commit(sets);
      for (const set of sets) fake.writes.push({ op: 'set', ...set });
    },
  };
}
export async function setDoc(ref, data) { fake.writes.push({ op: 'set', path: ref.path, data }); }
export async function addDoc(ref, data) { fake.writes.push({ op: 'add', path: ref.path, data }); }
export async function getDoc(ref) {
  const data = await fake.getDoc(ref.path);
  return { exists: () => data != null, data: () => data };
}

// functions
export function getFunctions() { return {}; }
export function httpsCallable(_functions, name, options) {
  fake.callableOptions[name] = options;
  return (data) => {
    fake.calls.push({ name, data });
    return fake.call(name, data);
  };
}
