/**
 * Emulator-backed callable integration tests.
 *
 * Run with `npm run test:callables`. This script boots the Firestore and
 * Functions emulators; Firebase emulators require Java 21 locally per the
 * release validation notes. Auth context is supplied with Functions emulator
 * debug JWTs so this suite does not require firebase.json auth-emulator config.
 */
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  writeBatch,
  type Firestore,
} from 'firebase/firestore';
import { serverTimestamp } from 'firebase/firestore';
import { setBalanceDoc } from '../../src/game/balanceConfig';
import { callsignForSeed, isGeneratedCallsign } from '../../src/game/callsign';
import { Bot } from '../../src/game/bot';
import { dailyChallengeForDate } from '../../src/game/dailyChallenge';
import { Game } from '../../src/game/engine';
import {
  currentGauntletProtocolId,
  gauntletProtocolDifficulty,
  gauntletProtocolRouteForWeek,
} from '../../src/game/gauntletProtocol';
import { ALL_MAPS, DIFFICULTIES } from '../../src/game/maps';
import { reSimulate } from '../../src/game/reSimulate';
import { buildRunManifest, type RunUploadBundle } from '../../src/game/runTelemetry';
import { decodeReplayActionBundle, encodeReplayActions } from '../../src/game/replayCodec';
import { TOWER_MAP, TOWERS } from '../../src/game/towers';
import { sanitizeWeeklyOverrideDoc, weeklyChallengeForId } from '../../src/game/weeklyChallenge';
import { replayActionHash } from '../../functions/src/replayIntegrity.ts';
import { replayTokenHash } from '../../functions/src/securityHelpers.ts';
import {
  CAMPAIGN_WIN,
  LIVE_BALANCE_DOC,
  campaignLossBundle,
  campaignWinBundle,
  campaignWinThenMidWaveBank,
  campaignWinThenTwoBanks,
  cloneBundle,
  playProtocolLeg,
  protocolOverrunBundle,
  protocolTwoLegBundles,
  winnableProtocolWeek,
} from './honestRuns.ts';

const PROJECT_ID = 'neon-vector-defense-7';
const REGION = 'us-central1';
const ADMIN_EMAIL = '5329548871.eg@gmail.com';

interface SubmitResult {
  accepted: boolean;
  reason?: string;
  claimed: { cash: number; kills: number; wave: number };
  accepted_values?: { cash: number; kills: number; wave: number };
  held?: boolean;
  detail?: 'outdated-client' | 'verify-timeout' | 'replay-incomplete';
}

interface FeedbackSubmitResult {
  accepted: boolean;
  reason?: string;
  id?: string;
  token?: string;
}

interface FeedbackRepliesResult {
  replies: Array<{
    id: string;
    ctx: string;
    ts: number;
    reply: string;
    replyTs: number;
    status: string;
  }>;
}

interface DeleteResult {
  ok: boolean;
  uid: string;
  deleted: {
    telemetry: number;
    runAnalytics: number;
    runCheckpoints: number;
    replayOwners: number;
    boardScores: number;
    feedback: number;
    runs: number;
    rateLimits: number;
    skippedRuns: number;
    replayStreams?: number;
    authAccounts?: number;
  };
  errors?: string[];
}

interface VerifyRunResult {
  runId: string;
  verdict: 'verified' | 'divergent' | 'unverifiable';
  reason?: string;
  rowsUpdated: number;
  rows?: Array<{ board: string; verdict: 'verified' | 'divergent' | 'unverifiable'; reason?: string }>;
}

let testEnv: RulesTestEnvironment;
let sequence = 0;

function emulatorHost(envName: string, fallbackPort: number): { host: string; port: number } {
  const raw = (process.env[envName] ?? `127.0.0.1:${fallbackPort}`).replace(/^https?:\/\//, '');
  const [host, port] = raw.split(':');
  return { host: host || '127.0.0.1', port: Number(port || fallbackPort) };
}

function unique(suffix: string): string {
  sequence += 1;
  return `${Date.now().toString(36)}${sequence.toString(36)}${suffix}`;
}

function runId(suffix: string): string {
  return `r_${unique(suffix)}`;
}

interface TestAuth {
  uid: string;
  idToken: string;
}

class CallableHttpError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

function callableUrl(name: string): string {
  const { host, port } = emulatorHost('FIREBASE_FUNCTIONS_EMULATOR_HOST', 5001);
  return `http://${host}:${port}/${PROJECT_ID}/${REGION}/${name}`;
}

function b64urlJson(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

function fakeIdToken(uid: string, claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    sub: uid,
    iat: now,
    exp: now + 3600,
    firebase: { sign_in_provider: 'anonymous' },
    ...claims,
  };
  return `${b64urlJson({ alg: 'none', typ: 'JWT' })}.${b64urlJson(payload)}.debug`;
}

function signedInUser(label: string, claims: Record<string, unknown> = {}): TestAuth {
  const uid = `w_${unique(label)}`.slice(0, 40);
  return { uid, idToken: fakeIdToken(uid, claims) };
}

function adminUser(): TestAuth {
  const uid = `admin${unique('u')}`.slice(0, 40);
  return {
    uid,
    idToken: fakeIdToken(uid, {
      email: ADMIN_EMAIL,
      email_verified: true,
      firebase: { sign_in_provider: 'password' },
    }),
  };
}

async function callCallable<T>(name: string, data: unknown, auth?: TestAuth): Promise<T> {
  const response = await fetch(callableUrl(name), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(auth ? { Authorization: `Bearer ${auth.idToken}` } : {}),
    },
    body: JSON.stringify({ data }),
  });
  const body = await response.json() as { result?: T; error?: { status?: string; message?: string } };
  if (!response.ok || body.error) {
    throw new CallableHttpError(
      String(body.error?.status ?? response.status).toLowerCase().replace(/_/g, '-'),
      String(body.error?.message ?? response.statusText),
    );
  }
  return body.result as T;
}

async function withAdminDb<T>(fn: (db: Firestore) => Promise<T>): Promise<T> {
  let result: T | undefined;
  await testEnv.withSecurityRulesDisabled(async (ctx) => {
    result = await fn(ctx.firestore() as unknown as Firestore);
  });
  return result as T;
}

async function adminDocData(path: string): Promise<Record<string, unknown> | null> {
  return withAdminDb(async (db) => {
    const snap = await getDoc(doc(db, path));
    return snap.exists() ? snap.data() : null;
  });
}

async function adminCollectionCount(path: string): Promise<number> {
  return withAdminDb(async (db) => (await getDocs(collection(db, path))).size);
}

const baseActions = { codec: 'r3', count: 1, towerIds: [], data: '0123' };

async function seedReplayRun(options: {
  runId: string;
  replayToken: string;
  map?: string;
  diff?: string;
  freeplay?: boolean;
  daily?: string;
  weekly?: string;
  gauntlet?: string;
  cashEarned?: number;
  kills?: number;
  wave?: number;
  actionMismatch?: boolean;
}): Promise<void> {
  const map = options.map ?? 'orbital';
  const diff = options.diff ?? 'easy';
  const cashEarned = options.cashEarned ?? 1200;
  const kills = options.kills ?? 40;
  const wave = options.wave ?? 5;
  const actionHash = options.actionMismatch ? '00000000' : replayActionHash(baseActions);
  await withAdminDb(async (db) => {
    await setDoc(doc(db, 'runs', options.runId), {
      schemaVersion: 3,
      runId: options.runId,
      replayTokenHash: replayTokenHash(options.replayToken),
      createdAt: 1_000,
      endedAt: 61_000,
      build: 'callables-emulator-test',
      chunkCount: 0,
      eventCount: baseActions.count,
      manifest: {
        chunkEventCounts: [],
        actionHash,
        complete: true,
      },
      summary: {
        callsign: 'CALL',
        wave,
        kills,
        credits: cashEarned,
        cashEarned,
        coresLeft: 20,
        durationS: 60,
        freeplay: options.freeplay ?? false,
        map,
        diff,
        outcome: 'victory',
        ...(options.daily ? { daily: options.daily } : {}),
        ...(options.weekly ? { weekly: options.weekly } : {}),
        ...(options.gauntlet ? { gauntlet: options.gauntlet } : {}),
      },
      setup: {
        map,
        mapName: 'Orbital Relay',
        mapHash: '1234abcd',
        diff,
        diffName: 'Recruit',
        seed: 1234,
        startingCash: 500,
        startingLives: 20,
        availableTowerIds: ['pulse'],
        balanceVersion: 'callables-emulator-test',
        replayEngine: 3,
      },
      actions: baseActions,
      final: {},
    });
  });
}

function scoreEntry(user: TestAuth, seeded: { runId: string; replayToken: string }, patch: Record<string, unknown> = {}) {
  return {
    name: 'CALL',
    cash: 1000,
    kills: 40,
    wave: 5,
    freeplay: false,
    ts: Date.now(),
    uid: user.uid,
    runId: seeded.runId,
    replayToken: seeded.replayToken,
    ...patch,
  };
}

/** An honest run that ranks on a campaign board: the bot's Carousel Recruit win. */
function makeRealRunBundle(): RunUploadBundle {
  return campaignWinBundle();
}

/** The public board a run's summary belongs on (campaign or freeplay). */
function boardOf(bundle: RunUploadBundle): string {
  const summary = bundle.run.summary;
  return `${summary.map}_${summary.diff}${summary.freeplay ? '_fp' : ''}`;
}

// Like makeRealRunBundle but with a real legal tower placement, so a tampered-ACTION
// (not just tampered-summary) divergence can be exercised on the real callable.
function makeRunWithPlacement(): RunUploadBundle {
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 4242, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    let placed = false;
    for (let y = 40; y < 680 && !placed; y += 28) {
      for (let x = 40; x < 1240 && !placed; x += 28) {
        if (!game.canPlace({ x, y })) continue;
        placed = !!game.placeTower(TOWER_MAP.pulse, { x, y });
      }
    }
    assert.equal(placed, true, 'placement fixture must legally place a tower');
    game.startWave();
    for (let i = 0; i < 8_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i += 1) {
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    return game.buildRunUploadBundle('VERIFYPLACE', 'callables-emulator-test');
  } finally {
    setBalanceDoc(null);
  }
}

