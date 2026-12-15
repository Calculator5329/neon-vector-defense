import { readFileSync } from 'node:fs';
import { after, before, beforeEach, describe, test } from 'node:test';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  serverTimestamp,
  setDoc,
  updateDoc,
  writeBatch,
} from 'firebase/firestore';

let testEnv: RulesTestEnvironment;

const runId = 'r_rulesTest123';
const adminToken = { email: '5329548871.eg@gmail.com', email_verified: true };
const validSummary = {
  callsign: 'RULES',
  map: 'orbital',
  mapName: 'Orbital Relay',
  diff: 'easy',
  diffName: 'Recruit',
  freeplay: false,
  outcome: 'abandoned',
  phase: 'gameover',
  wave: 1,
  kills: 1,
  credits: 1,
  cashEarned: 1,
  leaks: 0,
  coresLeft: 99,
  durationS: 10,
};
const validActions = { codec: 'r3', count: 1, towerIds: ['pulse'], data: '1234' };
const validSetup = {
  map: 'orbital',
  mapName: 'Orbital Relay',
  mapHash: '1234abcd',
  diff: 'easy',
  diffName: 'Recruit',
  seed: 1234,
  startingCash: 500,
  startingLives: 20,
  availableTowerIds: ['pulse'],
  balanceVersion: 'test',
  replayEngine: 2,
};
const validTwist = {
  id: 'rushHour',
  name: 'Rush Hour',
  short: 'RUSH',
  desc: 'Wave spacing is compressed by 40%.',
  waveGapMultiplier: 0.6,
};
const validWeeklyChallenge = {
  id: 'weekly-2026-W27',
  dateKey: '2026-W27',
  weekKey: 'weekly-2026-W27',
  mapId: 'orbital',
  diffId: 'normal',
  title: 'Weekly Mutation 2026-W27',
  arsenal: {
    id: 'noSupport',
    name: 'No Support',
    short: 'NO SUP',
    desc: 'Support towers are banned.',
    bannedStyle: 'support',
  },
  twist: validTwist,
  twistIds: ['fogProtocol', 'rushHour', 'glassCannon'],
  twists: [
    { id: 'fogProtocol', name: 'Fog Protocol', short: 'FOG', desc: 'Permanent sensor blackout.', sensorBlackout: true },
    validTwist,
    { id: 'glassCannon', name: 'Glass Cannon', short: 'GLASS', desc: 'More damage, fewer cores.', towerDamageMultiplier: 1.3, startingLivesMultiplier: 0.6 },
  ],
  boon: {
    id: 'doublePickups',
    name: 'Double Drops',
    short: 'DROPS',
    desc: 'Combat pickups drop twice as often.',
    pickupDropMultiplier: 2,
  },
  rules: ['a', 'b', 'c', 'd', 'e', 'f'],
};
const validGauntlet = {
  week: 'weekly-2026-W27',
  runId,
  callsign: 'ETHAN',
  map: 'orbital',
  diff: 'normal',
  seed: 123,
  wave: 60,
  kills: 6000,
};
const validGauntletProtocol = {
  week: 'weekly-2026-W27',
  gauntletRunId: 'gp_rules_12345678',
  leg: 1,
  route: ['orbital', 'reactor', 'hyperlane'],
  startingCredits: 900,
  startingCores: 150,
  relicIds: [],
};

const validRun = {
  schemaVersion: 3,
  runId,
  replayTokenHash: 'a'.repeat(64),
  createdAt: 1,
  endedAt: 2,
  build: 'test',
  chunkCount: 0,
  eventCount: 1,
  manifest: {
    chunkEventCounts: [],
    actionHash: '1234abcd',
    complete: true,
  },
  summary: validSummary,
  setup: validSetup,
  actions: validActions,
  final: {},
};

function validAnalytics(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    runId,
    uid: playerUid,
    createdAt: 1,
    endedAt: 2,
    build: 'test',
    summary: validSummary,
    onboarding: {},
    abandonment: {},
    difficulty: {},
    economy: {},
    menu: {},
    controls: {},
    combat: {},
    placement: {},
    assistance: {},
    freeplay: {},
    towerInterest: {},
    progression: {},
    leaderboard: {},
    attention: {},
    performance: {},
    ...overrides,
  };
}

function validReplayStreamParent(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    uid: playerUid,
    runId,
    build: 'test',
    updatedAt: 1,
    expiresAt: new Date(4102444800000), // TTL Timestamp field
    ...overrides,
  };
}

function validReplayStreamChunk(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 3,
    uid: playerUid,
    runId,
    chunk: 0,
    actions: validActions,
    createdAt: 1,
    build: 'test',
    expiresAt: new Date(4102444800000), // TTL Timestamp field
    ...overrides,
  };
}

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'neon-vector-defense-rules-test',
    firestore: { rules: readFileSync('firestore.rules', 'utf8') },
  });
});

