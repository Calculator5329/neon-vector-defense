import assert from 'node:assert/strict';
import { register } from 'node:module';
import { describe, test } from 'node:test';

// Anonymous sign-in against an in-memory Firebase (fakes/firebase.mjs), in one tab of a
// browser whose other tab can answer the age question while the sign-in is under way.
register('./fakes/firebase-hooks.mjs', import.meta.url);

interface FakeFirebase {
  signIn: () => Promise<{ user: { uid: string } }>;
}

const store = new Map<string, string>();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });

const answer = (ageBand: 'adult' | 'under13') =>
  store.set('nvd-consent-v1', JSON.stringify({ ageBand, birthYear: 1990, birthMonth: 1, sell: 'ok', gpc: false, ts: Date.now() }));
answer('adult');

const auth = await import('../../src/game/anonAuth');
const fake = (globalThis as typeof globalThis & { __firebaseFake: FakeFirebase }).__firebaseFake;

describe('a sign-in that finishes after an under-13 answer', () => {
  test('is discarded: no uid returned or kept', async () => {
    fake.signIn = async () => {
      answer('under13');
      return { user: { uid: 'minteduid0001' } };
    };
    assert.equal(await auth.ensureServerUid(), null);
    assert.equal(auth.cachedServerUid(), null);
    assert.equal(store.has('nvd-server-uid-v1'), false);
  });
});