function makeRealDailyRunBundle(dateKey = '2026-06-01'): RunUploadBundle {
  const challenge = dailyChallengeForDate(dateKey);
  const map = ALL_MAPS.find((candidate) => candidate.id === challenge.mapId) ?? ALL_MAPS[0];
  const diff = DIFFICULTIES.find((candidate) => candidate.id === challenge.diffId) ?? DIFFICULTIES[1];
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    const game = new Game(map, diff, { seed: 5252, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    game.startDailyChallenge(challenge);
    game.startWave();
    for (let i = 0; i < 8_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i += 1) {
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    return game.buildRunUploadBundle('DAILYVERIFY', 'callables-emulator-test');
  } finally {
    setBalanceDoc(null);
  }
}

function currentIsoWeekId(now = new Date()): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `weekly-${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

/**
 * Record an honest run the way a player posts one: the expert balance bot plays
 * at 4x with the client's own recorder until the run ends, and the upload bundle
 * is what the client would send. `prepare` starts a daily, weekly or gauntlet run
 * before the first wave. The server can re-play it, so a submission of it must
 * verify and its true values are the summary's.
 */
function makeExpertRunBundle(
  mapId: string,
  diffId: string,
  seed: number,
  prepare: (game: Game) => void = () => undefined,
): RunUploadBundle {
  const map = ALL_MAPS.find((candidate) => candidate.id === mapId) ?? ALL_MAPS[0];
  const diff = DIFFICULTIES.find((candidate) => candidate.id === diffId) ?? DIFFICULTIES[0];
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    const game = new Game(map, diff, { seed, lifetimeKills: 1_000_000 });
    prepare(game);
    game.paused = false;
    game.setSpeed(4);
    game.autoNext = true;
    const bot = new Bot(game, 'expert', () => 0.3);
    const dt = 1 / 20;
    let idle = 0;
    for (let i = 0; i < 400_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i += 1) {
      bot.act(game.time);
      if (game.phase === 'build') {
        idle += dt;
        if (idle > 2) { idle = 0; game.startWave(); }
      }
      game.update(dt);
    }
    assert.ok(game.phase === 'gameover' || game.phase === 'victory', 'expert fixture run must end');
    assert.ok(game.towers.length > 0 && game.totalKills > 0, 'expert fixture run must build and fight');
    return game.buildRunUploadBundle('EXPERT', 'callables-emulator-test');
  } finally {
    setBalanceDoc(null);
  }
}

/** The leaderboard values of a non-freeplay run: the larger of cash earned and
 *  credits banked, its kills and the wave it reached. */
function trueScore(bundle: RunUploadBundle): { cash: number; kills: number; wave: number } {
  const summary = bundle.run.summary;
  return { cash: Math.max(summary.cashEarned, summary.credits), kills: summary.kills, wave: summary.wave };
}

/** The entry the client submits for a finished run (GameScreen's score entry). */
function runScoreEntry(user: TestAuth, bundle: RunUploadBundle, replayToken: string, patch: Record<string, unknown> = {}) {
  const summary = bundle.run.summary;
  return scoreEntry(user, { runId: bundle.run.runId, replayToken }, {
    name: 'EXPERT',
    cash: summary.cashEarned,
    kills: summary.kills,
    wave: summary.wave,
    freeplay: false,
    ...patch,
  });
}

async function seedRunBundle(bundle: RunUploadBundle, rowId: string, options: { replayToken?: string; seedBoardRow?: boolean; ownerUid?: string } = {}): Promise<void> {
  await withAdminDb(async (db) => {
    await setDoc(doc(db, 'config/balance'), LIVE_BALANCE_DOC);
    const runDoc = options.replayToken
      ? { ...bundle.run, replayTokenHash: replayTokenHash(options.replayToken) }
      : bundle.run;
    await setDoc(doc(db, 'runs', bundle.run.runId), runDoc);
    for (const chunk of bundle.chunks) {
      await setDoc(doc(db, 'runs', bundle.run.runId, 'chunks', `c${chunk.chunk}`), chunk);
    }
    if (options.ownerUid) {
      await setDoc(doc(db, 'runOwners', bundle.run.runId), { schemaVersion: 1, uid: options.ownerUid, runId: bundle.run.runId, createdAt: 1 });
    }
    if (options.seedBoardRow ?? true) {
      await setDoc(doc(db, `boards/${boardOf(bundle)}/scores`, rowId), {
        name: 'VERIFY',
        cash: bundle.run.summary.cashEarned,
        kills: bundle.run.summary.kills,
        wave: bundle.run.summary.wave,
        freeplay: false,
        ts: Date.now(),
        uid: `w_${unique('verifyrow')}`.slice(0, 40),
        runId: bundle.run.runId,
      });
    }
  });
}

/** Seed a Protocol run's leg replays and post its score the way the final debrief does. */
async function postProtocol(user: TestAuth, week: string, legs: RunUploadBundle[]): Promise<SubmitResult> {
  const replayToken = `tok_${unique('protocol')}`;
  for (const leg of legs) await seedRunBundle(leg, 'unused', { replayToken, seedBoardRow: false });
  const finalRun = legs[legs.length - 1].run;
  return callCallable<SubmitResult>('submitGauntletProtocolScore', {
    week,
    runIds: legs.map((leg) => leg.run.runId),
    entry: scoreEntry(user, { runId: finalRun.runId, replayToken }, {
      cash: finalRun.summary.cashEarned,
      kills: finalRun.summary.kills,
      wave: finalRun.summary.wave,
      freeplay: false,
      gauntlet: week,
    }),
  }, user);
}

async function assertCallableError(fn: () => Promise<unknown>, expectedCode: string): Promise<void> {
  await assert.rejects(
    fn,
    (error: unknown) => {
      const code = typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : '';
      return code === expectedCode || code === `functions/${expectedCode}`;
    },
  );
}

async function waitForRowVerify(path: string, verdict: VerifyRunResult['verdict'], attempts = 30): Promise<Record<string, unknown> | null> {
  for (let i = 0; i < attempts; i += 1) {
    const row = await adminDocData(path);
    if (row?.verify === verdict) return row;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return adminDocData(path);
}

before(async () => {
  testEnv = await initializeTestEnvironment({ projectId: PROJECT_ID });
});

beforeEach(async () => {
  await testEnv.clearFirestore();
});

after(async () => {
  await testEnv.cleanup();
});

describe('callable score submission', () => {
  test('submitScore accepts a manifest-backed replay and stores canonical score values', async () => {
    const user = signedInUser('scorehappy');
    const replayToken = `tok_${unique('score')}`;
    const bundle = campaignWinBundle();
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const truth = trueScore(bundle);

    const result = await callCallable<SubmitResult>('submitScore', {
      board: CAMPAIGN_WIN.board,
      entry: runScoreEntry(user, bundle, replayToken),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    assert.deepEqual(result.accepted_values, truth);

    const row = await adminDocData(`boards/${CAMPAIGN_WIN.board}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.uid, user.uid);
    assert.equal(row?.cash, truth.cash);
    assert.equal(row?.runId, bundle.run.runId);
  });

  test("a typed name is replaced with the player's generated callsign, not rejected; a generated one is kept", async () => {
    const typed = signedInUser('nametyped');
    const typedToken = `tok_${unique('nametyped')}`;
    const typedRun = campaignWinBundle();
    await seedRunBundle(typedRun, 'unused', { replayToken: typedToken, seedBoardRow: false });
    const typedResult = await callCallable<SubmitResult>('submitScore', {
      board: CAMPAIGN_WIN.board,
      entry: runScoreEntry(typed, typedRun, typedToken, { name: 'Real Name Here' }),
    }, typed);
    assert.equal(typedResult.accepted, true, typedResult.reason ?? '');
    const typedRow = await adminDocData(`boards/${CAMPAIGN_WIN.board}/scores/${typed.uid}_${typedRun.run.runId}`);
    assert.equal(typedRow?.name, callsignForSeed(typed.uid));
    assert.ok(isGeneratedCallsign(typedRow?.name));

    const picked = signedInUser('namepicked');
    const pickedToken = `tok_${unique('namepicked')}`;
    const pickedRun = campaignWinBundle();
    await seedRunBundle(pickedRun, 'unused', { replayToken: pickedToken, seedBoardRow: false });
    const pickedResult = await callCallable<SubmitResult>('submitScore', {
      board: CAMPAIGN_WIN.board,
      entry: runScoreEntry(picked, pickedRun, pickedToken, { name: 'COBALT WARDEN 27' }),
    }, picked);
    assert.equal(pickedResult.accepted, true, pickedResult.reason ?? '');
    const pickedRow = await adminDocData(`boards/${CAMPAIGN_WIN.board}/scores/${picked.uid}_${pickedRun.run.runId}`);
    assert.equal(pickedRow?.name, 'COBALT WARDEN 27');
  });

  test('submitDailyScore accepts a daily challenge replay and writes the daily board', async () => {
    const user = signedInUser('dailyhappy');
    const dateKey = new Date().toISOString().slice(0, 10);
    const challenge = dailyChallengeForDate(dateKey);
    const dailyId = challenge.id;
    const replayToken = `tok_${unique('daily')}`;
    const bundle = makeExpertRunBundle(challenge.mapId, challenge.diffId, 5252, (game) => game.startDailyChallenge(challenge));
    assert.equal(bundle.run.summary.daily, dailyId);
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const truth = trueScore(bundle);

    const result = await callCallable<SubmitResult>('submitDailyScore', {
      dailyId,
      entry: runScoreEntry(user, bundle, replayToken, { daily: dailyId }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    assert.deepEqual(result.accepted_values, truth);

    const row = await adminDocData(`dailyBoards/${dailyId}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.daily, dailyId);
    assert.equal(row?.freeplay, false);
    assert.equal(row?.cash, truth.cash);
  });

  test('submitWeeklyScore accepts a weekly mutation replay and writes the weekly board', async () => {
    const user = signedInUser('weeklyhappy');
    const weeklyId = currentIsoWeekId();
    const challenge = weeklyChallengeForId(weeklyId);
    assert.ok(challenge, `no weekly challenge for ${weeklyId}`);
    const replayToken = `tok_${unique('weekly')}`;
    const bundle = makeExpertRunBundle(challenge.mapId, challenge.diffId, 6262, (game) => game.startWeeklyChallenge(challenge));
    assert.equal(bundle.run.summary.weekly, weeklyId);
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const truth = trueScore(bundle);

    const result = await callCallable<SubmitResult>('submitWeeklyScore', {
      weeklyId,
      entry: runScoreEntry(user, bundle, replayToken, { weekly: weeklyId }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    assert.deepEqual(result.accepted_values, truth);

    const row = await adminDocData(`weeklyBoards/${weeklyId}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.weekly, weeklyId);
    assert.equal(row?.freeplay, false);
    assert.equal(row?.cash, truth.cash);
  });

  test('submitGauntletScore accepts a crowned gauntlet replay and writes the gauntlet board', async () => {
    const user = signedInUser('gauntlethappy');
    const week = currentIsoWeekId();
    const crowned = {
      week,
      runId: 'r_championseed0001',
      callsign: 'ETHAN',
      map: CAMPAIGN_WIN.map,
      diff: CAMPAIGN_WIN.diff,
      seed: CAMPAIGN_WIN.seed,
      wave: 60,
      kills: 6000,
    };
    await withAdminDb(async (db) => {
      await setDoc(doc(db, 'config/weeklyGauntlet'), crowned);
    });
    const replayToken = `tok_${unique('gauntlet')}`;
    // The client seeds the champion's run and records the crowned doc (GameScreen).
    const bundle = campaignWinBundle({ key: `champion:${week}`, prepare: (game) => game.setGauntletChallenge(crowned) });
    assert.equal(bundle.run.summary.gauntlet, week);
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });

    const result = await callCallable<SubmitResult>('submitGauntletScore', {
      week,
      entry: runScoreEntry(user, bundle, replayToken, { gauntlet: week }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    assert.deepEqual(result.accepted_values, trueScore(bundle));
    const row = await adminDocData(`gauntletBoards/${week}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.gauntlet, week);
    assert.equal(row?.freeplay, false);
  });

  test('submitGauntletProtocolScore accepts a verified three-leg chain and stores aggregate totals', async (t) => {
    // The bots cannot win Protocol legs 2 and 3 from real banks, so the honest chain
    // here is a leg 1 win and a leg 2 overrun; tests/functions/protocol-chain.test.ts
    // covers the three-leg rules. A week whose leg 1 map the bot cannot win has no chain.
    const week = winnableProtocolWeek();
    if (!week) {
      t.skip('the test bot cannot win leg 1 on this or last week\'s first map');
      return;
    }
    const legs = protocolTwoLegBundles(week);
    assert.ok(legs);
    const user = signedInUser('protocolhappy');
    const result = await postProtocol(user, week, legs);

    assert.equal(result.accepted, true, result.reason ?? '');
    const totals = legs.reduce((acc, bundle) => {
      acc.cash += bundle.run.summary.cashEarned;
      acc.kills += bundle.run.summary.kills;
      acc.wave += bundle.run.summary.wave;
      return acc;
    }, { cash: 0, kills: 0, wave: 0 });
    assert.deepEqual(result.accepted_values, totals);
    const gauntletRunId = legs[0].run.setup.gauntletProtocol?.gauntletRunId ?? '';
    const row = await adminDocData(`gauntletProtocolBoards/${week}/scores/${user.uid}_${gauntletRunId}`);
    assert.equal(row?.gauntlet, week);
    assert.equal(row?.cash, totals.cash);
    assert.deepEqual(row?.gauntletRunIds, legs.map((bundle) => bundle.run.runId));
    assert.equal(row?.name, callsignForSeed(user.uid), 'the typed CALL name is replaced');
  });

  test('submitGauntletProtocolScore accepts a run overrun in leg 1, posted with its one leg', async () => {
    const week = currentGauntletProtocolId();
    const leg = protocolOverrunBundle(week);
    const user = signedInUser('protocoloverrun');
    const result = await postProtocol(user, week, [leg]);
    assert.equal(result.accepted, true, result.reason ?? '');
    const gauntletRunId = leg.run.setup.gauntletProtocol?.gauntletRunId ?? '';
    const row = await adminDocData(`gauntletProtocolBoards/${week}/scores/${user.uid}_${gauntletRunId}`);
    assert.deepEqual(row?.gauntletRunIds, [leg.run.runId]);
    assert.equal(row?.wave, leg.run.summary.wave);
  });

  test('submitGauntletProtocolScore rejects a tampered leg bank', async (t) => {
    const week = winnableProtocolWeek();
    if (!week) {
      t.skip('the test bot cannot win leg 1 on this or last week\'s first map');
      return;
    }
    // leg 2 is played, and re-plays, from a bank one credit above the real one
    const legs = protocolTwoLegBundles(week, { bankDelta: 1 });
    assert.ok(legs);
    const user = signedInUser('protocolbankbad');
    const result = await postProtocol(user, week, legs);

    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'bank-mismatch');
    const gauntletRunId = legs[0].run.setup.gauntletProtocol?.gauntletRunId ?? '';
    assert.equal(await adminDocData(`gauntletProtocolBoards/${week}/scores/${user.uid}_${gauntletRunId}`), null);
  });

  test('submitGauntletProtocolScore rejects a leg 1 that did not start from the leg 1 bank', async () => {
    const week = currentGauntletProtocolId();
    setBalanceDoc(LIVE_BALANCE_DOC);
    let leg: RunUploadBundle;
    try {
      leg = playProtocolLeg(week, `gp_${unique('forged')}`.slice(0, 40), 1, 7, {
        credits: 90_000_000, cores: 150, relicIds: [],
      }, null).buildRunUploadBundle('PROTO', 'callables-emulator-test');
    } finally {
      setBalanceDoc(null);
    }
    assert.equal(leg.run.summary.outcome, 'gameover');
    const user = signedInUser('protocolforged');
    const result = await postProtocol(user, week, [leg]);
    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'leg-start-mismatch');
  });

  test('submitGauntletProtocolScore refuses more than three leg IDs before reading any replay', async () => {
    const user = signedInUser('protocolids');
    const ids = [runId('a'), runId('b'), runId('c'), runId('d')];
    await assertCallableError(() => callCallable('submitGauntletProtocolScore', {
      week: currentGauntletProtocolId(),
      runIds: ids,
      entry: scoreEntry(user, { runId: ids[2], replayToken: `tok_${unique('ids')}` }, { gauntlet: currentGauntletProtocolId() }),
    }, user), 'invalid-argument');
  });

  test('submitScore rejects tampered replay manifests without writing a board row', async () => {
    const user = signedInUser('manifestmismatch');
    const replayToken = `tok_${unique('badmanifest')}`;
    const seeded = { runId: runId('badmanifest'), replayToken };
    await seedReplayRun({ ...seeded, actionMismatch: true });

    const result = await callCallable<SubmitResult>('submitScore', {
      board: 'orbital_easy',
      entry: scoreEntry(user, seeded),
    }, user);

    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'manifest-mismatch');
    assert.equal(await adminDocData(`boards/orbital_easy/scores/${user.uid}_${seeded.runId}`), null);
  });

  test('submitScore requires Firebase Auth', async () => {
    const replayToken = `tok_${unique('unauth')}`;
    const seeded = { runId: runId('unauth'), replayToken };

    await assertCallableError(
      () => callCallable('submitScore', {
        board: 'orbital_easy',
        entry: {
          ...scoreEntry({ uid: 'w_unauthenticated', idToken: '' }, seeded),
        },
      }),
      'unauthenticated',
    );
  });
});

describe('feedback callables', () => {
  test('submitFeedback returns a receipt token and fetchFeedbackReplies returns only matching replies', async () => {
    const user = signedInUser('feedbackroundtrip');
    const receipt = await callCallable<FeedbackSubmitResult>('submitFeedback', {
      uid: user.uid,
      text: 'The pause menu needs a contrast pass.',
      ctx: 'settings',
    }, user);

    assert.equal(receipt.accepted, true);
    assert.match(receipt.id ?? '', /^[A-Za-z0-9_-]{8,80}$/);
    assert.match(receipt.token ?? '', /^[A-Za-z0-9_-]{16,128}$/);

    await withAdminDb(async (db) => {
      await updateDoc(doc(db, `feedback/${receipt.id}`), {
        status: 'replied',
        reply: 'Acknowledged.',
        replyTs: 1234,
        repliedBy: 'admin',
      });
    });

    const wrongToken = await callCallable<FeedbackRepliesResult>('fetchFeedbackReplies', {
      receipts: [{ id: receipt.id, token: 'abcdefghijklmnop' }],
    });
    assert.deepEqual(wrongToken.replies, []);

    const replies = await callCallable<FeedbackRepliesResult>('fetchFeedbackReplies', {
      receipts: [{ id: receipt.id, token: receipt.token }],
    });

    assert.equal(replies.replies.length, 1);
    assert.equal(replies.replies[0].id, receipt.id);
    assert.equal(replies.replies[0].ctx, 'settings');
    assert.equal(replies.replies[0].reply, 'Acknowledged.');
    assert.equal(replies.replies[0].status, 'replied');
  });

  test('submitFeedback returns rate-limited after the per-user window is exhausted', async () => {
    const user = signedInUser('feedbackratelimit');
    const results: FeedbackSubmitResult[] = [];

    for (let i = 0; i < 9; i += 1) {
      results.push(await callCallable<FeedbackSubmitResult>('submitFeedback', {
        uid: user.uid,
        text: `rate limit sample ${i}`,
        ctx: 'rate-limit-test',
      }, user));
    }

    assert.equal(results.slice(0, 8).every((result) => result.accepted), true);
    assert.deepEqual(results[8], { accepted: false, reason: 'rate-limited' });
    assert.equal(await adminCollectionCount('feedback'), 8);
  });

  test('feedback sent after the player deleted their data is refused and stores nothing', async () => {
    const user = signedInUser('feedbackdeleted');
    const deletion = await callCallable<DeleteResult>('deleteMyData', {}, user);
    assert.equal(deletion.ok, true, (deletion.errors ?? []).join('; '));
    const receipt = await callCallable<FeedbackSubmitResult>('submitFeedback', {
      uid: user.uid,
      text: 'sent from a tab that was still open',
      ctx: 'settings',
    }, user);
    assert.deepEqual(receipt, { accepted: false, reason: 'player-deleted' });
    assert.equal(await adminCollectionCount('feedback'), 0);
  });

  test('a cosmetic bought while the player\'s data is being deleted is refused and grants nothing', async () => {
    const user = signedInUser('grantdeleted');
    const deletion = await callCallable<DeleteResult>('deleteMyData', {}, user);
    assert.equal(deletion.ok, true, (deletion.errors ?? []).join('; '));
    // a wallet that is still there while the marker is
    await withAdminDb(async (db) => {
      await setDoc(doc(db, `entitlements/${user.uid}`), { schemaVersion: 1, uid: user.uid, cosmeticIds: [], salvageBalance: 1000, salvageSpent: 0 });
    });
    const requestId = `req_${unique('grantdeleted')}`;
    await assertCallableError(
      () => callCallable('purchaseCosmeticEntitlement', { cosmeticId: 'palette-ember', requestId }, user),
      'failed-precondition',
    );
    assert.equal(await adminDocData(`entitlements/${user.uid}/grants/${requestId}`), null);
    assert.deepEqual((await adminDocData(`entitlements/${user.uid}`))?.cosmeticIds, []);
  });
});

describe('verifyRun callable', () => {
  test('admin can verify a real Game-generated replay and annotate board rows', async () => {
    const bundle = makeRealRunBundle();
    const rowId = `verify-${unique('ok')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.runId, bundle.run.runId);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
    assert.equal(result.rowsUpdated, 1);

    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${rowId}`);
    assert.equal(row?.verify, 'verified');
    assert.ok(row?.verifyTs);
    assert.equal(await adminDocData(`runVerificationReasons/${bundle.run.runId}`), null);
  });

  test('admin verifyRun records unverifiable reason docs for tampered action data', async () => {
    const bundle = cloneBundle(makeRealRunBundle());
    bundle.run.actions.data = `${bundle.run.actions.data}0`;
    const rowId = `verify-${unique('badaction')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'unverifiable');
    assert.match(result.reason ?? '', /action hash|manifest/i);
    assert.equal(result.rowsUpdated, 1);

    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${rowId}`);
    assert.equal(row?.verify, 'unverifiable');

    const reason = await adminDocData(`runVerificationReasons/${bundle.run.runId}`);
    assert.equal(reason?.verdict, 'unverifiable');
    assert.match(String(reason?.reason ?? ''), /action hash|manifest/i);
  });

  test('admin verifyRun records divergent reason docs for tampered summaries', async () => {
    const bundle = cloneBundle(makeRealRunBundle());
    bundle.run.summary.kills += 1;
    const rowId = `verify-${unique('bad')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'divergent');
    assert.equal(result.rowsUpdated, 1);

    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${rowId}`);
    assert.equal(row?.verify, 'divergent');

    const reason = await adminDocData(`runVerificationReasons/${bundle.run.runId}`);
    assert.equal(reason?.verdict, 'divergent');
    assert.equal(reason?.reason, 'summary.kills');
  });

  test('admin verifyRun records divergent for a re-signed impossible player action', async () => {
    // A coherent-but-dishonest replay: place a legal tower, then move that placement
    // onto Orbital Relay's blocked center and re-sign the manifest, so the callable
    // re-simulates and rejects the impossible action as divergent (not merely a hash
    // mismatch). Proves tamper->divergent on the REAL server code via an ACTION, not
    // just a summary field.
    const bundle = cloneBundle(makeRunWithPlacement());
    const events = decodeReplayActionBundle(bundle.run.actions, bundle.chunks);
    const placement = events.find((event) => event.type === 'tower_place');
    assert.ok(placement, 'placement fixture must contain a tower_place action');
    placement.x = 640;
    placement.y = 360;
    const rootCount = bundle.run.actions.count;
    const towerIds = bundle.run.actions.towerIds;
    bundle.run.actions = encodeReplayActions(events.slice(0, rootCount), { towerIds });
    bundle.chunks = bundle.chunks.map((chunk, index) => ({
      ...chunk,
      actions: encodeReplayActions(events.slice(rootCount + index * 650, rootCount + (index + 1) * 650), { towerIds }),
    }));
    bundle.run.manifest = buildRunManifest(bundle.run.actions, bundle.chunks);

    const rowId = `verify-${unique('badaction')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'divergent', result.reason ?? '');
    assert.equal(result.rowsUpdated, 1);

    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${rowId}`);
    assert.equal(row?.verify, 'divergent');

    const reason = await adminDocData(`runVerificationReasons/${bundle.run.runId}`);
    assert.equal(reason?.verdict, 'divergent');
  });

  test('verifyRun rejects forged balance snapshots before re-simulation', async () => {
    const bundle = cloneBundle(makeRealRunBundle());
    bundle.run.setup.balance = { ...LIVE_BALANCE_DOC, towers: { pulse: { damageMult: 1.25 } } };
    const rowId = `verify-${unique('forgedbalance')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'unverifiable');
    assert.equal(result.reason, 'snapshot not authentic');
    const reason = await adminDocData(`runVerificationReasons/${bundle.run.runId}`);
    assert.equal(reason?.reason, 'snapshot not authentic');
  });

  test('verifyRun rejects forged daily snapshots before re-simulation', async () => {
    const bundle = cloneBundle(makeRealDailyRunBundle('2026-06-01'));
    assert.ok(bundle.run.setup.daily);
    bundle.run.setup.daily = { ...bundle.run.setup.daily, title: 'Forged Daily' };
    const rowId = `verify-${unique('forgeddaily')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'unverifiable');
    assert.equal(result.reason, 'snapshot not authentic');
    const reason = await adminDocData(`runVerificationReasons/${bundle.run.runId}`);
    assert.equal(reason?.reason, 'snapshot not authentic');
  });

  test('verifyRun rejects a daily snapshot smuggled onto a non-daily run', async () => {
    const bundle = cloneBundle(makeRealRunBundle());
    assert.equal(bundle.run.summary.daily ?? '', '');
    const donor = makeRealDailyRunBundle('2026-06-01');
    // setupReplayGame applies setup.daily whenever present; a campaign run must
    // never be allowed to re-simulate under smuggled daily rules/boons.
    bundle.run.setup.daily = donor.run.setup.daily;
    const rowId = `verify-${unique('smuggleddaily')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'unverifiable');
    assert.equal(result.reason, 'snapshot not authentic');
  });

  test('verifyRun requires snapshot presence to mirror the live balance doc', async () => {
    // Snapshot present while no live doc would exist is covered by symmetry:
    // here the run drops its snapshot while config/balance IS published.
    const bundle = cloneBundle(makeRealRunBundle());
    assert.ok(bundle.run.setup.balance);
    delete bundle.run.setup.balance;
    const rowId = `verify-${unique('droppedbalance')}`;
    await seedRunBundle(bundle, rowId);

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'unverifiable');
    assert.equal(result.reason, 'snapshot not authentic');
  });

  test('verifyRun verifies identity-balance runs when no live balance doc exists', async () => {
    // Prod runs with an unpublished config/balance record NO snapshot; the
    // authenticity gate must treat matching absence as authentic, not reject
    // every honest run (symmetry check, not unconditional presence).
    const bundle = campaignWinBundle({ balance: false });
    assert.equal('balance' in bundle.run.setup, false);
    const rowId = `verify-${unique('identitybal')}`;
    await seedRunBundle(bundle, rowId);
    try {
      await withAdminDb(async (db) => { await deleteDoc(doc(db, 'config/balance')); });
      const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());
      assert.equal(result.verdict, 'verified', result.reason ?? '');
    } finally {
      await withAdminDb(async (db) => { await setDoc(doc(db, 'config/balance'), LIVE_BALANCE_DOC); });
    }
  });

  test('post-accept verification marks an honest authenticated score as verified', async () => {
    const user = signedInUser('postacceptverify');
    const replayToken = `tok_${unique('postaccept')}`;
    const bundle = makeRealRunBundle();
    await seedRunBundle(bundle, `unused-${unique('postaccept')}`, { replayToken, seedBoardRow: false });

    const result = await callCallable<SubmitResult>('submitScore', {
      board: boardOf(bundle),
      entry: scoreEntry(user, { runId: bundle.run.runId, replayToken }, {
        cash: bundle.run.summary.cashEarned,
        kills: bundle.run.summary.kills,
        wave: bundle.run.summary.wave,
      }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    const rowPath = `boards/${boardOf(bundle)}/scores/${user.uid}_${bundle.run.runId}`;
    const row = await waitForRowVerify(rowPath, 'verified');
    assert.equal(row?.verify, 'verified');
  });

  test('verifyRun answers with what happened to each row, not only with the replay', async () => {
    // the loss re-plays exactly, but a campaign board ranks wins only
    const bundle = campaignLossBundle();
    const rowId = `verify-${unique('rows')}`;
    await seedRunBundle(bundle, rowId);
    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());
    assert.equal(result.verdict, 'divergent');
    assert.equal(result.reason, 'board-ineligible');
    assert.deepEqual(result.rows, [{ board: 'boards/orbital_easy', verdict: 'divergent', reason: 'board-ineligible' }]);
  });

  test('verifyRun reports a held Gauntlet Protocol row when the chain fails', async () => {
    const week = currentGauntletProtocolId();
    setBalanceDoc(LIVE_BALANCE_DOC);
    let leg: RunUploadBundle;
    try {
      leg = playProtocolLeg(week, `gp_${unique('verifychain')}`.slice(0, 40), 1, 7, {
        credits: 90_000_000, cores: 150, relicIds: [],
      }, null).buildRunUploadBundle('PROTO', 'callables-emulator-test');
    } finally {
      setBalanceDoc(null);
    }
    await seedRunBundle(leg, 'unused', { seedBoardRow: false });
    const rowPath = `gauntletProtocolBoards/${week}/scores/w_chainrow1_gp`;
    await withAdminDb(async (db) => {
      await setDoc(doc(db, rowPath), {
        name: 'PROTO', cash: 1, kills: 1, wave: 1, freeplay: false, ts: 1, uid: 'w_chainrow1', runId: leg.run.runId,
        gauntlet: week, gauntletRunId: leg.run.setup.gauntletProtocol?.gauntletRunId, gauntletRunIds: [leg.run.runId], verify: 'verified',
      });
    });
    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: leg.run.runId }, adminUser());
    assert.equal(result.verdict, 'divergent', 'the leg re-plays, but its chain does not start from the leg 1 bank');
    assert.equal(result.reason, 'leg-start-mismatch');
    assert.deepEqual(result.rows, [{ board: `gauntletProtocolBoards/${week}`, verdict: 'divergent', reason: 'leg-start-mismatch' }]);
    assert.equal((await adminDocData(rowPath))?.cash, undefined);
  });

  test('re-verification rewrites a row\'s meta line from the re-simulation, or drops it', async () => {
    const junk = 'Visit example.com for free credits';
    const win = campaignWinBundle();
    const winRow = `verify-${unique('metawin')}`;
    await seedRunBundle(win, winRow);
    const bank = campaignWinThenTwoBanks().banks[0];
    const bankRow = `verify-${unique('metabank')}`;
    await seedRunBundle(bank, bankRow);
    await withAdminDb(async (db) => {
      await updateDoc(doc(db, `boards/${boardOf(win)}/scores/${winRow}`), { meta: junk });
      await updateDoc(doc(db, `boards/${boardOf(bank)}/scores/${bankRow}`), { meta: junk });
    });
    setBalanceDoc(LIVE_BALANCE_DOC);
    let simulatedLine: string | undefined;
    try {
      simulatedLine = reSimulate(cloneBundle(bank)).meta;
    } finally {
      setBalanceDoc(null);
    }
    assert.ok(simulatedLine, 'a freeplay run has a modifier line');

    assert.equal((await callCallable<VerifyRunResult>('verifyRun', { runId: win.run.runId }, adminUser())).verdict, 'verified');
    assert.equal((await callCallable<VerifyRunResult>('verifyRun', { runId: bank.run.runId }, adminUser())).verdict, 'verified');
    assert.equal((await adminDocData(`boards/${boardOf(win)}/scores/${winRow}`))?.meta, undefined, 'a campaign run has no modifier line');
    assert.equal((await adminDocData(`boards/${boardOf(bank)}/scores/${bankRow}`))?.meta, simulatedLine);
  });

  test('verifyRun is admin-only', async () => {
    await assertCallableError(
      () => callCallable('verifyRun', { runId: runId('verifydenied') }, signedInUser('verifydenied')),
      'permission-denied',
    );
  });
});

/** Upload a replay the way a signed-in player's client does: one batch through
 *  firestore.rules (owner record, run doc, chunks), against the live balance doc.
 *  An `older` client wrote a per-player owner index instead of the owner record. */
async function uploadAsPlayer(user: TestAuth, bundle: RunUploadBundle, replayToken: string, client: 'current' | 'older' = 'current'): Promise<void> {
  await withAdminDb(async (db) => { await setDoc(doc(db, 'config/balance'), LIVE_BALANCE_DOC); });
  const db = testEnv.authenticatedContext(user.uid).firestore() as unknown as Firestore;
  const batch = writeBatch(db);
  if (client === 'older') {
    batch.set(doc(db, 'replayOwners', user.uid, 'runs', bundle.run.runId), {
      schemaVersion: 1, uid: user.uid, runId: bundle.run.runId, createdAt: bundle.run.createdAt, build: bundle.run.build,
    });
  } else {
    batch.set(doc(db, 'runOwners', bundle.run.runId), { schemaVersion: 1, uid: user.uid, runId: bundle.run.runId, createdAt: serverTimestamp() });
  }
  batch.set(doc(db, 'runs', bundle.run.runId), { ...bundle.run, replayTokenHash: replayTokenHash(replayToken) });
  for (const chunk of bundle.chunks) batch.set(doc(db, 'runs', bundle.run.runId, 'chunks', `c${chunk.chunk}`), chunk);
  await batch.commit();
}

function globalTopRunIds(top: Record<string, unknown> | null): string[] {
  const rows = [...((top?.campaign ?? []) as Array<{ runId?: string }>), ...((top?.freeplay ?? []) as Array<{ runId?: string }>)];
  return rows.map((row) => String(row.runId ?? ''));
}

describe('only verified scores are public', () => {
  test('a forged summary posted through the rules never reaches a board ranking or the global top', async () => {
    // Read-only finding made real: the summary is client-written, checkReplay derived
    // the "canonical" score from it, and the post-accept re-simulation only annotated
    // the row. An honest replay with an inflated cashEarned must not rank anywhere.
    const user = signedInUser('forger');
    const replayToken = `tok_${unique('forged')}`;
    const bundle = cloneBundle(makeRealRunBundle());
    bundle.run.summary.cashEarned = 5_000_000;
    bundle.run.summary.credits = 5_000_000;
    await uploadAsPlayer(user, bundle, replayToken);

    const result = await callCallable<SubmitResult>('submitScore', {
      board: boardOf(bundle),
      entry: scoreEntry(user, { runId: bundle.run.runId, replayToken }, {
        cash: 5_000_000,
        kills: bundle.run.summary.kills,
        wave: bundle.run.summary.wave,
      }),
    }, user);

    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'replay-divergent');
    assert.equal(result.held, true);
    assert.equal(result.detail, undefined, 'a divergent run gets no detail');
    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.cash, undefined, 'a divergent row must carry no rank fields');
    assert.equal(row?.verify, 'divergent');
    assert.equal(globalTopRunIds(await adminDocData('aggregates/globalTop')).includes(bundle.run.runId), false);
    assert.equal((await adminDocData(`runVerificationReasons/${bundle.run.runId}`))?.verdict, 'divergent');
  });

  test('the operator reason doc names the boards a run\'s rows are on, never a player', async () => {
    const user = signedInUser('reasonpaths');
    const replayToken = `tok_${unique('reasonpaths')}`;
    const bundle = cloneBundle(makeRealRunBundle());
    bundle.run.summary.kills += 1;
    await uploadAsPlayer(user, bundle, replayToken);
    const result = await callCallable<SubmitResult>('submitScore', {
      board: boardOf(bundle),
      entry: runScoreEntry(user, bundle, replayToken),
    }, user);
    assert.equal(result.reason, 'replay-divergent');
    const reason = await adminDocData(`runVerificationReasons/${bundle.run.runId}`);
    assert.equal(reason?.rowCount, 1);
    assert.deepEqual(reason?.boardPaths, [`boards/${boardOf(bundle)}`]);
    assert.equal(JSON.stringify(reason).includes(user.uid), false, 'no row ID, which carries the uid');
  });

  test('an honest replay posted through the rules lands verified on its board and the global top', async () => {
    const user = signedInUser('honest');
    const replayToken = `tok_${unique('honest')}`;
    const bundle = makeRealRunBundle();
    await uploadAsPlayer(user, bundle, replayToken);

    const result = await callCallable<SubmitResult>('submitScore', {
      board: boardOf(bundle),
      entry: scoreEntry(user, { runId: bundle.run.runId, replayToken }, {
        cash: bundle.run.summary.cashEarned,
        kills: bundle.run.summary.kills,
        wave: bundle.run.summary.wave,
      }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    // read immediately: the verdict must be settled before the callable returns
    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.verify, 'verified');
    assert.equal(row?.cash, result.accepted_values?.cash);
    const top = await adminDocData('aggregates/globalTop');
    const entry = ((top?.campaign ?? []) as Array<Record<string, unknown>>).find((r) => r.runId === bundle.run.runId);
    assert.equal(entry?.verify, 'verified');
  });

  test('an honest run the server cannot verify is held and the player is told why', async () => {
    // A client whose boot fetch of config/balance timed out plays under identity
    // balance and records no snapshot, while the live doc exists: unverifiable.
    const user = signedInUser('heldhonest');
    const replayToken = `tok_${unique('held')}`;
    const bundle = cloneBundle(makeRealRunBundle());
    delete bundle.run.setup.balance;
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });

    const result = await callCallable<SubmitResult>('submitScore', {
      board: boardOf(bundle),
      entry: scoreEntry(user, { runId: bundle.run.runId, replayToken }, {
        cash: bundle.run.summary.cashEarned,
        kills: bundle.run.summary.kills,
        wave: bundle.run.summary.wave,
      }),
    }, user);

    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'replay-unverifiable');
    assert.equal(result.held, true);
    assert.equal(result.detail, 'outdated-client');
    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.cash, undefined, 'a held row must carry no rank fields');
    assert.deepEqual(row?.held, trueScore(bundle));
  });

  test('a divergent re-verification pulls an already-published run from its board and the global top', async () => {
    const bundle = cloneBundle(makeRealRunBundle());
    bundle.run.summary.kills += 1;
    const rowId = `legacy-${unique('divergent')}`;
    await seedRunBundle(bundle, rowId);
    const keep = { name: 'KEEP', cash: 10, kills: 1, wave: 1, freeplay: false, ts: 1, uid: 'w_keeprow1', runId: 'r_keeprow00001', board: 'orbital_easy' };
    await withAdminDb(async (db) => {
      await setDoc(doc(db, 'aggregates/globalTop'), {
        schemaVersion: 1,
        campaign: [{ ...keep }, { name: 'VERIFY', cash: 9, kills: 1, wave: 1, freeplay: false, ts: 2, uid: 'w_legacy01', runId: bundle.run.runId, board: 'orbital_easy' }],
        freeplay: [],
      });
    });

    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());

    assert.equal(result.verdict, 'divergent');
    const row = await adminDocData(`boards/${boardOf(bundle)}/scores/${rowId}`);
    assert.equal(row?.cash, undefined);
    assert.equal((row?.held as Record<string, unknown> | undefined)?.cash, bundle.run.summary.cashEarned);
    assert.deepEqual(globalTopRunIds(await adminDocData('aggregates/globalTop')), [keep.runId]);
  });
});

