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

/** The user the auth SDK restores from this device, or null. */
async function restoreUser(): Promise<User | null> {
  const { getAuth, onAuthStateChanged } = await import('firebase/auth');
  return new Promise<User | null>((resolve) => {
    const unsub = onAuthStateChanged(getAuth(app), (user) => {
      unsub();
      resolve(user);
    }, () => {
      unsub();
      resolve(null);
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

/**
 * Resolve the authenticated anonymous uid, signing in if needed.
 * Waits for auth-state restore before deciding to sign in — calling
 * signInAnonymously before restore completes would mint a NEW anonymous
 * user every session instead of reusing the persisted one.
 * Returns null (and allows a later retry) when auth is unavailable, or when the age
 * answer, which another tab can change during the sign-in, no longer allows posting:
 * that result is then neither returned nor kept.
 */
export function ensureServerUid(): Promise<string | null> {
  if (!signInPromise) {
    signInPromise = (async () => {
      try {
        const { getAuth, signInAnonymously } = await import('firebase/auth');
        const auth = getAuth(app);
        const restored = await restoreUser();
        // A persisted anonymous session can outlive its account — the user is
        // deleted or expires server-side, but onAuthStateChanged still restores
        // the cached user object. Firestore then can't refresh a valid ID token,
        // so request.auth is empty and EVERY uid-bound write (replayStreams,
        // replayOwners, runAnalytics) is rejected with permission-denied even
        // though the rules are correct. Force a token refresh to prove the
        // session is live; if it fails, discard it and mint a fresh anonymous
        // user so the client self-heals on the next load instead of getting
        // permanently stuck unable to save.
        let user = restored;
        if (user) {
          try {
            await user.getIdToken(true);
          } catch {
            user = null;
          }
        }
        const uid = user?.uid ?? (await signInAnonymously(auth)).user.uid;
        if (!canSubmitScore()) {
          signInPromise = null;
          return null;
        }
        knownUid = uid;
        writeCachedUid(uid);
        return uid;
      } catch (error) {
        console.warn('Anonymous sign-in failed', error);
        signInPromise = null; // allow the next write attempt to retry
        return null;
      }
    })();
  }
  return signInPromise;
}

/**
 * Forget the anonymous session persisted on this device (the privacy screen's
 * delete). The privacy screen first erases the server records with
 * deleteMyServerData; on its own this leaves the account and its records. The auth
 * SDK is loaded only when its IndexedDB store exists, so a player who never
 * signed in gets no new storage from the delete itself.
 */
export async function forgetServerSession(): Promise<void> {
  const hadUid = readCachedUid() !== null;
  knownUid = null;
  signInPromise = null;
  try { localStorage.removeItem(CACHED_UID_KEY); } catch { /* storage blocked */ }
  try {
    const dbs = typeof indexedDB !== 'undefined' && indexedDB.databases ? await indexedDB.databases() : null;
    const hasSession = dbs ? dbs.some((db) => db.name === 'firebaseLocalStorageDb') : hadUid;
    if (!hasSession) return;
    const { getAuth, signOut } = await import('firebase/auth');
    await signOut(getAuth(app));
  } catch (error) {
    console.warn('Anonymous sign-out failed', error);
  }
}
