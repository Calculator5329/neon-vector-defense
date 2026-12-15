// Cosmetic-only server entitlement cache: reads grants an earlier version of the game
// recorded on the server. Cosmetics are now bought locally (meta.buyCosmetic); this
// module never buys. Never imported by simulation, score, replay, tower, or bot paths.
import { cachedServerUid, restoredServerUid } from './anonAuth';
import { canSubmitScore } from './consent';
import { firestore } from './firestoreLazy';

import { DEMO_MODE } from '../appShared';

const CACHE_PREFIX = 'nvd-entitlements-v1:';

export interface EntitlementSnapshot {
  cosmeticIds: string[];
  salvageBalance: number;
  source: 'none' | 'local-cache' | 'server';
}

type Listener = () => void;
const listeners = new Set<Listener>();
let snapshot: EntitlementSnapshot = { cosmeticIds: [], salvageBalance: 0, source: 'none' };
let loadPromise: Promise<EntitlementSnapshot> | null = null;

function emit(): void {
  listeners.forEach((listener) => listener());
}

function safeSnapshot(raw: unknown, source: EntitlementSnapshot['source']): EntitlementSnapshot {
  const data = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const ids = Array.isArray(data.cosmeticIds) ? data.cosmeticIds : [];
  return {
    cosmeticIds: [...new Set(ids.filter((id): id is string => typeof id === 'string' && id.length <= 80))].slice(0, 200),
    salvageBalance: typeof data.salvageBalance === 'number' && Number.isSafeInteger(data.salvageBalance) && data.salvageBalance >= 0
      ? data.salvageBalance
      : 0,
    source,
  };
}

function readLocal(uid: string): EntitlementSnapshot | null {
  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${uid}`);
    return raw ? safeSnapshot(JSON.parse(raw), 'local-cache') : null;
  } catch {
    return null;
  }
}

function storeLocal(uid: string, value: EntitlementSnapshot): void {
  try {
    localStorage.setItem(`${CACHE_PREFIX}${uid}`, JSON.stringify({
      cosmeticIds: value.cosmeticIds,
      salvageBalance: value.salvageBalance,
    }));
  } catch {
    // Anonymous/private browsing may deny storage; the in-memory cache remains usable.
  }
}

function replace(value: EntitlementSnapshot): EntitlementSnapshot {
  snapshot = value;
  emit();
  return value;
}

export function entitlementSnapshot(): EntitlementSnapshot {
  return snapshot;
}

export function subscribeEntitlements(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** True when the server recorded this cosmetic for the signed-in player. */
export function ownsEntitlement(cosmeticId: string): boolean {
  return snapshot.cosmeticIds.includes(cosmeticId);
}

/** Server grants belong to an anonymous Firebase account, so under-13 and unanswered
 *  players never load them, and a player who never signed in has none to load. */
function mayUseServerEntitlements(): boolean {
  return canSubmitScore() && cachedServerUid() !== null;
}

/** Loads the signed-in player's server grants. Uses the session already on this device
 *  and never signs in, so opening a menu creates no account. */
export function loadEntitlements(): Promise<EntitlementSnapshot> {
  if (DEMO_MODE || !mayUseServerEntitlements()) return Promise.resolve(snapshot);
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    const uid = await restoredServerUid();
    if (!uid || !mayUseServerEntitlements()) return snapshot;
    const local = readLocal(uid);
    if (local) replace(local);
    try {
      const { fs, db } = await firestore();
      const server = await fs.getDoc(fs.doc(db, 'entitlements', uid));
      const value = safeSnapshot(server.exists() ? server.data() : {}, 'server');
      storeLocal(uid, value);
      return replace(value);
    } catch {
      return snapshot;
    }
  })().finally(() => { loadPromise = null; });
  return loadPromise;
}
