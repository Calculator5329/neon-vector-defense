import assert from 'node:assert/strict';
import { register } from 'node:module';
import { before, beforeEach, describe, mock, test } from 'node:test';
import { Game } from '../../src/game/engine';
import { ALL_MAPS, DIFFICULTIES } from '../../src/game/maps';

// The client's posting paths against an in-memory Firebase (fakes/firebase.mjs). This
// file plays one browser tab; an answer another tab saves lands straight in the store.
register('./fakes/firebase-hooks.mjs', import.meta.url);

interface FakeFirebase {
  writes: { op: string; path?: string; data?: Record<string, unknown> }[];
  calls: { name: string; data: unknown }[];
  callableOptions: Record<string, { timeout?: number } | undefined>;
  commit: (sets: { path: string; data: Record<string, unknown> }[]) => Promise<void>;
  getDoc: (path: string) => Promise<unknown>;
  localDocs: Map<string, unknown>;
  call: (name: string, data: unknown) => Promise<{ data: unknown }>;
}

const store = new Map<string, string>();
let storageBlocked = false;
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (storageBlocked) throw new Error('QuotaExceededError');
      store.set(key, value);
    },
    removeItem: (key: string) => { store.delete(key); },
  },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });

const CONSENT_KEY = 'nvd-consent-v1';
const answer = (ageBand: 'adult' | 'under13', sell = 'ok') =>
  store.set(CONSENT_KEY, JSON.stringify({ ageBand, birthYear: 1990, birthMonth: 1, sell, gpc: false, ts: Date.now() }));
answer('adult');

const lb = await import('../../src/game/leaderboard');
const fake = (globalThis as typeof globalThis & { __firebaseFake: FakeFirebase }).__firebaseFake;

/** A run ID that writePolicy samples for analytics (unit hash under SAMPLE_RATE). */
const SAMPLED_RUN_ID = await (async () => {
  const { isSampledRun } = await import('../../src/game/writePolicy');
  for (let i = 0; i < 10_000; i++) {
    const id = `r_sampledrun${String(i).padStart(5, '0')}`;
    if (isSampledRun(id)) return id;
  }
  throw new Error('no sampled run id');
})();

const bundle = () => new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 7 }).buildRunUploadBundle('TEST CALLSIGN 01', 'unit');
const entry = { name: 'TEST CALLSIGN 01', cash: 100, kills: 10, wave: 3, freeplay: false, ts: 1 };

/** Firestore hands maps back with their keys sorted, at every depth. */
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortedKeys((value as Record<string, unknown>)[key])]));
  }
  return value;
}

// Signed in once, as an adult: from here only each post's own checks stand between a
// changed answer and a write.
before(async () => {
  const { ensureServerUid } = await import('../../src/game/anonAuth');
  assert.ok(await ensureServerUid());
});

beforeEach(() => {
  answer('adult');
  storageBlocked = false;
  fake.writes.length = 0;
  fake.calls.length = 0;
  fake.commit = async () => undefined;
  fake.getDoc = async () => null;
  fake.localDocs.clear();
  fake.call = async () => ({ data: { accepted: true } });
});

describe('a replay upload whose acknowledgement was lost', () => {
  test('counts as uploaded when the stored replay matches, though Firestore sorted its keys', async () => {
    const upload = bundle();
    let stored: unknown = null;
    fake.commit = async (sets) => {
      stored = sets.find((set) => set.path === `runs/${upload.run.runId}`)?.data ?? null;
      throw new Error('deadline-exceeded');
    };
    fake.getDoc = async (path) => path === `runs/${upload.run.runId}` ? sortedKeys(stored) : null;
    const result = await lb.submitRunReplay(upload);
    assert.equal(result.ok, true, 'RETRY must not fail for good on a replay the server already holds');
    assert.equal(result.runId, upload.run.runId);
  });

  test('does not count as uploaded when only this browser holds the write, still queued', async () => {
    const upload = bundle();
    fake.commit = async () => { throw new Error('deadline-exceeded'); };
    assert.equal((await lb.submitRunReplay(upload)).ok, false, 'the server has no replay, so RETRY must stay offered');
    assert.ok(fake.localDocs.has(`runs/${upload.run.runId}`), 'the queued write sat in the local cache');
  });

  test('a retry sends the same replay token when this browser cannot save it', async () => {
    storageBlocked = true;
    const upload = bundle();
    const hashes: unknown[] = [];
    fake.commit = async (sets) => {
      hashes.push(sets.find((set) => set.path === `runs/${upload.run.runId}`)?.data?.replayTokenHash);
      throw new Error('unavailable');
    };
    assert.equal((await lb.submitRunReplay(upload)).ok, false);
    assert.equal((await lb.submitRunReplay(upload)).ok, false);
    assert.equal(hashes.length, 2);
    assert.equal(hashes[0], hashes[1], 'the retry must carry the token the first attempt sent');
  });
});