/** A campaign win from starting credits live play never gives: the recorder is told
 *  the forged bank, so the replay itself is consistent and re-plays cleanly. */
function forgedStartWinBundle(): RunUploadBundle {
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 8642, lifetimeKills: 0, availableTowerIds: TOWERS.map((tower) => tower.id) });
    game.paused = false;
    game.speed = 4;
    game.credits = 500_000;
    game.recorder.setStartingResources(game.credits, game.lives);
    const ids = ['prismarr', 'gauss', 'sunspear', 'tesla', 'rail', 'missile', 'cryo', 'emp'];
    let placed = 0;
    for (let y = 40; y < 680 && placed < 36; y += 56) {
      for (let x = 40; x < 1240 && placed < 36; x += 56) {
        if (!game.canPlace({ x, y })) continue;
        const tower = game.placeTower(TOWER_MAP[ids[placed % ids.length]], { x, y });
        if (!tower) continue;
        for (let i = 0; i < 6; i++) game.upgradeTower(tower, 0);
        for (let i = 0; i < 4; i++) game.upgradeTower(tower, 1);
        placed++;
      }
    }
    game.startWave();
    for (let i = 0; i < 500_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i++) {
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    assert.equal(game.phase, 'victory');
    return game.buildRunUploadBundle('FORGED', 'callables-emulator-test');
  } finally {
    setBalanceDoc(null);
  }
}

