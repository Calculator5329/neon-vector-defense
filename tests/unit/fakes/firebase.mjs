// In-memory stand-in for the Firebase SDK (app, app-check, auth, firestore, functions),
// loaded through firebase-hooks.mjs. A test drives it through globalThis.__firebaseFake:
// `writes` and `calls` record what was sent; `signIn`, `restoredUser`, `commit`,
// `getDoc` and `call` decide the answers.
//
// Auth keeps its session the way the browser's saved sign-in store does, across a page
// load (a fresh import of the module under test): a sign-in saves the new user as
// `restoredUser`, a sign-out or account delete clears it, and `authStarted` turns true
// once the SDK is used (the real one creates its store then). `onRestore` runs while a
// restore is under way. Firestore keeps the docs a batch tried to write in `localDocs`,
// as its local cache does with a write still queued: `getDoc` reads that cache first,
// `getDocFromServer` asks only the server (`getDoc` answers for it).
const fake = globalThis.__firebaseFake ??= {
  writes: [],
  calls: [],
  callableOptions: {},
  restoredUser: null,
  authStarted: false,
  deletedUsers: [],
  onRestore: () => undefined,
  signIn: async () => ({ user: { uid: 'fakeuid0001' } }),
  localDocs: new Map(),
  commit: async () => undefined,
  getDoc: async () => null,
  call: async () => ({ data: { accepted: true } }),
};

/** A signed-in user as the SDK hands it out: a live token, and delete() for the account. */
function sessionUser(uid) {
  return {
    uid,
    getIdToken: async () => `token-${uid}`,
    delete: async () => {
      fake.deletedUsers.push(uid);
      if (fake.restoredUser?.uid === uid) fake.restoredUser = null;
    },
  };
}

// app + app-check
export function initializeApp() { return {}; }
export function initializeAppCheck() { return {}; }
export class ReCaptchaEnterpriseProvider {}

// auth
export function getAuth() {
  fake.authStarted = true;
  return {};
}
export function onAuthStateChanged(_auth, next) {
  fake.authStarted = true;
  queueMicrotask(() => {
    fake.onRestore();
    next(fake.restoredUser);
  });
  return () => {};
}
export async function signInAnonymously() {
  const { user } = await fake.signIn();
  fake.restoredUser = sessionUser(user.uid);
  return { user: fake.restoredUser };
}
export async function signOut() {
  fake.restoredUser = null;
  fake.writes.push({ op: 'signOut' });
}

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
      for (const set of sets) fake.localDocs.set(set.path, set.data);
      await fake.commit(sets);
      for (const set of sets) fake.writes.push({ op: 'set', ...set });
    },
  };
}
export async function setDoc(ref, data) { fake.writes.push({ op: 'set', path: ref.path, data }); }
export async function addDoc(ref, data) { fake.writes.push({ op: 'add', path: ref.path, data }); }
function snapshot(data) {
  return { exists: () => data != null, data: () => data };
}
export async function getDoc(ref) {
  return snapshot(fake.localDocs.get(ref.path) ?? await fake.getDoc(ref.path));
}
export async function getDocFromServer(ref) {
  return snapshot(await fake.getDoc(ref.path));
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