after(async () => {
  await testEnv.cleanup();
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

const playerUid = 'w_rules1';

function anonDb() {
  return testEnv.unauthenticatedContext().firestore();
}

/** Signed-in anonymous player — the normal client write identity. */
function playerDb(uid = playerUid) {
  return testEnv.authenticatedContext(uid).firestore();
}

function adminDb() {
  return testEnv.authenticatedContext('admin', adminToken).firestore();
}

describe('public replay rules', () => {
  test('allow signed-in create and public get, but deny updates', async () => {
    const db = playerDb();
    const ref = doc(db, 'runs', runId);
    await assertSucceeds(setDoc(ref, validRun));
    await assertSucceeds(getDoc(doc(anonDb(), 'runs', runId)));
    await assertFails(updateDoc(ref, { eventCount: 2 }));
  });

  test('deny unauthenticated replay and chunk creates', async () => {
    const db = anonDb();
    await assertFails(setDoc(doc(db, 'runs', runId), validRun));
    await assertFails(setDoc(doc(db, 'runs', runId, 'chunks', 'c0'), { schemaVersion: 3, runId, chunk: 0, actions: validActions }));
  });

  test('deny malformed public replay docs', async () => {
    const db = playerDb();
    const malformed = { ...validRun };
    delete (malformed as Partial<typeof validRun>).final;
    await assertFails(setDoc(doc(db, 'runs', runId), malformed));
  });

  test('deny public replay docs with malformed nested summaries', async () => {
    const db = playerDb();
    await assertFails(setDoc(doc(db, 'runs', runId), {
      ...validRun,
      summary: { ...validSummary, wave: '1' },
    }));
  });

  test('require replay manifests and reject malformed manifests', async () => {
    const db = playerDb();
    const missingManifest = { ...validRun, runId: `${runId}a` };
    delete (missingManifest as Partial<typeof validRun>).manifest;
    await assertFails(setDoc(doc(db, 'runs', `${runId}a`), missingManifest));
    await assertFails(setDoc(doc(db, 'runs', `${runId}b`), {
      ...validRun,
      runId: `${runId}b`,
      manifest: { chunkEventCounts: [], actionHash: 'bad', complete: true },
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}c`), {
      ...validRun,
      runId: `${runId}c`,
      chunkCount: 1,
      manifest: { chunkEventCounts: [], actionHash: '1234abcd', complete: true },
    }));
  });

  test('reject v2 public replay fields and hashes', async () => {
    const db = playerDb();
    await assertFails(setDoc(doc(db, 'runs', `${runId}legacy`), {
      ...validRun,
      runId: `${runId}legacy`,
      events: [{ type: 'run_start', t: 0 }],
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}snapshot`), {
      ...validRun,
      runId: `${runId}snapshot`,
      snapshots: [],
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}death`), {
      ...validRun,
      runId: `${runId}death`,
      deathRecords: { codec: 'd1', count: 0, waves: [] },
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}hash`), {
      ...validRun,
      runId: `${runId}hash`,
      manifest: { ...validRun.manifest, deathHash: 'abcd1234' },
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}eventhash`), {
      ...validRun,
      runId: `${runId}eventhash`,
      manifest: { ...validRun.manifest, eventHash: '1234abcd' },
    }));
  });

  test('deny retired protocol and outcome values in replay summaries', async () => {
    const db = playerDb();
    const retiredDiff = 'ng' + 'plus';
    const retiredOutcome = 'armi' + 'stice';
    await assertFails(setDoc(doc(db, 'runs', `${runId}d`), {
      ...validRun,
      runId: `${runId}d`,
      summary: { ...validSummary, diff: retiredDiff },
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}e`), {
      ...validRun,
      runId: `${runId}e`,
      summary: { ...validSummary, outcome: retiredOutcome },
    }));
  });

  test('allow deep-freeplay runs whose compounded score multiplier exceeds 100', async () => {
    // regression: scoreMultiplierEnd compounds across waves/risks/relics and used to be
    // capped at 100, which rejected the whole replay and blocked the score submission.
    const db = playerDb();
    await assertSucceeds(setDoc(doc(db, 'runs', runId), {
      ...validRun,
      summary: { ...validSummary, freeplay: true, scoreMultiplierEnd: 873.45 },
    }));
  });

  test('still reject an absurd (garbage) score multiplier', async () => {
    const db = playerDb();
    await assertFails(setDoc(doc(db, 'runs', runId), {
      ...validRun,
      summary: { ...validSummary, freeplay: true, scoreMultiplierEnd: 5000000000 },
    }));
  });

  test('allow daily challenge replay summaries without freeplay or multiplier', async () => {
    const db = playerDb();
    await assertSucceeds(setDoc(doc(db, 'runs', runId), {
      ...validRun,
      summary: { ...validSummary, freeplay: false, daily: 'daily-2026-07-01' },
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}dailybad`), {
      ...validRun,
      runId: `${runId}dailybad`,
      summary: { ...validSummary, freeplay: false, daily: 'daily-2026-07-01', scoreMultiplierEnd: 2 },
    }));
  });

  test('allow weekly mutation and gauntlet replay metadata', async () => {
    const db = playerDb();
    await assertSucceeds(setDoc(doc(db, 'runs', runId), {
      ...validRun,
      summary: { ...validSummary, freeplay: false, weekly: 'weekly-2026-W27' },
      setup: { ...validSetup, weekly: validWeeklyChallenge },
    }));
    await assertSucceeds(setDoc(doc(db, 'runs', `${runId}g`), {
      ...validRun,
      runId: `${runId}g`,
      summary: { ...validSummary, freeplay: false, gauntlet: 'weekly-2026-W27' },
      setup: { ...validSetup, gauntlet: validGauntlet },
    }));
    await assertSucceeds(setDoc(doc(db, 'runs', `${runId}gp`), {
      ...validRun,
      runId: `${runId}gp`,
      summary: { ...validSummary, freeplay: false, gauntlet: 'weekly-2026-W27', gauntletRunId: 'gp_rules_12345678', gauntletLeg: 1 },
      setup: { ...validSetup, gauntletProtocol: validGauntletProtocol },
    }));
    await assertFails(setDoc(doc(db, 'runs', `${runId}wbad`), {
      ...validRun,
      runId: `${runId}wbad`,
      summary: { ...validSummary, freeplay: false, weekly: 'weekly-2026-27' },
      setup: { ...validSetup, weekly: validWeeklyChallenge },
    }));
  });

  test('allow replay chunk create and deny chunk updates', async () => {
    const db = playerDb();
    const ref = doc(db, 'runs', runId, 'chunks', 'c0');
    const batch = writeBatch(db);
    batch.set(doc(db, 'runs', runId), validRun);
    batch.set(ref, { schemaVersion: 3, runId, chunk: 0, actions: validActions });
    await assertSucceeds(batch.commit());
    await assertFails(updateDoc(ref, { chunk: 1 }));
    const malformed = writeBatch(db);
    malformed.set(doc(db, 'runs', `${runId}bad`), { ...validRun, runId: `${runId}bad` });
    malformed.set(doc(db, 'runs', `${runId}bad`, 'chunks', 'c1'), { schemaVersion: 3, runId: `${runId}bad`, chunk: 1, events: [] });
    await assertFails(malformed.commit());
  });

  test('allow replay action packs up to the client and function validation cap', async () => {
    const db = playerDb();
    const largeActions = { ...validActions, data: '1'.repeat(50_000) };
    const batch = writeBatch(db);
    batch.set(doc(db, 'runs', runId), { ...validRun, actions: largeActions });
    batch.set(doc(db, 'runs', runId, 'chunks', 'c0'), { schemaVersion: 3, runId, chunk: 0, actions: largeActions });
    await assertSucceeds(batch.commit());
  });

  test('reject replay action packs above the upload cap', async () => {
    const db = playerDb();
    await assertFails(setDoc(doc(db, 'runs', `${runId}huge`), {
      ...validRun,
      runId: `${runId}huge`,
      actions: { ...validActions, data: '1'.repeat(200_001) },
    }));
  });

  test('allow private replay owner index creates and deny public reads or updates', async () => {
    const db = playerDb();
    const ref = doc(db, 'replayOwners', playerUid, 'runs', runId);
    await assertSucceeds(setDoc(ref, {
      schemaVersion: 1,
      uid: playerUid,
      runId,
      createdAt: 1,
      build: 'test',
    }));
    await assertFails(getDoc(ref));
    await assertSucceeds(getDoc(doc(adminDb(), 'replayOwners', playerUid, 'runs', runId)));
    await assertFails(updateDoc(ref, { build: 'changed' }));
  });

  test('deny replay owner entries planted under another uid', async () => {
    // the grief-deletion vector: player A must not be able to register
    // ownership rows under player B's uid to poison operator-run deletion.
    const victimUid = 'w_victim9';
    await assertFails(setDoc(doc(playerDb(), 'replayOwners', victimUid, 'runs', runId), {
      schemaVersion: 1,
      uid: victimUid,
      runId,
      createdAt: 1,
      build: 'test',
    }));
    await assertFails(setDoc(doc(anonDb(), 'replayOwners', victimUid, 'runs', runId), {
      schemaVersion: 1,
      uid: victimUid,
      runId,
      createdAt: 1,
      build: 'test',
    }));
  });

  test('deny malformed replay owner index docs', async () => {
    const db = playerDb();
    await assertFails(setDoc(doc(db, 'replayOwners', playerUid, 'runs', runId), {
      schemaVersion: 1,
      uid: 'other_uid',
      runId,
      createdAt: 1,
      build: 'test',
    }));
  });

  test('allow uid-bound live replay stream parent upserts and keep reads admin-only', async () => {
    const db = playerDb();
    const ref = doc(db, 'replayStreams', playerUid, 'runs', runId);
    await assertSucceeds(setDoc(ref, validReplayStreamParent()));
    await assertSucceeds(updateDoc(ref, { updatedAt: 2 }));
    await assertFails(getDoc(ref));
    await assertSucceeds(getDoc(doc(adminDb(), 'replayStreams', playerUid, 'runs', runId)));
    await assertFails(setDoc(doc(db, 'replayStreams', 'w_victim9', 'runs', runId), validReplayStreamParent({
      uid: 'w_victim9',
    })));
  });

  test('allow live replay stream chunk creates and deny mutation or malformed actions', async () => {
    const db = playerDb();
    const ref = doc(db, 'replayStreams', playerUid, 'runs', runId, 'chunks', 'c0');
    await assertSucceeds(setDoc(ref, validReplayStreamChunk()));
    await assertFails(updateDoc(ref, { chunk: 1 }));
    await assertFails(getDoc(ref));
    await assertSucceeds(getDoc(doc(adminDb(), 'replayStreams', playerUid, 'runs', runId, 'chunks', 'c0')));
    await assertFails(setDoc(doc(db, 'replayStreams', playerUid, 'runs', runId, 'chunks', 'c1'), validReplayStreamChunk({
      chunk: 1,
      actions: { ...validActions, codec: 'r2' },
    })));
    await assertFails(setDoc(doc(db, 'replayStreams', 'w_victim9', 'runs', runId, 'chunks', 'c0'), validReplayStreamChunk({
      uid: 'w_victim9',
    })));
  });

  test('allow the final replay submit batch an older client sends', async () => {
    const db = playerDb();
    const finalRunId = `${runId}batch`;
    const finalRun = {
      ...validRun,
      runId: finalRunId,
      summary: { ...validSummary },
    };
    const batch = writeBatch(db);
    batch.set(doc(db, 'replayOwners', playerUid, 'runs', finalRunId), {
      schemaVersion: 1,
      uid: playerUid,
      runId: finalRunId,
      createdAt: finalRun.createdAt,
      build: finalRun.build,
    });
    batch.set(doc(db, 'replayStreams', playerUid, 'runs', finalRunId), {
      schemaVersion: 1,
      uid: playerUid,
      runId: finalRunId,
      build: finalRun.build,
      updatedAt: 2,
      submitted: true,
      sealedAt: 2,
      chunkCount: finalRun.chunkCount,
      eventCount: finalRun.eventCount,
      manifest: finalRun.manifest,
      summary: finalRun.summary,
    }, { merge: true });
    batch.set(doc(db, 'runs', finalRunId), finalRun);
    await assertSucceeds(batch.commit());
  });
});

describe('replay ownership records and deletion markers', () => {
  function ownerRecord(id: string, uid = playerUid) {
    return { schemaVersion: 1, uid, runId: id, createdAt: serverTimestamp() };
  }

  test('an owner record is written with its run, bound to the uploader, and only admins read it', async () => {
    const db = playerDb();
    const id = `${runId}owned`;
    const batch = writeBatch(db);
    batch.set(doc(db, 'runOwners', id), ownerRecord(id));
    batch.set(doc(db, 'runs', id), { ...validRun, runId: id });
    batch.set(doc(db, 'runs', id, 'chunks', 'c0'), { schemaVersion: 3, runId: id, chunk: 0, actions: validActions });
    await assertSucceeds(batch.commit());
    await assertFails(getDoc(doc(db, 'runOwners', id)));
    await assertSucceeds(getDoc(doc(adminDb(), 'runOwners', id)));
    await assertFails(updateDoc(doc(db, 'runOwners', id), { uid: 'w_other99' }));
    await assertFails(deleteDoc(doc(db, 'runOwners', id)));
  });

  test('nobody can claim a run that already exists, name another uid, or write a record without its run', async () => {
    const victimDb = playerDb('w_victim9');
    const id = `${runId}victim`;
    await assertSucceeds(setDoc(doc(victimDb, 'runs', id), { ...validRun, runId: id }));
    await assertFails(setDoc(doc(playerDb(), 'runOwners', id), ownerRecord(id)));
    const db = playerDb();
    const other = `${runId}other`;
    const named = writeBatch(db);
    named.set(doc(db, 'runOwners', other), ownerRecord(other, 'w_victim9'));
    named.set(doc(db, 'runs', other), { ...validRun, runId: other });
    await assertFails(named.commit());
    await assertFails(setDoc(doc(db, 'runOwners', `${runId}alone`), ownerRecord(`${runId}alone`)));
  });

  test('replay chunks are written only in the batch that creates their run', async () => {
    const db = playerDb();
    const id = `${runId}chunks`;
    const batch = writeBatch(db);
    batch.set(doc(db, 'runs', id), { ...validRun, runId: id });
    batch.set(doc(db, 'runs', id, 'chunks', 'c0'), { schemaVersion: 3, runId: id, chunk: 0, actions: validActions });
    await assertSucceeds(batch.commit());
    await assertFails(setDoc(doc(db, 'runs', id, 'chunks', 'c1'), { schemaVersion: 3, runId: id, chunk: 1, actions: validActions }));
    await assertFails(setDoc(doc(playerDb('w_other99'), 'runs', id, 'chunks', 'c2'), { schemaVersion: 3, runId: id, chunk: 2, actions: validActions }));
  });

  test('a player whose data is being deleted cannot upload replays or stream them', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'deletedPlayers', playerUid), { schemaVersion: 1, uid: playerUid, deletedAt: 1, expiresAt: new Date(4102444800000) });
    });
    const db = playerDb();
    const id = `${runId}afterdelete`;
    await assertFails(setDoc(doc(db, 'runs', id), { ...validRun, runId: id }));
    const batch = writeBatch(db);
    batch.set(doc(db, 'runOwners', id), ownerRecord(id));
    batch.set(doc(db, 'runs', id), { ...validRun, runId: id });
    await assertFails(batch.commit());
    await assertFails(setDoc(doc(db, 'replayStreams', playerUid, 'runs', runId), validReplayStreamParent()));
    await assertFails(setDoc(doc(db, 'replayStreams', playerUid, 'runs', runId, 'chunks', 'c0'), validReplayStreamChunk()));
    await assertFails(getDoc(doc(db, 'deletedPlayers', playerUid)));
    await assertSucceeds(getDoc(doc(adminDb(), 'deletedPlayers', playerUid)));
    await assertFails(setDoc(doc(playerDb('w_other99'), 'deletedPlayers', 'w_other99'), { uid: 'w_other99' }));
    // another player is not affected
    await assertSucceeds(setDoc(doc(playerDb('w_other99'), 'runs', `${runId}other`), { ...validRun, runId: `${runId}other` }));
  });

  test('a player whose data is being deleted writes no telemetry, analytics, checkpoints or replay pointers', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'deletedPlayers', playerUid), { schemaVersion: 1, deletedAt: 1, expiresAt: new Date(4102444800000) });
    });
    const telemetry = { uid: playerUid, ts: 1, kind: 'final', map: 'orbital', diff: 'easy', wave: 1, kills: 1, cash: 1, won: false, freeplay: false, durationS: 10 };
    const checkpoint = (uid: string) => ({
      schemaVersion: 3, runId, uid, chunk: 0, reason: 'interval', createdAt: 1, build: 'test', summary: validSummary,
      performance: {}, attention: {}, counters: {}, recentEvents: [], latestSnapshot: null,
    });
    const pointer = (uid: string) => ({ schemaVersion: 1, uid, runId, createdAt: 1, build: 'test' });
    const db = playerDb();
    await assertFails(setDoc(doc(db, 'telemetry', 'deleted-t1'), telemetry));
    await assertFails(setDoc(doc(db, 'runAnalytics', runId), validAnalytics()));
    await assertFails(setDoc(doc(db, 'runCheckpoints', runId, 'chunks', 'c0'), checkpoint(playerUid)));
    await assertFails(setDoc(doc(db, 'replayOwners', playerUid, 'runs', runId), pointer(playerUid)));
    // another player is not affected
    const other = playerDb('w_other99');
    await assertSucceeds(setDoc(doc(other, 'telemetry', 'other-t1'), { ...telemetry, uid: 'w_other99' }));
    await assertSucceeds(setDoc(doc(other, 'runAnalytics', `${runId}other`), validAnalytics({ uid: 'w_other99', runId: `${runId}other` })));
    await assertSucceeds(setDoc(doc(other, 'runCheckpoints', runId, 'chunks', 'c1'), { ...checkpoint('w_other99'), chunk: 1 }));
    await assertSucceeds(setDoc(doc(other, 'replayOwners', 'w_other99', 'runs', runId), pointer('w_other99')));
  });

  test('an expired deletion marker no longer blocks uploads', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'deletedPlayers', playerUid), { schemaVersion: 1, deletedAt: 1, expiresAt: new Date(Date.now() - 60_000) });
    });
    await assertSucceeds(setDoc(doc(playerDb(), 'runs', `${runId}expired`), { ...validRun, runId: `${runId}expired` }));
  });
});

describe('leaderboard and telemetry write rules', () => {
  test('deny direct board and daily-board writes', async () => {
    const db = anonDb();
    const score = { name: 'TEST', cash: 1, kills: 1, wave: 1, freeplay: false, ts: 1, uid: 'w_rules1', runId };
    await assertFails(setDoc(doc(db, 'boards', 'orbital_easy', 'scores', 's1'), score));
    await assertFails(setDoc(doc(db, 'dailyBoards', 'daily-2026-06-27', 'scores', 's1'), { ...score, freeplay: true }));
    await assertFails(setDoc(doc(db, 'weeklyBoards', 'weekly-2026-W27', 'scores', 's1'), { ...score, weekly: 'weekly-2026-W27' }));
    await assertFails(setDoc(doc(db, 'gauntletBoards', 'weekly-2026-W27', 'scores', 's1'), { ...score, gauntlet: 'weekly-2026-W27' }));
    await assertFails(setDoc(doc(db, 'gauntletProtocolBoards', 'weekly-2026-W27', 'scores', 's1'), { ...score, gauntlet: 'weekly-2026-W27' }));
  });

  test('allow bounded telemetry creates and deny updates', async () => {
    const db = playerDb();
    const ref = doc(db, 'telemetry', 't1');
    await assertSucceeds(setDoc(ref, {
      uid: playerUid,
      ts: 1,
      kind: 'final',
      map: 'orbital',
      diff: 'easy',
      wave: 1,
      kills: 1,
      cash: 1,
      won: false,
      freeplay: false,
      durationS: 10,
      expiresAt: new Date(4102444800000), // TTL Timestamp field
    }));
    await assertFails(updateDoc(ref, { wave: 2 }));
  });

  test('deny telemetry writes that are unauthenticated or spoof another uid', async () => {
    const row = {
      uid: playerUid,
      ts: 1,
      kind: 'final',
      map: 'orbital',
      diff: 'easy',
      wave: 1,
      kills: 1,
      cash: 1,
      won: false,
      freeplay: false,
      durationS: 10,
    };
    await assertFails(setDoc(doc(anonDb(), 'telemetry', 't1'), row));
    await assertFails(setDoc(doc(playerDb(), 'telemetry', 't2'), { ...row, uid: 'w_victim9' }));
  });

  test('deny telemetry writes for retired protocol ids', async () => {
    const retiredDiff = 'ng' + 'plus';
    await assertFails(setDoc(doc(playerDb(), 'telemetry', 't_retired'), {
      uid: playerUid,
      ts: 1,
      kind: 'final',
      map: 'orbital',
      diff: retiredDiff,
      wave: 1,
      kills: 1,
      cash: 1,
      won: false,
      freeplay: false,
      durationS: 10,
    }));
  });

  test('allow private run analytics create and deny public updates', async () => {
    const db = playerDb();
    const ref = doc(db, 'runAnalytics', runId);
    await assertSucceeds(setDoc(ref, validAnalytics()));
    await assertFails(updateDoc(ref, { endedAt: 3 }));
  });

  test('deny legacy v1 private run analytics creates', async () => {
    const db = playerDb();
    const {
      menu,
      controls,
      combat,
      placement,
      assistance,
      freeplay,
      ...legacyAnalytics
    } = validAnalytics({ schemaVersion: 1 });
    void menu; void controls; void combat; void placement; void assistance; void freeplay;
    await assertFails(setDoc(doc(db, 'runAnalytics', runId), legacyAnalytics));
  });

  test('allow checkpoint chunk creates and keep reads admin-only', async () => {
    const db = playerDb();
    const ref = doc(db, 'runCheckpoints', runId, 'chunks', 'c0');
    await assertSucceeds(setDoc(ref, {
      schemaVersion: 3,
      runId,
      uid: playerUid,
      chunk: 0,
      reason: 'interval',
      createdAt: 1,
      build: 'test',
      summary: validSummary,
      performance: {},
      attention: {},
      counters: {},
      recentEvents: [],
      latestSnapshot: null,
      expiresAt: new Date(4102444800000), // TTL Timestamp field
    }));
    await assertFails(getDoc(ref));
    await assertSucceeds(getDoc(doc(adminDb(), 'runCheckpoints', runId, 'chunks', 'c0')));
  });

  test('deny analytics and checkpoint writes that spoof another uid', async () => {
    const db = playerDb();
    await assertFails(setDoc(doc(db, 'runAnalytics', runId), validAnalytics({ uid: 'w_victim9' })));
    await assertFails(setDoc(doc(db, 'runCheckpoints', runId, 'chunks', 'c0'), {
      schemaVersion: 3,
      runId,
      uid: 'w_victim9',
      chunk: 0,
      reason: 'interval',
      createdAt: 1,
      build: 'test',
      summary: validSummary,
      performance: {},
      attention: {},
      counters: {},
      recentEvents: [],
      latestSnapshot: null,
    }));
  });
});

describe('feedback and config rules', () => {
  test('deny public feedback create/list/read and keep admin moderation working', async () => {
    const db = anonDb();
    const ref = doc(db, 'feedback', 'f1');
    await assertFails(setDoc(ref, { uid: 'w_rules1', text: 'hello', ts: 1, ctx: 'menu', status: 'open', replyTokenHash: 'abc' }));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'feedback', 'f1'), {
        uid: 'w_rules1',
        text: 'hello',
        ts: 1,
        ctx: 'menu',
        status: 'open',
        replyTokenHash: 'abc',
        serverTs: 1,
      });
    });
    await assertFails(getDocs(collection(db, 'feedback')));
    await assertFails(getDoc(ref));
    await assertSucceeds(getDocs(collection(adminDb(), 'feedback')));

    await assertSucceeds(updateDoc(doc(adminDb(), 'feedback', 'f1'), {
      status: 'replied',
      reply: 'thanks',
      replyTs: 2,
      repliedBy: 'admin',
    }));
    await assertFails(getDoc(ref));
    await assertSucceeds(getDoc(doc(adminDb(), 'feedback', 'f1')));
  });

  test('allow public balance reads and admin-only writes', async () => {
    const db = anonDb();
    await assertSucceeds(getDoc(doc(db, 'config', 'balance')));
    await assertFails(setDoc(doc(db, 'config', 'balance'), { version: 'test' }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'balance'), {
      version: 'test',
      income: { killMult: 1.1, waveBonusMult: 0.95 },
      global: { abilityCooldownMult: 0.8 },
      diffs: { normal: { hpMult: 1.05, lateScale: 1.1, costMult: 1, cashMult: 1, livesMult: 1 } },
      enemies: { scout: { hpMult: 1.2, rewardMult: 1, speedMult: 0.9 }, mirror: { hpMult: 1.05 } },
    }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'balance'), {
      version: 'test-extinction',
      diffs: { extinction: { earlyWaveCashMult: 1.12, earlyWaveCashStart: 1, earlyWaveCashEnd: 15 } },
    }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'balance'), {
      version: 'test-tower',
      towers: { siphon: { damageMult: 1.15, projectileSpeedMult: 1.2, splashMult: 1.1, slowMult: 1, burnMult: 1 } },
    }));
    await assertFails(setDoc(doc(adminDb(), 'config', 'balance'), {
      towers: { siphon: { damageMult: 9 } },
    }));
    await assertFails(setDoc(doc(adminDb(), 'config', 'balance'), {
      towers: { siphon: { damageMult: 1, secret: 1 } },
    }));
    await assertFails(setDoc(doc(adminDb(), 'config', 'balance'), {
      enemies: { retiredHull: { hpMult: 1 } },
    }));
    await assertSucceeds(deleteDoc(doc(adminDb(), 'config', 'balance')));
  });

  test('allow public daily override reads and admin-only validated writes', async () => {
    await assertSucceeds(getDoc(doc(anonDb(), 'config', 'dailyOverride')));
    await assertFails(setDoc(doc(anonDb(), 'config', 'dailyOverride'), { date: '2026-07-04', twistId: 'rushHour' }));
    await assertFails(setDoc(doc(playerDb(), 'config', 'dailyOverride'), { date: '2026-07-04', twistId: 'rushHour' }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'dailyOverride'), {
      date: '2026-07-04',
      arsenalId: 'noSupport',
      twistId: 'rushHour',
      boonId: 'doublePickups',
      note: 'launch weekend',
    }));
    await assertFails(setDoc(doc(adminDb(), 'config', 'dailyOverride'), {
      date: '2026-07-04',
      twistId: 'retiredProtocol',
    }));
    await assertFails(setDoc(doc(adminDb(), 'config', 'dailyOverride'), {
      date: '2026-07-04',
      boonId: 'doublePickups',
      secret: true,
    }));
    await assertFails(setDoc(doc(adminDb(), 'config', 'dailyOverride'), {
      date: '07-04-2026',
      twistId: 'rushHour',
    }));
    await assertSucceeds(deleteDoc(doc(adminDb(), 'config', 'dailyOverride')));
  });

  test('allow public weekly override and gauntlet reads with admin-only validated writes', async () => {
    await assertSucceeds(getDoc(doc(anonDb(), 'config', 'weeklyOverride')));
    await assertSucceeds(getDoc(doc(anonDb(), 'config', 'weeklyGauntlet')));
    await assertFails(setDoc(doc(playerDb(), 'config', 'weeklyOverride'), { week: 'weekly-2026-W27' }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'weeklyOverride'), {
      week: 'weekly-2026-W27',
      arsenalId: 'noSupport',
      twistIds: ['fogProtocol', 'rushHour', 'glassCannon'],
      boonId: 'doublePickups',
    }));
    await assertFails(setDoc(doc(adminDb(), 'config', 'weeklyOverride'), {
      week: 'weekly-2026-W27',
      twistIds: ['fogProtocol', 'fogProtocol', 'rushHour'],
    }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'weeklyGauntlet'), validGauntlet));
    await assertFails(setDoc(doc(adminDb(), 'config', 'weeklyGauntlet'), { ...validGauntlet, secret: true }));
    // the public champion doc carries no operator identity
    await assertFails(setDoc(doc(adminDb(), 'config', 'weeklyGauntlet'), { ...validGauntlet, crownedAt: 1, crownedBy: 'operator@example.com', source: 'callable' }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'weeklyGauntlet'), { ...validGauntlet, crownedAt: 1, source: 'callable' }));
    await assertSucceeds(deleteDoc(doc(adminDb(), 'config', 'weeklyOverride')));
    await assertSucceeds(deleteDoc(doc(adminDb(), 'config', 'weeklyGauntlet')));
  });

  test('the public replay spotlight carries no operator identity', async () => {
    const spotlight = { runId, callsign: 'COBALT WARDEN 27', wave: 12, mapName: 'Orbital Relay', diffName: 'Recruit', freeplay: false, pinnedAt: 1 };
    await assertFails(setDoc(doc(playerDb(), 'config', 'spotlight'), spotlight));
    await assertFails(setDoc(doc(adminDb(), 'config', 'spotlight'), { ...spotlight, pinnedBy: 'operator@example.com' }));
    await assertSucceeds(setDoc(doc(adminDb(), 'config', 'spotlight'), spotlight));
    await assertSucceeds(getDoc(doc(anonDb(), 'config', 'spotlight')));
  });

  test('global-top aggregate is public read, server-only write', async () => {
    await assertSucceeds(getDoc(doc(anonDb(), 'aggregates', 'globalTop')));
    await assertFails(setDoc(doc(playerDb(), 'aggregates', 'globalTop'), { campaign: [], freeplay: [] }));
    await assertFails(setDoc(doc(adminDb(), 'aggregates', 'globalTop'), { campaign: [], freeplay: [] }));
  });

  test('re-simulation reason docs are admin-read and server-only write', async () => {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'runVerificationReasons', runId), {
        schemaVersion: 1,
        runId,
        verdict: 'divergent',
        reason: 'summary.kills',
        rowCount: 1,
      });
    });
    await assertFails(getDoc(doc(anonDb(), 'runVerificationReasons', runId)));
    await assertFails(getDoc(doc(playerDb(), 'runVerificationReasons', runId)));
    await assertSucceeds(getDoc(doc(adminDb(), 'runVerificationReasons', runId)));
    await assertFails(setDoc(doc(adminDb(), 'runVerificationReasons', `${runId}2`), {
      schemaVersion: 1,
      runId: `${runId}2`,
      verdict: 'unverifiable',
      reason: 'manual',
    }));
  });
});

describe('real recorder payload end-to-end (regression: prod submit rejected)', () => {
  test('a real bot-run bundle passes stream and submit batches', async () => {
    const { Game } = await import('../../src/game/engine');
    const { Bot } = await import('../../src/game/bot');
    const { ALL_MAPS, DIFFICULTIES } = await import('../../src/game/maps');
    const { decodeReplayActionBundle } = await import('../../src/game/replayCodec');

    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 90210, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    game.autoNext = true;
    const bot = new Bot(game, 'expert');
    for (let i = 0; i < 20 && game.towers.length === 0; i++) {
      bot.act(game.time);
    }
    if (game.towers.length > 0) {
      game.setTargetFilter(game.towers[0], 'armored', true);
    }
    const startingWave = game.wave;
    game.wave = 28;
    game.castAbility('recalibrate');
    game.wave = startingWave;
    game.startWave();
    // Human-ish noise so the action stream carries the control opcodes a real
    // run produces (speed changes, target modes) — fixtures never exercise these.
    let flip = 0;
    for (let i = 0; i < 60_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i++) {
      bot.act(game.time);
      if (game.phase === 'build') {
        if (game.towers.length > 0) {
          const t = game.towers[flip % game.towers.length];
          game.setTargetMode(t, flip % 2 === 0 ? 'strong' : 'first');
          game.setTargetFilter(t, flip % 3 === 0 ? 'armored' : 'boss', flip % 2 === 0);
        }
        game.setSpeed(flip % 2 === 0 ? 2 : 4);
        flip++;
        game.startWave();
      }
      game.update(0.05);
    }
    const bundle = game.buildRunUploadBundle('ETHAN', 'rules-e2e-test');
    const recordedActions = decodeReplayActionBundle(bundle.run.actions, bundle.chunks);
    if (!recordedActions.some((event) => event.type === 'target_filter')) {
      throw new Error('real recorder payload must include target_filter actions');
    }
    if (!recordedActions.some((event) => event.type === 'ability_cast' && event.abilityId === 'recalibrate')) {
      throw new Error('real recorder payload must include a recalibrate ability_cast action');
    }
    const uid = playerUid;
    const db = playerDb();
    const rid = bundle.run.runId;
    const ttl = new Date(Date.now() + 7 * 86_400_000);

    // (1) the exact streaming batch streamRunReplayChunk() commits per boundary
    const streamChunk = bundle.chunks[0] ?? {
      schemaVersion: bundle.run.schemaVersion,
      runId: rid,
      chunk: 0,
      actions: bundle.run.actions,
    };
    const streamBatch = writeBatch(db);
    streamBatch.set(doc(db, 'replayStreams', uid, 'runs', rid), {
      schemaVersion: 1,
      uid,
      runId: rid,
      build: 'rules-e2e-test',
      updatedAt: Date.now(),
      expiresAt: ttl,
    }, { merge: true });
    streamBatch.set(doc(db, 'replayStreams', uid, 'runs', rid, 'chunks', 'c0'), {
      schemaVersion: streamChunk.schemaVersion,
      uid,
      runId: rid,
      chunk: 0,
      actions: streamChunk.actions,
      createdAt: Date.now(),
      build: 'rules-e2e-test',
      expiresAt: ttl,
    });
    await assertSucceeds(streamBatch.commit());

    // (2) the exact submit batch submitRunReplay() commits
    const run = { ...bundle.run, replayTokenHash: 'a'.repeat(64) };
    const submitBatch = writeBatch(db);
    submitBatch.set(doc(db, 'runOwners', rid), {
      schemaVersion: 1,
      uid,
      runId: rid,
      createdAt: serverTimestamp(),
    });
    submitBatch.set(doc(db, 'replayStreams', uid, 'runs', rid), {
      schemaVersion: 1,
      uid,
      runId: rid,
      build: run.build,
      updatedAt: Date.now(),
      submitted: true,
      sealedAt: Date.now(),
      chunkCount: run.chunkCount,
      eventCount: run.eventCount,
      manifest: run.manifest,
      summary: run.summary,
    }, { merge: true });
    submitBatch.set(doc(db, 'runs', rid), run);
    for (const chunk of bundle.chunks) {
      submitBatch.set(doc(db, 'runs', rid, 'chunks', `c${chunk.chunk}`), chunk);
    }
    await assertSucceeds(submitBatch.commit());
  });
});

describe('runs create stays inside the 1000-expression budget', () => {
  // Every key the admin balance editor can publish, so the snapshot is as large as a
  // legitimate config/balance can make it.
  function fullBalanceDoc() {
    const diff = { hpMult: 1, lateScale: 1, costMult: 1, cashMult: 1, livesMult: 1, earlyWaveCashMult: 1, earlyWaveCashStart: 1, earlyWaveCashEnd: 5 };
    const enemy = { hpMult: 1, rewardMult: 1, speedMult: 1 };
    const tower = { costMult: 1, damageMult: 1.1, rangeMult: 1, fireRateMult: 1, projectileSpeedMult: 1, splashMult: 1, slowMult: 1, burnMult: 1 };
    const enemyIds = ['scout', 'raider', 'stinger', 'phantom', 'wraith', 'shade', 'prism', 'aegis', 'chrono', 'vortex', 'juggernaut', 'seraph', 'titan', 'leviathan', 'mirror', 'wisp', 'gorge', 'lampblack', 'umbra'];
    const towerIds = ['pulse', 'tesla', 'cryo', 'rail', 'missile', 'drone', 'emp', 'cantor', 'prismarr', 'locust', 'requiem', 'watchfire', 'abyss', 'ember', 'anchor', 'sunspear', 'siphon', 'lure', 'flak', 'cinder', 'gauss'];
    return {
      version: 'rules-budget-full',
      income: { killMult: 1, waveBonusMult: 1 },
      global: { abilityCooldownMult: 1 },
      diffs: { easy: diff, normal: diff, hard: diff, extinction: diff },
      enemies: Object.fromEntries(enemyIds.map((id) => [id, enemy])),
      towers: Object.fromEntries(towerIds.map((id) => [id, tower])),
    };
  }

  /** A real recorded Daily Challenge defeat (Eventide Crown, sector 16), padded to every
   *  size bound the runs rule allows: 100 chunks, a full root pack, 40 tower ids and the
   *  live balance snapshot. Chunk payloads are never decoded by rules, so this is the
   *  most expensive document an honest client can send. */
  async function heaviestDailyRun(balance: Record<string, unknown>) {
    const { Game } = await import('../../src/game/engine');
    const { Bot } = await import('../../src/game/bot');
    const { ALL_MAPS, DIFFICULTIES } = await import('../../src/game/maps');
    const { dailyChallengeForDate } = await import('../../src/game/dailyChallenge');
    const challenge = dailyChallengeForDate('2026-12-12');
    const map = ALL_MAPS.find((m) => m.id === challenge.mapId);
    const diff = DIFFICULTIES.find((d) => d.id === challenge.diffId);
    if (!map || !diff) throw new Error('daily fixture map or difficulty missing');
    const game = new Game(map, diff, { seed: 4242, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    game.autoNext = true;
    game.startDailyChallenge(challenge);
    let seed = 7;
    const bot = new Bot(game, 'standard', () => ((seed = (seed * 16807) % 2147483647) / 2147483647));
    game.startWave();
    for (let i = 0; i < 200_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i++) {
      bot.act(game.time);
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    const { run } = game.buildRunUploadBundle('DAILYMAX', 'rules-budget-test');
    if (run.summary.outcome !== 'gameover' || !run.setup.daily || run.summary.daily !== challenge.id) {
      throw new Error('fixture must be a recorded Daily Challenge defeat');
    }
    const towerIds = Array.from({ length: 40 }, (_, i) => `t${i}`);
    return {
      ...run,
      replayTokenHash: 'a'.repeat(64),
      chunkCount: 100,
      eventCount: 650 + 100 * 650,
      manifest: { ...run.manifest, chunkEventCounts: Array.from({ length: 100 }, () => 650) },
      actions: { codec: 'r3', count: 650, towerIds, data: 'x'.repeat(200_000) },
      setup: { ...run.setup, availableTowerIds: towerIds, balance, balanceVersion: String(balance.version) },
    };
  }

  test('accepts the heaviest legitimate Daily Challenge replay', async () => {
    const balance = fullBalanceDoc();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'config', 'balance'), balance);
    });
    const run = await heaviestDailyRun(balance);
    await assertSucceeds(setDoc(doc(playerDb(), 'runs', run.runId), run));
  });

  test('accepts that replay in the full submit batch: owner record, stream seal, run and 100 chunks', async () => {
    const balance = fullBalanceDoc();
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'config', 'balance'), balance);
    });
    const run = await heaviestDailyRun(balance);
    const db = playerDb();
    const batch = writeBatch(db);
    batch.set(doc(db, 'runOwners', run.runId), { schemaVersion: 1, uid: playerUid, runId: run.runId, createdAt: serverTimestamp() });
    batch.set(doc(db, 'replayStreams', playerUid, 'runs', run.runId), {
      schemaVersion: 1, uid: playerUid, runId: run.runId, build: run.build, updatedAt: 2, submitted: true, sealedAt: 2,
      chunkCount: run.chunkCount, eventCount: run.eventCount, manifest: run.manifest, summary: run.summary,
    }, { merge: true });
    batch.set(doc(db, 'runs', run.runId), run);
    for (let i = 0; i < 100; i++) {
      batch.set(doc(db, 'runs', run.runId, 'chunks', `c${i}`), { schemaVersion: 3, runId: run.runId, chunk: i, actions: { codec: 'r3', count: 650, towerIds: [], data: 'x'.repeat(1_000) } });
    }
    await assertSucceeds(batch.commit());
  });

  // The test above only means something if the emulator applies the batch limit of 20
  // document access calls, counting each document once however many writes read it. Every
  // chunk reads its own run, so one run with 100 chunks costs one call, and twenty runs
  // with a chunk each cost twenty more than the deletion marker's one.
  test('counts access calls per document: twenty runs with a chunk each overrun one batch', async () => {
    const db = playerDb();
    const upload = (count: number, prefix: string) => {
      const batch = writeBatch(db);
      for (let i = 0; i < count; i++) {
        const id = `${runId}${prefix}${i}`;
        batch.set(doc(db, 'runs', id), {
          ...validRun, runId: id, chunkCount: 1, eventCount: 2, manifest: { ...validRun.manifest, chunkEventCounts: [1] },
        });
        batch.set(doc(db, 'runs', id, 'chunks', 'c0'), { schemaVersion: 3, runId: id, chunk: 0, actions: validActions });
      }
      return batch.commit();
    };
    await assertSucceeds(upload(19, 'n'));
    await assertFails(upload(20, 'm'));
  });

  test('binds balance and daily snapshots to their authoritative sources', async () => {
    const balance = fullBalanceDoc();
    const run = await heaviestDailyRun(balance);
    // no live config/balance doc: a balance snapshot has nothing to match
    await assertFails(setDoc(doc(playerDb(), 'runs', run.runId), run));
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'config', 'balance'), balance);
    });
    const forgedBalance = { ...balance, towers: { ...balance.towers, pulse: { damageMult: 4 } } };
    await assertFails(setDoc(doc(playerDb(), 'runs', run.runId), { ...run, setup: { ...run.setup, balance: forgedBalance } }));
    const otherDay = { ...run.setup.daily, id: 'daily-2026-12-13' };
    await assertFails(setDoc(doc(playerDb(), 'runs', run.runId), { ...run, setup: { ...run.setup, daily: otherDay } }));
    const { daily: _daily, ...campaignSummary } = run.summary;
    await assertFails(setDoc(doc(playerDb(), 'runs', run.runId), { ...run, summary: campaignSummary }));
  });

  test('accepts replays on sectors 13-16', async () => {
    for (const map of ['crossfeed', 'needleglass', 'bastion', 'eventide']) {
      const id = `${runId}${map}`;
      await assertSucceeds(setDoc(doc(playerDb(), 'runs', id), {
        ...validRun,
        runId: id,
        summary: { ...validSummary, map },
        setup: { ...validSetup, map },
      }));
    }
  });
});