/** A Daily Challenge run that also starts a Gauntlet Protocol leg from a bank of its
 *  own choosing. Live play starts one mode per run; nothing is built, so it is overrun. */
function dailyAndProtocolBundle(challenge: ReturnType<typeof dailyChallengeForDate>): RunUploadBundle {
  const map = ALL_MAPS.find((candidate) => candidate.id === challenge.mapId) ?? ALL_MAPS[0];
  const diff = DIFFICULTIES.find((candidate) => candidate.id === challenge.diffId) ?? DIFFICULTIES[0];
  const week = currentGauntletProtocolId();
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    const game = new Game(map, diff, { seed: 7171, lifetimeKills: 1_000_000 });
    game.startDailyChallenge(challenge);
    game.startGauntletProtocolLeg({
      week,
      gauntletRunId: `gp_${unique('twomodes')}`.slice(0, 40),
      leg: 1,
      route: gauntletProtocolRouteForWeek(week).route,
      startingCredits: 90_000_000,
      startingCores: 20,
      relicIds: [],
    });
    game.paused = false;
    game.speed = 4;
    for (let i = 0; i < 400_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i++) {
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    assert.equal(game.phase, 'gameover');
    return game.buildRunUploadBundle('TWOMODES', 'callables-emulator-test');
  } finally {
    setBalanceDoc(null);
  }
}

