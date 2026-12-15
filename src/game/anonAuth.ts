// Anonymous Firebase Auth on the PLAYER path. firestore.rules requires
// request.auth on every player write, so writes must be preceded by a
// signed-in session. firebase/auth is imported DYNAMICALLY so it stays out of
// the eager player bundle (see vite.config.ts) — sign-in happens lazily right
// before the first server write, never at boot.
//
// Requires the Anonymous provider to be enabled in the Firebase console
// (Authentication -> Sign-in method -> Anonymous), or every player write fails.
import { app } from './firebaseClient';
import { canSubmitScore } from './consent';
import type { User } from 'firebase/auth';

const CACHED_UID_KEY = 'nvd-server-uid-v1';

let signInPromise: Promise<string | null> | null = null;
let knownUid: string | null = null;

// Stored as JSON so the /privacy export (which JSON.parses each key) includes it.
function readCachedUid(): string | null {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(CACHED_UID_KEY) ?? 'null');
    return typeof parsed === 'string' && parsed ? parsed : null;
  } catch {
    return null;
  }
}

function writeCachedUid(uid: string): void {
  try {
    localStorage.setItem(CACHED_UID_KEY, JSON.stringify(uid));
  } catch {
    // private-mode storage failures must never block a write path
  }
}

/**
 * Last known server uid, synchronously. Used for UI concerns like leaderboard
 * "me" highlighting; it is populated after the first successful sign-in and
 * cached across sessions. Never trusted server-side.
 */
export function cachedServerUid(): string | null {
  if (knownUid) return knownUid;
  knownUid = readCachedUid();
  return knownUid;
}

/** The user the auth SDK restores from this device, or null. Rejects when it cannot tell. */
async function restoreUser(): Promise<User | null> {
  const { getAuth, onAuthStateChanged } = await import('firebase/auth');
  return new Promise<User | null>((resolve, reject) => {
    const unsub = onAuthStateChanged(getAuth(app), (user) => {
      unsub();
      resolve(user);
    }, (error) => {
      unsub();
      reject(error);
    });
  });
}

/**
 * The uid of the session persisted on this device, or null, never signing in. The
 * privacy screen's server delete uses it: it must act for the existing player, and
 * minting a fresh one would erase an empty account instead.
 */
export async function restoredServerUid(): Promise<string | null> {
  try {
    return (await restoreUser())?.uid ?? null;
  } catch (error) {
    console.warn('Anonymous session restore failed', error);
    return null;
  }
}

/** Whether this device holds the auth SDK's saved sign-in store, checked without
 *  loading the SDK (loading it creates that store). Null when the browser cannot list
 *  its databases. */
async function hasSavedAuthData(): Promise<boolean | null> {
  try {
    const dbs = typeof indexedDB !== 'undefined' && indexedDB.databases ? await indexedDB.databases() : null;
    return dbs ? dbs.some((db) => db.name === 'firebaseLocalStorageDb') : null;
  } catch {
    return null;
  }
}

/** The uid of the session saved on this device, or null, for showing the player ID when
 *  none is cached. Never signs in, and loads the auth SDK only when saved sign-in data
 *  is known to exist. */
export async function savedServerUid(): Promise<string | null> {
  return (await hasSavedAuthData()) ? restoredServerUid() : null;
}

/** The player the privacy screen's delete acts for, or null when this device never
 *  signed in. Unlike savedServerUid it asks the auth SDK when the browser cannot say
 *  whether a session is saved, and rejects when the SDK cannot tell either, so records
 *  on the server are never passed over in silence. */
export async function serverUidToDelete(): Promise<string | null> {
  const cached = cachedServerUid();
  if (cached) return cached;
  return (await hasSavedAuthData()) === false ? null : (await restoreUser())?.uid ?? null;
}

/** Give up on this sign-in: return null and let the next write try again. */
function dropSignIn(): null {
  signInPromise = null;
  return null;
}

/**
 * Resolve the authenticated anonymous uid, signing in if needed.
 * Waits for auth-state restore before deciding to sign in — calling
 * signInAnonymously before restore completes would mint a NEW anonymous
 * user every session instead of reusing the persisted one.
 * Returns null (and allows a later retry) when auth is unavailable, or when the age
 * answer, which another tab can change during the sign-in, no longer allows posting.
 * The answer is checked after every wait; an account made while it changed is
 * deleted again, so nothing of it stays on the device. A session that was already
 * there is never deleted: the privacy screen needs it to erase its records.
 */
export function ensureServerUid(): Promise<string | null> {
  if (!signInPromise) {
    signInPromise = (async () => {
      try {
        const { getAdditionalUserInfo, getAuth, signInAnonymously, signOut } = await import('firebase/auth');
        const auth = getAuth(app);
        let user = await restoreUser();
        if (!canSubmitScore()) return dropSignIn();
        // A persisted anonymous session can outlive its account — the user is
        // deleted or expires server-side, but onAuthStateChanged still restores
        // the cached user object. Firestore then can't refresh a valid ID token,
        // so request.auth is empty and EVERY uid-bound write (replayStreams,
        // replayOwners, runAnalytics) is rejected with permission-denied even
        // though the rules are correct. Force a token refresh to prove the
        // session is live; if it fails, discard it and mint a fresh anonymous
        // user so the client self-heals on the next load instead of getting
        // permanently stuck unable to save.
        if (user) {
          try {
            await user.getIdToken(true);
          } catch {
            user = null;
          }
        }
        if (!canSubmitScore()) return dropSignIn();
        if (!user) {
          // Returns the session already on this device when the SDK still holds one.
          const credential = await signInAnonymously(auth);
          const created = credential.user;
          if (!canSubmitScore()) {
            if (getAdditionalUserInfo(credential)?.isNewUser !== true) return dropSignIn();
            try {
              await created.delete();
            } catch (error) {
              console.warn('Discarding the new anonymous account failed', error);
              await signOut(auth).catch(() => undefined);
            }
            return dropSignIn();
          }
          user = created;
        }
        knownUid = user.uid;
        writeCachedUid(user.uid);
        return user.uid;
      } catch (error) {
        console.warn('Anonymous sign-in failed', error);
        return dropSignIn(); // allow the next write attempt to retry
      }
    })();
  }
  return signInPromise;
}

/**
 * Forget the anonymous session persisted on this device (the privacy screen's
 * delete). The privacy screen first erases the server records with
 * deleteMyServerData; on its own this leaves the account and its records. The auth
 * SDK is not loaded when its IndexedDB store is known to be missing, so a player who
 * never signed in gets no new storage from the delete itself.
 */
export async function forgetServerSession(): Promise<void> {
  const hasSession = (await hasSavedAuthData()) !== false;
  knownUid = null;
  signInPromise = null;
  try { localStorage.removeItem(CACHED_UID_KEY); } catch { /* storage blocked */ }
  try {
    if (!hasSession) return;
    const { getAuth, signOut } = await import('firebase/auth');
    await signOut(getAuth(app));
  } catch (error) {
    console.warn('Anonymous sign-out failed', error);
  }
}