describe('an under-13 answer saved in another tab while a post is on its way', () => {
  // Each post passes its first consent check, then the answer changes before it writes.
  const posts: [string, () => Promise<unknown>][] = [
    ['submitRunReplay', () => lb.submitRunReplay(bundle())],
    ['submitScore', () => lb.submitScore('orbital_easy', entry)],
    ['submitDailyScore', () => lb.submitDailyScore('daily-2026-12-15', entry)],
    ['submitWeeklyScore', () => lb.submitWeeklyScore('weekly-2026-W51', entry)],
    ['submitGauntletScore', () => lb.submitGauntletScore('weekly-2026-W51', entry)],
    ['submitGauntletProtocolScore', () => lb.submitGauntletProtocolScore('weekly-2026-W51', entry, ['r_protocolleg0001'])],
    ['submitFeedback', () => lb.submitFeedback('hello', 'menu')],
  ];
  for (const [name, post] of posts) {
    test(`${name} sends nothing`, async () => {
      const sent = post();
      answer('under13');
      await sent;
      assert.deepEqual(fake.writes, [], 'no Firestore write');
      assert.deepEqual(fake.calls.map((call) => call.name), [], 'no callable');
    });
  }

  test('the analytics writes send nothing after an opt-out', async () => {
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 7 });
    const sent = [
      lb.submitRunAnalytics({ ...game.buildRunAnalyticsDoc('TEST CALLSIGN 01', 'local', 'unit'), runId: SAMPLED_RUN_ID }),
      lb.submitRunCheckpoint({ ...game.buildRunCheckpointDoc('TEST CALLSIGN 01', 'local', 'unit', 0, 'bank'), runId: SAMPLED_RUN_ID }),
    ];
    lb.logTelemetry({ kind: 'run', map: 'orbital', diff: 'easy', wave: 1, kills: 1, cash: 1, won: false, freeplay: false, durationS: 1 });
    answer('adult', 'optout');
    await Promise.all(sent);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(fake.writes, []);
  });
});

describe('the admin re-verify', () => {
  test('waits as long as a score verification', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      fake.call = (name) => new Promise((resolve) => setTimeout(() => resolve({ data: { runId: 'r_verifyrun0001', verdict: 'verified' } }), 120_000));
      const verdict = lb.verifyRun('r_verifyrun0001');
      // let the call reach the fake before moving the clock
      for (let i = 0; i < 5; i++) await Promise.resolve();
      mock.timers.tick(120_000);
      assert.equal((await verdict).verdict, 'verified', 'a 2 minute re-simulation is not a timeout');
      assert.equal(fake.callableOptions.verifyRun?.timeout, 310_000, 'the callable itself waits as long');
    } finally {
      mock.timers.reset();
    }
  });

  test("keeps every row's outcome and the count written, a deleted player's row included", async () => {
    const rows = [
      { board: 'boards/alpha_easy', verdict: 'verified' },
      { board: 'weeklyBoards/weekly-2026-w50', verdict: 'divergent', reason: 'weekly-is-freeplay' },
      { board: 'dailyBoards/daily-2026-12-15', verdict: 'unverifiable', reason: 'player-deleted' },
    ];
    fake.call = async () => ({ data: { runId: 'r_verifyrun0002', verdict: 'divergent', reason: 'weekly-is-freeplay', rowsUpdated: 2, rows } });
    const answer = await lb.verifyRun('r_verifyrun0002');
    assert.deepEqual(answer.rows, rows);
    assert.equal(answer.rowsUpdated, 2);
  });
});