/** Monday 00:00 UTC of the ISO week containing `now`. */
function isoWeekStartMs(now = new Date()): number {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  d.setUTCDate(d.getUTCDate() - (d.getUTCDay() || 7) + 1);
  return d.getTime();
}

describe('what a run may post, judged from its re-simulation', () => {
  test('a campaign loss cannot post to a campaign board', async () => {
    const user = signedInUser('campaignloss');
    const replayToken = `tok_${unique('loss')}`;
    const bundle = campaignLossBundle();
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitScore', { board: 'orbital_easy', entry: runScoreEntry(user, bundle, replayToken) }, user);
    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'board-ineligible');
    assert.equal(await adminDocData(`boards/orbital_easy/scores/${user.uid}_${bundle.run.runId}`), null);
  });

  test('a freeplay run cannot post to a campaign board', async () => {
    const user = signedInUser('freeplayoncampaign');
    const replayToken = `tok_${unique('fponcampaign')}`;
    const bank = campaignWinThenTwoBanks().banks[0];
    await seedRunBundle(bank, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitScore', { board: CAMPAIGN_WIN.board, entry: runScoreEntry(user, bank, replayToken) }, user);
    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'board-ineligible');
    assert.equal(await adminDocData(`boards/${CAMPAIGN_WIN.board}/scores/${user.uid}_${bank.run.runId}`), null);
  });

  test('re-verifying a row on a board its run is not eligible for holds the row', async () => {
    const bundle = campaignLossBundle();
    const rowId = `verify-${unique('ineligible')}`;
    await seedRunBundle(bundle, rowId);
    const result = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());
    assert.equal(result.rowsUpdated, 1);
    const row = await adminDocData(`boards/orbital_easy/scores/${rowId}`);
    assert.equal(row?.cash, undefined, 'an ineligible row carries no rank fields');
    assert.equal(row?.verify, 'divergent');
    assert.equal((await adminDocData(`runVerificationReasons/${bundle.run.runId}`))?.reason, 'board-ineligible');
  });

  test('a run that did not start with the credits live play gives is held', async () => {
    const user = signedInUser('forgedstart');
    const replayToken = `tok_${unique('forgedstart')}`;
    const bundle = forgedStartWinBundle();
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitScore', { board: 'orbital_easy', entry: runScoreEntry(user, bundle, replayToken) }, user);
    assert.equal(result.accepted, false);
    assert.equal(result.held, true);
    const row = await adminDocData(`boards/orbital_easy/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.cash, undefined);
    assert.equal((await adminDocData(`runVerificationReasons/${bundle.run.runId}`))?.reason, 'starting resources not authentic');
  });

  test('a Champion Gauntlet run on another seed than the crowned one is held', async () => {
    const user = signedInUser('championseed');
    const week = currentIsoWeekId();
    const crowned = { week, runId: 'r_championseed0002', callsign: 'CHAMP', map: CAMPAIGN_WIN.map, diff: CAMPAIGN_WIN.diff, seed: 1234, wave: 50, kills: 900 };
    await withAdminDb(async (db) => { await setDoc(doc(db, 'config/weeklyGauntlet'), crowned); });
    const replayToken = `tok_${unique('championseed')}`;
    // the crowned doc is recorded, but the run is played on the fixture's own seed
    const bundle = campaignWinBundle({ key: `champion-other-seed:${week}`, prepare: (game) => game.setGauntletChallenge(crowned) });
    assert.notEqual(bundle.run.setup.seed, crowned.seed);
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitGauntletScore', { week, entry: runScoreEntry(user, bundle, replayToken, { gauntlet: week }) }, user);
    assert.equal(result.accepted, false);
    assert.equal(result.held, true);
  });

  test('a Champion Gauntlet run verifies against the crowned doc as the crown callable writes it', async () => {
    const user = signedInUser('championdoc');
    const week = currentIsoWeekId();
    const crowned = { week, runId: 'r_championseed0001', callsign: 'ETHAN', map: CAMPAIGN_WIN.map, diff: CAMPAIGN_WIN.diff, seed: CAMPAIGN_WIN.seed, wave: 60, kills: 6000 };
    await withAdminDb(async (db) => { await setDoc(doc(db, 'config/weeklyGauntlet'), { ...crowned, crownedAt: Date.now(), source: 'callable' }); });
    const replayToken = `tok_${unique('championdoc')}`;
    // the client plays the sanitized doc it reads (loadRemoteWeeklyGauntlet)
    const bundle = campaignWinBundle({ key: `champion:${week}`, prepare: (game) => game.setGauntletChallenge(crowned) });
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitGauntletScore', { week, entry: runScoreEntry(user, bundle, replayToken, { gauntlet: week }) }, user);
    assert.equal(result.accepted, true, result.reason ?? '');
  });

  test('a weekly run under a live override verifies', async () => {
    const user = signedInUser('weeklyoverride');
    const weeklyId = currentIsoWeekId();
    const plain = weeklyChallengeForId(weeklyId);
    assert.ok(plain);
    const overrideDoc = {
      week: weeklyId,
      twistIds: ['rushHour', 'glassCannon', 'thrifty'],
      boonId: ['salvageCache', 'abilityRecharge', 'doublePickups'].find((id) => id !== plain.boon.id),
      note: 'callables test override',
    };
    await withAdminDb(async (db) => { await setDoc(doc(db, 'config/weeklyOverride'), overrideDoc); });
    const challenge = weeklyChallengeForId(weeklyId, sanitizeWeeklyOverrideDoc(overrideDoc));
    assert.ok(challenge);
    assert.notEqual(challenge.boon.id, plain.boon.id, 'the override must change the challenge');
    const replayToken = `tok_${unique('weeklyoverride')}`;
    const bundle = makeExpertRunBundle(challenge.mapId, challenge.diffId, 6363, (game) => game.startWeeklyChallenge(challenge));
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitWeeklyScore', { weeklyId, entry: runScoreEntry(user, bundle, replayToken, { weekly: weeklyId }) }, user);
    assert.equal(result.accepted, true, result.reason ?? '');
  });

  test('a client-written meta line never reaches a board row', async () => {
    const user = signedInUser('metaline');
    const replayToken = `tok_${unique('meta')}`;
    const bundle = campaignWinBundle();
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitScore', {
      board: CAMPAIGN_WIN.board,
      entry: runScoreEntry(user, bundle, replayToken, { meta: 'Visit example.com for free credits' }),
    }, user);
    assert.equal(result.accepted, true, result.reason ?? '');
    const row = await adminDocData(`boards/${CAMPAIGN_WIN.board}/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.meta, undefined);
  });

  test('a run that names two modes never ranks on a challenge board', async () => {
    const challenge = dailyChallengeForDate(new Date().toISOString().slice(0, 10));
    const bundle = dailyAndProtocolBundle(challenge);
    assert.equal(bundle.run.summary.daily, challenge.id);
    assert.ok(bundle.run.setup.gauntletProtocol && bundle.run.summary.gauntlet);
    const user = signedInUser('twomodes');
    const replayToken = `tok_${unique('twomodes')}`;
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitDailyScore', {
      dailyId: challenge.id,
      entry: runScoreEntry(user, bundle, replayToken, { daily: challenge.id }),
    }, user);
    assert.equal(result.accepted, false);
    const rowPath = `dailyBoards/${challenge.id}/scores/${user.uid}_${bundle.run.runId}`;
    assert.equal((await adminDocData(rowPath))?.cash, undefined, 'no ranked row');
    // and re-verification refuses it before re-simulating
    await withAdminDb(async (db) => {
      await setDoc(doc(db, rowPath), { name: 'TWO', cash: 1, kills: 1, wave: 1, freeplay: false, ts: 1, uid: user.uid, runId: bundle.run.runId, daily: challenge.id });
    });
    const verify = await callCallable<VerifyRunResult>('verifyRun', { runId: bundle.run.runId }, adminUser());
    assert.equal(verify.verdict, 'unverifiable');
    assert.equal(verify.reason, 'run names more than one mode');
    assert.equal((await adminDocData(rowPath))?.cash, undefined);
  });

  test('a ninth score call in a minute is refused before any replay is read', async () => {
    const user = signedInUser('ratelimitfirst');
    const results: SubmitResult[] = [];
    for (let i = 0; i < 9; i++) {
      results.push(await callCallable<SubmitResult>('submitScore', {
        board: CAMPAIGN_WIN.board,
        entry: scoreEntry(user, { runId: runId(`missing${i}`), replayToken: `tok_${unique('missing')}` }),
      }, user));
    }
    assert.deepEqual(results.slice(0, 8).map((r) => r.reason), Array(8).fill('no-replay'));
    assert.equal(results[8].reason, 'rate-limited');
  });
});

