import assert from 'node:assert/strict';
import { register } from 'node:module';
import { beforeEach, describe, test } from 'node:test';

// Anonymous sign-in against an in-memory Firebase (fakes/firebase.mjs), in one tab of a
// browser whose other tab can answer the age question while the sign-in is under way.
// The fake keeps its session across a page load, played here by a fresh import.
register('./fakes/firebase-hooks.mjs', import.meta.url);

interface FakeUser { uid: string; getIdToken: () => Promise<string>; delete: () => Promise<void> }
interface FakeFirebase {
  calls: { name: string; data: unknown }[];
  restoredUser: FakeUser | null;
  authStarted: boolean;
  restoreError: Error | null;
  deletedUsers: string[];
  onRestore: () => void;
  signIn: () => Promise<{ user: { uid: string } }>;
  call: (name: string, data: unknown) => Promise<{ data: unknown }>;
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

let loads = 0;
/** A fresh page: the client's auth and posting modules, with nothing kept in memory. */
async function pageLoad() {
  loads++;
  const auth: typeof import('../../src/game/anonAuth') = await import(`../../src/game/anonAuth.ts?load=${loads}`);
  return auth;
}

await pageLoad(); // loads the fake
const fake = (globalThis as typeof globalThis & { __firebaseFake: FakeFirebase }).__firebaseFake;
// The SDK keeps its saved sign-in store in IndexedDB once it has run. Some browsers
// cannot list their databases.
let listDatabases = true;
Object.defineProperty(globalThis, 'indexedDB', {
  configurable: true,
  value: {
    databases: async () => {
      if (!listDatabases) throw new Error('not supported');
      return fake.authStarted ? [{ name: 'firebaseLocalStorageDb' }] : [];
    },
  },
});

/** A session saved by an earlier page, with a token refresh that is counted. */
function savedSession(uid: string) {
  const user = {
    uid,
    refreshes: 0,
    getIdToken: async () => { user.refreshes++; return `token-${uid}`; },
    delete: async () => { fake.deletedUsers.push(uid); },
  };
  fake.restoredUser = user;
  fake.authStarted = true;
  return user;
}

beforeEach(() => {
  answer('adult');
  store.delete('nvd-server-uid-v1');
  fake.restoredUser = null;
  fake.authStarted = false;
  fake.restoreError = null;
  listDatabases = true;
  fake.deletedUsers.length = 0;
  fake.calls.length = 0;
  fake.onRestore = () => undefined;
  fake.signIn = async () => ({ user: { uid: 'minteduid0001' } });
  fake.call = async () => ({ data: { ok: true } });
});

describe('an under-13 answer saved while signing in', () => {
  test('a new account made meanwhile is discarded: no uid returned, kept or saved for the next load', async () => {
    const auth = await pageLoad();
    fake.signIn = async () => {
      answer('under13');
      return { user: { uid: 'minteduid0001' } };
    };
    assert.equal(await auth.ensureServerUid(), null);
    assert.equal(auth.cachedServerUid(), null);
    assert.equal(store.has('nvd-server-uid-v1'), false);
    assert.deepEqual(fake.deletedUsers, ['minteduid0001'], 'the account is deleted again');
    answer('adult');
    assert.equal(await (await pageLoad()).savedServerUid(), null, 'the next page load finds no session');
  });

  test('during the restore, stops before a token refresh or a new account', async () => {
    const saved = savedSession('saveduid00001');
    let signIns = 0;
    fake.signIn = async () => { signIns++; return { user: { uid: 'minteduid0002' } }; };
    fake.onRestore = () => answer('under13');
    const auth = await pageLoad();
    assert.equal(await auth.ensureServerUid(), null);
    assert.equal(saved.refreshes, 0, 'no token is fetched for a player who may not post');
    assert.equal(signIns, 0);
    assert.equal(auth.cachedServerUid(), null);
  });

  test('an existing session whose token could not refresh is never deleted', async () => {
    const saved = savedSession('saveduid00003');
    saved.getIdToken = async () => { throw new Error('offline'); };
    fake.signIn = async () => {
      answer('under13');
      return { user: { uid: 'minteduid0004' } };
    };
    assert.equal(await (await pageLoad()).ensureServerUid(), null);
    assert.deepEqual(fake.deletedUsers, [], 'only an account this sign-in made may be deleted');
    assert.equal(fake.restoredUser, saved, 'the session stays for the privacy delete');
  });

  test('during the restore of no session, makes no account', async () => {
    let signIns = 0;
    fake.signIn = async () => { signIns++; return { user: { uid: 'minteduid0003' } }; };
    fake.onRestore = () => answer('under13');
    assert.equal(await (await pageLoad()).ensureServerUid(), null);
    assert.equal(signIns, 0);
  });
});

describe("the privacy page's delete", () => {
  test('erases the server records of a saved session whose uid was never cached', async () => {
    savedSession('saveduid00002');
    const auth = await pageLoad();
    const lb: typeof import('../../src/game/leaderboard') = await import(`../../src/game/leaderboard.ts?load=${loads}`);
    assert.equal(auth.cachedServerUid(), null);
    assert.equal(await lb.deleteMyServerData(), true);
    assert.deepEqual(fake.calls.map((c) => c.name), ['deleteMyData']);
    assert.equal(await auth.savedServerUid(), 'saveduid00002', 'the delete button finds the session');
  });

  test('never starts the auth SDK on a device with no saved sign-in', async () => {
    const auth = await pageLoad();
    assert.equal(await auth.savedServerUid(), null);
    assert.equal(await auth.serverUidToDelete(), null);
    assert.equal(fake.authStarted, false);
  });

  test('asks the auth SDK when the browser cannot say whether a session is saved', async () => {
    savedSession('saveduid00004');
    listDatabases = false;
    const auth = await pageLoad();
    assert.equal(await auth.serverUidToDelete(), 'saveduid00004');
    await auth.forgetServerSession();
    assert.equal(fake.restoredUser, null, 'the session is signed out too');
  });

  test('a session that cannot be read is an error, not "never signed in"', async () => {
    savedSession('saveduid00005');
    fake.restoreError = new Error('storage failed');
    await assert.rejects((await pageLoad()).serverUidToDelete());
  });
});