describe('one run, several posts', () => {
  test('a campaign win and two freeplay banks of one run each verify on their own board', async () => {
    const user = signedInUser('winbanks');
    const { win, banks, runId: logical } = campaignWinThenTwoBanks();
    assert.equal(win.run.runId, logical, 'the first post keeps the run ID');
    assert.deepEqual(banks.map((bank) => bank.run.runId), [`${logical}-2`, `${logical}-3`]);
    const posts = [
      { bundle: win, board: CAMPAIGN_WIN.board, patch: {} },
      { bundle: banks[0], board: `${CAMPAIGN_WIN.board}_fp`, patch: { freeplay: true, checkpoint: true } },
      { bundle: banks[1], board: `${CAMPAIGN_WIN.board}_fp`, patch: { freeplay: true, checkpoint: true } },
    ];
    for (const post of posts) {
      const replayToken = `tok_${unique('post')}`;
      await uploadAsPlayer(user, post.bundle, replayToken);
      const result = await callCallable<SubmitResult>('submitScore', { board: post.board, entry: runScoreEntry(user, post.bundle, replayToken, post.patch) }, user);
      assert.equal(result.accepted, true, `${post.bundle.run.runId}: ${result.reason ?? ''}`);
    }
    const winRow = await adminDocData(`boards/${CAMPAIGN_WIN.board}/scores/${user.uid}_${logical}`);
    assert.equal(winRow?.verify, 'verified');
    for (const bank of banks) {
      const row = await adminDocData(`boards/${CAMPAIGN_WIN.board}_fp/scores/${user.uid}_${bank.run.runId}_w${bank.run.summary.wave}`);
      assert.equal(row?.verify, 'verified');
      assert.equal(row?.runId, bank.run.runId);
      assert.ok(typeof row?.meta === 'string' && row.meta.length > 0, 'the server writes the freeplay line');
    }
    const top = await adminDocData('aggregates/globalTop');
    assert.deepEqual(((top?.campaign ?? []) as Array<{ runId?: string }>).map((row) => row.runId), [logical]);
    assert.deepEqual(((top?.freeplay ?? []) as Array<{ runId?: string }>).map((row) => row.runId), [`${logical}-3`], 'one entry per run, its strongest bank');
  });

  test('a banked freeplay run from an older client is held with the reload notice', async () => {
    const user = signedInUser('olderbank');
    const replayToken = `tok_${unique('olderbank')}`;
    // an older client let each bank raise the run's end multiplier
    const bank = campaignWinThenTwoBanks().banks[1];
    bank.run.summary.scoreMultiplierEnd = (bank.run.summary.scoreMultiplierEnd ?? 1) + 0.3;
    await uploadAsPlayer(user, bank, replayToken, 'older');
    const result = await callCallable<SubmitResult>('submitScore', {
      board: `${CAMPAIGN_WIN.board}_fp`,
      entry: runScoreEntry(user, bank, replayToken, { freeplay: true, checkpoint: true }),
    }, user);
    assert.equal(result.accepted, false);
    assert.equal(result.held, true);
    assert.equal(result.detail, 'outdated-client');
  });

  test('a freeplay bank stores its cash at the multiplier the game showed when it was banked', async () => {
    const user = signedInUser('bankmult');
    const replayToken = `tok_${unique('bankmult')}`;
    const { banks, shown } = campaignWinThenTwoBanks();
    const bank = banks[0];
    const summary = bank.run.summary;
    assert.notEqual(shown[0], summary.scoreMultiplierEnd ?? 1, 'the panel shows the relic and mutators, which the recorded end multiplier leaves out');
    const expected = Math.floor(Math.max(summary.cashEarned, summary.credits) * shown[0]);
    await uploadAsPlayer(user, bank, replayToken);
    const result = await callCallable<SubmitResult>('submitScore', {
      board: `${CAMPAIGN_WIN.board}_fp`,
      entry: runScoreEntry(user, bank, replayToken, { freeplay: true, checkpoint: true }),
    }, user);
    assert.equal(result.accepted, true, result.reason ?? '');
    assert.equal(result.accepted_values?.cash, expected);
    const row = await adminDocData(`boards/${CAMPAIGN_WIN.board}_fp/scores/${user.uid}_${bank.run.runId}_w${summary.wave}`);
    assert.equal(row?.cash, expected);
    const top = await adminDocData('aggregates/globalTop');
    assert.equal(((top?.freeplay ?? []) as Array<{ runId?: string; cash?: number }>).find((r) => r.runId === bank.run.runId)?.cash, expected);
  });

  test('a freeplay bank taken during a wave is held, and the player is told to reload', async () => {
    const user = signedInUser('midwavebank');
    const replayToken = `tok_${unique('midwavebank')}`;
    const bank = campaignWinThenMidWaveBank();
    assert.equal(bank.run.summary.outcome, 'abandoned');
    assert.equal(bank.run.summary.phase, 'wave');
    await uploadAsPlayer(user, bank, replayToken);
    const result = await callCallable<SubmitResult>('submitScore', {
      board: `${CAMPAIGN_WIN.board}_fp`,
      entry: runScoreEntry(user, bank, replayToken, { freeplay: true, checkpoint: true }),
    }, user);
    assert.equal(result.accepted, false);
    assert.equal(result.held, true);
    assert.equal(result.reason, 'board-ineligible');
    assert.equal(result.detail, 'outdated-client');
    const row = await adminDocData(`boards/${CAMPAIGN_WIN.board}_fp/scores/${user.uid}_${bank.run.runId}_w${bank.run.summary.wave}`);
    assert.equal(row?.cash, undefined);
    assert.equal((await adminDocData(`runVerificationReasons/${bank.run.runId}`))?.reason, 'bank-not-between-waves');
  });

  test('a replay uploaded the way an older client does still verifies', async () => {
    const user = signedInUser('olderclient');
    const replayToken = `tok_${unique('older')}`;
    const bundle = campaignWinBundle();
    await uploadAsPlayer(user, bundle, replayToken, 'older');
    const result = await callCallable<SubmitResult>('submitScore', { board: CAMPAIGN_WIN.board, entry: runScoreEntry(user, bundle, replayToken) }, user);
    assert.equal(result.accepted, true, result.reason ?? '');
  });
});

describe('deleting a player', () => {
  test('a player cannot delete another player\'s replay by writing analytics or checkpoints for it', async () => {
    const victim = signedInUser('delvictim');
    const other = signedInUser('delother');
    const bundle = campaignWinBundle();
    await seedRunBundle(bundle, 'unused', { replayToken: `tok_${unique('victim')}`, seedBoardRow: false, ownerUid: victim.uid });
    const id = bundle.run.runId;
    await withAdminDb(async (db) => {
      // docs the other player's own client may write under its uid, naming this run
      await setDoc(doc(db, `runAnalytics/${id}`), { uid: other.uid });
      await setDoc(doc(db, `runCheckpoints/${id}/chunks/c0`), { uid: other.uid });
      await setDoc(doc(db, `replayOwners/${other.uid}/runs/${id}`), { schemaVersion: 1, uid: other.uid, runId: id, createdAt: 1, build: 'callables-emulator-test' });
    });
    await callCallable<DeleteResult>('deleteMyData', {}, other);
    assert.notEqual(await adminDocData(`runs/${id}`), null, 'the victim\'s replay stays');
    assert.notEqual(await adminDocData(`runOwners/${id}`), null);
  });

  test('a score sent after the player deleted their data never reaches a board', async () => {
    const user = signedInUser('afterdelete');
    const replayToken = `tok_${unique('afterdelete')}`;
    const bundle = campaignWinBundle();
    const deletion = await callCallable<DeleteResult>('deleteMyData', {}, user);
    assert.equal(deletion.ok, true, (deletion.errors ?? []).join('; '));
    // a replay that reached the database while the deletion ran
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const result = await callCallable<SubmitResult>('submitScore', { board: CAMPAIGN_WIN.board, entry: runScoreEntry(user, bundle, replayToken) }, user);
    assert.equal(result.accepted, false);
    assert.equal(await adminDocData(`boards/${CAMPAIGN_WIN.board}/scores/${user.uid}_${bundle.run.runId}`), null);
    assert.equal(globalTopRunIds(await adminDocData('aggregates/globalTop')).includes(bundle.run.runId), false);
  });

  test('deleting a Protocol player removes every leg of their run', async () => {
    const uid = `w_${unique('legs')}`.slice(0, 40);
    const legs = [runId('leg1'), runId('leg2'), runId('leg3')];
    for (const leg of legs) await seedReplayRun({ runId: leg, replayToken: `tok_${unique('leg')}`, gauntlet: currentIsoWeekId() });
    await withAdminDb(async (db) => {
      for (const leg of legs) await setDoc(doc(db, 'runOwners', leg), { schemaVersion: 1, uid, runId: leg, createdAt: 1 });
      await setDoc(doc(db, `gauntletProtocolBoards/${currentIsoWeekId()}/scores/${uid}_gp_legs`), {
        name: 'LEGS', cash: 1, kills: 1, wave: 3, freeplay: false, ts: 1, uid, runId: legs[2], gauntlet: currentIsoWeekId(), gauntletRunId: 'gp_legs', gauntletRunIds: legs, verify: 'verified',
      });
    });
    const result = await callCallable<DeleteResult>('deleteMyData', { uid }, adminUser());
    assert.equal(result.ok, true, (result.errors ?? []).join('; '));
    for (const leg of legs) assert.equal(await adminDocData(`runs/${leg}`), null, `${leg} is deleted`);
  });

  test('a row kept while a replay waits for review is off the rankings', async () => {
    const uid = `w_${unique('keptrow')}`.slice(0, 40);
    const [unproven, posted] = [runId('keptleg1'), runId('keptleg2')];
    for (const leg of [unproven, posted]) await seedReplayRun({ runId: leg, replayToken: `tok_${unique('kept')}`, gauntlet: currentIsoWeekId() });
    const rowPath = `gauntletProtocolBoards/${currentIsoWeekId()}/scores/${uid}_gp_kept`;
    await withAdminDb(async (db) => {
      // only the posted leg is proven the player's: the other has no owner record
      await setDoc(doc(db, 'runOwners', posted), { schemaVersion: 1, uid, runId: posted, createdAt: 1 });
      await setDoc(doc(db, rowPath), {
        name: 'KEPT', cash: 7, kills: 5, wave: 3, freeplay: false, ts: 1, uid, runId: posted, gauntlet: currentIsoWeekId(), gauntletRunId: 'gp_kept', gauntletRunIds: [unproven, posted], verify: 'verified',
      });
    });
    const result = await callCallable<DeleteResult>('deleteMyData', { uid }, adminUser());
    assert.equal(result.ok, false);
    assert.equal(result.deleted.skippedRuns, 1);
    const row = await adminDocData(rowPath);
    assert.deepEqual(row?.gauntletRunIds, [unproven, posted], 'the row stays as the proof');
    for (const key of ['cash', 'kills', 'wave']) assert.equal(key in (row ?? {}), false, `${key} no longer ranks the row`);
    assert.deepEqual(row?.held, { cash: 7, kills: 5, wave: 3 });
  });

  test('a row an unfinished deletion kept never ranks again, even after the marker expired', async () => {
    const user = signedInUser('keptexpired');
    const replayToken = `tok_${unique('keptexpired')}`;
    const bundle = campaignWinBundle();
    const rid = bundle.run.runId;
    const unproven = runId('keptunproven');
    const rowPath = `boards/${CAMPAIGN_WIN.board}/scores/${user.uid}_${rid}`;
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    await seedReplayRun({ runId: unproven, replayToken: `tok_${unique('keptunproven')}` });
    const row = { name: 'KEPT', cash: 9_000_000, kills: 5, wave: 50, freeplay: false, ts: isoWeekStartMs() - 2 * 86_400_000, uid: user.uid, runId: rid, verify: 'verified' };
    await withAdminDb(async (db) => {
      // the second leg has no owner record, so the deletion stays unfinished and the row stays as its proof
      await setDoc(doc(db, rowPath), { ...row, gauntletRunIds: [rid, unproven] });
      await setDoc(doc(db, 'aggregates/globalTop'), { schemaVersion: 1, campaign: [{ ...row, board: CAMPAIGN_WIN.board }], freeplay: [] });
      // the replay itself is another player's record, so this deletion leaves it in place
      await setDoc(doc(db, 'runOwners', rid), { schemaVersion: 1, uid: 'w_someoneelse1', runId: rid, createdAt: 1 });
    });
    const deletion = await callCallable<DeleteResult>('deleteMyData', { uid: user.uid }, adminUser());
    assert.equal(deletion.ok, false);
    assert.equal(globalTopRunIds(await adminDocData('aggregates/globalTop')).includes(rid), false);
    await withAdminDb((db) => setDoc(doc(db, `deletedPlayers/${user.uid}`), { schemaVersion: 1, expiresAt: new Date(Date.now() - 1000) }));

    const verified = await callCallable<{ verdict: string; rowsUpdated: number; rows: Array<{ verdict: string; reason?: string }> }>('verifyRun', { runId: rid }, adminUser());
    assert.equal(verified.rowsUpdated, 0);
    assert.deepEqual(verified.rows.map((r) => [r.verdict, r.reason]), [['unverifiable', 'player-deleted']]);
    const kept = await adminDocData(rowPath);
    assert.ok(kept, 'the row stays as the proof');
    for (const key of ['cash', 'kills', 'wave']) assert.equal(key in (kept ?? {}), false, `${key} does not come back`);
    assert.equal(globalTopRunIds(await adminDocData('aggregates/globalTop')).includes(rid), false);

    const crowned = await callCallable<{ published: boolean; gauntlet?: { runId: string } }>('crownWeeklyGauntlet', { week: currentIsoWeekId() }, adminUser());
    assert.notEqual(crowned.gauntlet?.runId, rid, 'the row cannot be crowned');
  });

  test('calls made while a player is being deleted leave no rate counter behind', async () => {
    const user = signedInUser('counterdelete');
    const deletion = await callCallable<DeleteResult>('deleteMyData', {}, user);
    assert.equal(deletion.ok, true, (deletion.errors ?? []).join('; '));
    const bundle = campaignWinBundle();
    const score = await callCallable<SubmitResult>('submitScore', { board: CAMPAIGN_WIN.board, entry: runScoreEntry(user, bundle, `tok_${unique('counterdelete')}`) }, user);
    assert.equal(score.reason, 'player-deleted');
    const feedback = await callCallable<{ accepted: boolean; reason?: string }>('submitFeedback', { text: 'hello', ctx: 'test', uid: user.uid }, user);
    assert.equal(feedback.reason, 'player-deleted');
    assert.equal(await adminDocData(`rateLimits/${user.uid}`), null);
    assert.equal(await adminDocData(`rateLimits/feedback_${user.uid}`), null);
  });

  test('a replay the player uploaded is deleted even when it never reached a board', async () => {
    const uid = `w_${unique('unposted')}`.slice(0, 40);
    const rid = runId('unposted');
    await seedReplayRun({ runId: rid, replayToken: `tok_${unique('unposted')}` });
    await withAdminDb(async (db) => { await setDoc(doc(db, 'runOwners', rid), { schemaVersion: 1, uid, runId: rid, createdAt: 1 }); });
    const result = await callCallable<DeleteResult>('deleteMyData', { uid }, adminUser());
    assert.equal(result.ok, true, (result.errors ?? []).join('; '));
    assert.equal(await adminDocData(`runs/${rid}`), null);
    assert.equal(await adminDocData(`runOwners/${rid}`), null);
  });

  test('a player being erased is passed over for the next verified row', async () => {
    const [erased, next] = [runId('crownerased'), runId('crownnext')];
    await seedReplayRun({ runId: next, replayToken: `tok_${unique('crownnext')}` });
    const row = (uid: string, rid: string, wave: number) => ({
      name: 'CROWN', cash: 999, kills: 10, wave, freeplay: false, ts: isoWeekStartMs() - 3 * 86_400_000, uid, runId: rid, verify: 'verified',
    });
    await withAdminDb(async (db) => {
      // Its replay is already gone; the row still reads as verified.
      await setDoc(doc(db, 'deletedPlayers/w_crownerased'), { schemaVersion: 1, expiresAt: new Date('9999-01-01T00:00:00Z') });
      await setDoc(doc(db, 'boards/orbital_easy/scores/crown-erased'), row('w_crownerased', erased, 999));
      await setDoc(doc(db, 'boards/orbital_easy/scores/crown-next'), row('w_crownnext', next, 998));
    });
    const result = await callCallable<{ published: boolean; gauntlet?: { runId: string } }>('crownWeeklyGauntlet', { week: currentIsoWeekId() }, adminUser());
    assert.equal(result.gauntlet?.runId, next);
    await withAdminDb(async (db) => {
      await deleteDoc(doc(db, 'boards/orbital_easy/scores/crown-erased'));
      await deleteDoc(doc(db, 'boards/orbital_easy/scores/crown-next'));
    });
  });

  test('crowning a champion writes no operator identity to the public doc', async () => {
    const rid = runId('champion');
    await seedReplayRun({ runId: rid, replayToken: `tok_${unique('champion')}` });
    await withAdminDb(async (db) => {
      await setDoc(doc(db, 'boards/orbital_easy/scores/champion-row'), {
        name: 'CHAMP', cash: 999, kills: 10, wave: 50, freeplay: false, ts: isoWeekStartMs() - 3 * 86_400_000, uid: 'w_champion1', runId: rid, verify: 'verified',
      });
    });
    const result = await callCallable<{ published: boolean }>('crownWeeklyGauntlet', { week: currentIsoWeekId() }, adminUser());
    assert.equal(result.published, true);
    const crowned = await adminDocData('config/weeklyGauntlet');
    assert.equal(crowned?.runId, rid);
    assert.equal('crownedBy' in (crowned ?? {}), false);
    assert.equal(JSON.stringify(crowned).includes('@'), false);
  });
});

describe('deleteMyData callable', () => {
  test('deletes corroborated user data and reports uncorroborated owner rows as skippedRuns', async () => {
    const targetUid = `w_${unique('delete')}`.slice(0, 40);
    const goodRunId = runId('deletegood');
    const skippedRunId = runId('deleteskip');

    await seedReplayRun({ runId: goodRunId, replayToken: `tok_${unique('good')}` });
    await seedReplayRun({ runId: skippedRunId, replayToken: `tok_${unique('skip')}` });
    await withAdminDb(async (db) => {
      await setDoc(doc(db, 'boards/orbital_easy/scores/delete-row'), {
        name: 'DEL',
        cash: 100,
        kills: 2,
        wave: 3,
        freeplay: false,
        ts: 1,
        uid: targetUid,
        runId: goodRunId,
      });
      await setDoc(doc(db, `replayOwners/${targetUid}/runs/${goodRunId}`), {
        schemaVersion: 1,
        uid: targetUid,
        runId: goodRunId,
        createdAt: 1,
        build: 'callables-emulator-test',
      });
      await setDoc(doc(db, `replayOwners/${targetUid}/runs/${skippedRunId}`), {
        schemaVersion: 1,
        uid: targetUid,
        runId: skippedRunId,
        createdAt: 1,
        build: 'callables-emulator-test',
      });
      await setDoc(doc(db, 'telemetry/delete-row'), { uid: targetUid, ts: 1, kind: 'final' });
      await setDoc(doc(db, 'feedback/delete-row'), {
        uid: targetUid,
        text: 'delete me',
        ts: 1,
        ctx: 'privacy',
        status: 'open',
        replyTokenHash: 'a'.repeat(64),
      });
      await setDoc(doc(db, `runAnalytics/${goodRunId}`), { uid: targetUid });
      await setDoc(doc(db, `rateLimits/${targetUid}`), { windowStart: 1, count: 1 });
      await setDoc(doc(db, `rateLimits/feedback_${targetUid}`), { windowStart: 1, count: 1 });
    });

    const result = await callCallable<DeleteResult>('deleteMyData', { uid: targetUid }, adminUser());

    // the uncorroborated replay is left for the operator, so the deletion is not complete
    assert.equal(result.ok, false);
    assert.equal(result.uid, targetUid);
    assert.deepEqual(result.errors, ['runArtifacts: 1 replay left for operator review']);
    assert.equal(result.deleted.telemetry, 1);
    assert.equal(result.deleted.runAnalytics, 1);
    // the left replay keeps its pointer, so a retry finds it again
    assert.equal(result.deleted.replayOwners, 1);
    assert.equal(result.deleted.boardScores, 1);
    assert.equal(result.deleted.feedback, 1);
    assert.equal(result.deleted.runs, 1);
    assert.equal(result.deleted.rateLimits, 2);
    assert.equal(result.deleted.skippedRuns, 1);
    const expiry = ((await adminDocData(`deletedPlayers/${targetUid}`))?.expiresAt as { toMillis(): number }).toMillis() - Date.now();
    assert.ok(expiry > 365 * 86_400_000, 'the marker of an unfinished deletion does not expire');

    assert.equal(await adminDocData(`runs/${goodRunId}`), null);
    assert.notEqual(await adminDocData(`runs/${skippedRunId}`), null);
    assert.equal(await adminDocData(`replayOwners/${targetUid}/runs/${goodRunId}`), null);
    assert.notEqual(await adminDocData(`replayOwners/${targetUid}/runs/${skippedRunId}`), null);
    assert.equal(await adminDocData('boards/orbital_easy/scores/delete-row'), null);
  });

  test('a deletion whose marker cannot be written stops before erasing anything', async () => {
    // Firestore reserves document IDs of the form __name__, so this uid's marker cannot be written.
    const targetUid = `__${unique('m')}__`.slice(0, 40);
    assert.match(targetUid, /^[A-Za-z0-9_-]{6,40}$/);
    await withAdminDb(async (db) => {
      await setDoc(doc(db, 'telemetry/marker-keep'), { uid: targetUid, ts: 1, kind: 'final' });
      await setDoc(doc(db, 'feedback/marker-keep'), { uid: targetUid, text: 'keep me', ts: 1, ctx: 'privacy', status: 'open', replyTokenHash: 'a'.repeat(64) });
      await setDoc(doc(db, 'runAnalytics/r_markerkeep01'), { uid: targetUid });
    });
    const result = await callCallable<DeleteResult>('deleteMyData', { uid: targetUid }, adminUser());
    assert.equal(result.ok, false);
    assert.equal(result.errors?.length, 1, (result.errors ?? []).join('; '));
    assert.match(result.errors?.[0] ?? '', /^deletionMarker: /);
    assert.notEqual(await adminDocData('telemetry/marker-keep'), null);
    assert.notEqual(await adminDocData('feedback/marker-keep'), null);
    assert.notEqual(await adminDocData('runAnalytics/r_markerkeep01'), null);
  });
});

/** A real anonymous account in the Auth emulator, so account deletion is observable. */
async function anonymousAuthUser(): Promise<TestAuth> {
  const { host, port } = emulatorHost('FIREBASE_AUTH_EMULATOR_HOST', 9099);
  const response = await fetch(`http://${host}:${port}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=emulator-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ returnSecureToken: true }),
  });
  const body = await response.json() as { idToken?: string; localId?: string };
  assert.ok(body.idToken && body.localId, 'auth emulator anonymous sign-up failed');
  return { uid: body.localId, idToken: body.idToken };
}

async function authAccountExists(user: TestAuth): Promise<boolean> {
  const { host, port } = emulatorHost('FIREBASE_AUTH_EMULATOR_HOST', 9099);
  const response = await fetch(`http://${host}:${port}/identitytoolkit.googleapis.com/v1/accounts:lookup?key=emulator-key`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: user.idToken }),
  });
  const body = await response.json() as { users?: unknown[] };
  return response.ok && (body.users?.length ?? 0) > 0;
}

describe('self-service deleteMyData', () => {
  test('a signed-in player erases everything keyed by their uid, the anonymous account included', async () => {
    const player = await anonymousAuthUser();
    const other = { name: 'OTHER', cash: 50, kills: 5, wave: 5, freeplay: false, ts: 1, uid: 'w_otherplayer1', runId: 'r_otherrun0001', board: 'orbital_easy' };
    const rid = runId('selfdelete');
    await seedReplayRun({ runId: rid, replayToken: `tok_${unique('selfdelete')}` });
    await withAdminDb(async (db) => {
      await setDoc(doc(db, `boards/orbital_easy/scores/${player.uid}_${rid}`), {
        name: 'SELF', cash: 100, kills: 2, wave: 3, freeplay: false, ts: 2, uid: player.uid, runId: rid, verify: 'verified',
      });
      await setDoc(doc(db, `replayOwners/${player.uid}/runs/${rid}`), { schemaVersion: 1, uid: player.uid, runId: rid, createdAt: 1, build: 'callables-emulator-test' });
      await setDoc(doc(db, `replayStreams/${player.uid}/runs/${rid}`), { schemaVersion: 1, uid: player.uid, runId: rid, build: 'callables-emulator-test', updatedAt: 1 });
      await setDoc(doc(db, `replayStreams/${player.uid}/runs/${rid}/chunks/c0`), { schemaVersion: 3, uid: player.uid, runId: rid, chunk: 0 });
      await setDoc(doc(db, `runVerificationReasons/${rid}`), { runId: rid, verdict: 'divergent', rowPaths: [`boards/orbital_easy/scores/${player.uid}_${rid}`] });
      await setDoc(doc(db, 'aggregates/globalTop'), {
        schemaVersion: 1,
        campaign: [{ ...other }, { name: 'SELF', cash: 100, kills: 2, wave: 3, freeplay: false, ts: 2, uid: player.uid, runId: rid, board: 'orbital_easy' }],
        freeplay: [],
      });
    });

    const result = await callCallable<DeleteResult>('deleteMyData', {}, player);

    assert.equal(result.ok, true, (result.errors ?? []).join('; '));
    assert.equal(result.uid, player.uid);
    assert.equal(result.deleted.replayStreams, 1);
    assert.equal(result.deleted.authAccounts, 1);
    const expiry = ((await adminDocData(`deletedPlayers/${player.uid}`))?.expiresAt as { toMillis(): number }).toMillis() - Date.now();
    assert.ok(expiry > 110 * 60_000 && expiry <= 2 * 60 * 60_000, `the marker of a finished deletion lasts two hours, not ${expiry} ms`);
    assert.equal(await adminDocData(`replayStreams/${player.uid}/runs/${rid}`), null);
    assert.equal(await adminDocData(`replayStreams/${player.uid}/runs/${rid}/chunks/c0`), null);
    assert.equal(await adminDocData(`boards/orbital_easy/scores/${player.uid}_${rid}`), null);
    assert.equal(await adminDocData(`runs/${rid}`), null);
    assert.equal(await adminDocData(`runVerificationReasons/${rid}`), null);
    const top = await adminDocData('aggregates/globalTop');
    assert.deepEqual(((top?.campaign ?? []) as Array<{ uid?: string }>).map((row) => row.uid), [other.uid]);
    assert.equal(await authAccountExists(player), false);
  });

  test('asking again after a finished deletion does not open its marker again', async () => {
    const uid = `w_${unique('twice')}`.slice(0, 40);
    const expiry = async () => ((await adminDocData(`deletedPlayers/${uid}`))?.expiresAt as { toMillis(): number }).toMillis() - Date.now();
    assert.equal((await callCallable<DeleteResult>('deleteMyData', { uid }, adminUser())).ok, true);
    assert.ok(await expiry() <= 2 * 60 * 60_000);
    // The second call cannot finish: a pointer names a replay nothing ties to this player.
    const rid = runId('twice');
    await seedReplayRun({ runId: rid, replayToken: `tok_${unique('twice')}` });
    await withAdminDb(async (db) => { await setDoc(doc(db, `replayOwners/${uid}/runs/${rid}`), { schemaVersion: 1, uid, runId: rid, createdAt: 1 }); });
    assert.equal((await callCallable<DeleteResult>('deleteMyData', { uid }, adminUser())).ok, false);
    const left = await expiry();
    assert.ok(left > 110 * 60_000 && left <= 2 * 60 * 60_000, `the marker runs out in two hours, not ${left} ms`);
  });

  test('a player cannot name another uid', async () => {
    const player = await anonymousAuthUser();
    await assertCallableError(
      () => callCallable('deleteMyData', { uid: 'w_someoneelse1' }, player),
      'permission-denied',
    );
    assert.equal(await authAccountExists(player), true);
  });
});
