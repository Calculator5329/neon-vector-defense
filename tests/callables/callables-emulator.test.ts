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
import { setBalanceDoc } from '../../src/game/balanceConfig';
import { callsignForSeed, isGeneratedCallsign } from '../../src/game/callsign';
import { Bot } from '../../src/game/bot';
import { dailyChallengeForDate } from '../../src/game/dailyChallenge';
import { Game } from '../../src/game/engine';
import {
  currentGauntletProtocolId,
  gauntletProtocolDifficulty,
  gauntletProtocolMap,
  gauntletProtocolRouteForWeek,
  nextGauntletCredits,
  type GauntletProtocolLeg,
} from '../../src/game/gauntletProtocol';
import { ALL_MAPS, DIFFICULTIES } from '../../src/game/maps';
import { buildRunManifest, type RunUploadBundle } from '../../src/game/runTelemetry';
import { decodeReplayActionBundle, encodeReplayActions } from '../../src/game/replayCodec';
import { TOWER_MAP } from '../../src/game/towers';
import { weeklyChallengeForId } from '../../src/game/weeklyChallenge';
import { replayActionHash } from '../../functions/src/replayIntegrity.ts';
import { replayTokenHash } from '../../functions/src/securityHelpers.ts';

const PROJECT_ID = 'neon-vector-defense-7';
const REGION = 'us-central1';
const ADMIN_EMAIL = '5329548871.eg@gmail.com';
const LIVE_BALANCE_DOC = { version: 'callables-live-1', towers: { pulse: { damageMult: 1 } } };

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

function cloneBundle(bundle: RunUploadBundle): RunUploadBundle {
  return JSON.parse(JSON.stringify(bundle)) as RunUploadBundle;
}

function makeRealRunBundle(): RunUploadBundle {
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 4242, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    game.startWave();
    for (let i = 0; i < 8_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i += 1) {
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    return game.buildRunUploadBundle('VERIFY', 'callables-emulator-test');
  } finally {
    setBalanceDoc(null);
  }
}

// Like makeRealRunBundle but with a real legal tower placement, so a tampered-ACTION
// (not just tampered-summary) divergence can be exercised on the real callable.
function makeRunWithPlacement(): RunUploadBundle {
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 4242, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    game.credits = 20_000;
    game.recorder.setStartingResources(game.credits, game.lives);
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

function makeGauntletProtocolBundles(week = currentGauntletProtocolId()): RunUploadBundle[] {
  const route = gauntletProtocolRouteForWeek(week);
  const gauntletRunId = `gp_${unique('protocol')}`.slice(0, 40);
  const bundles: RunUploadBundle[] = [];
  let credits = 90_000_000;
  let cores = 150;
  setBalanceDoc(LIVE_BALANCE_DOC);
  try {
    for (const leg of [1, 2, 3] as const) {
      const map = gauntletProtocolMap(route, leg);
      const diff = gauntletProtocolDifficulty(leg);
      const game = new Game(map, diff, { seed: 12_345 + leg, lifetimeKills: 1_000_000 });
      const meta: GauntletProtocolLeg = {
        week,
        gauntletRunId,
        leg,
        route: route.route,
        startingCredits: credits,
        startingCores: cores,
        relicIds: [],
        previousRunId: bundles[leg - 2]?.run.runId,
      };
      game.startGauntletProtocolLeg(meta);
      game.paused = false;
      game.setSpeed(4);
      const bot = new Bot(game, 'expert', () => 0.3);
      const dt = 1 / 20;
      for (let i = 0; i < 3_000 && game.phase === 'build'; i += 1) {
        bot.act(i * 0.3);
        game.update(dt);
      }
      game.autoNext = true;
      game.startWave();
      for (let i = 0; i < 300_000 && game.phase !== 'victory' && game.phase !== 'gameover'; i += 1) {
        game.update(dt);
      }
      assert.equal(game.phase, 'victory', `protocol leg ${leg} should be a real verified victory`);
      const bundle = game.buildRunUploadBundle('PROTO', 'callables-emulator-test');
      const prev = bundles[bundles.length - 1];
      if (prev?.run.setup.gauntletProtocol) {
        prev.run.setup.gauntletProtocol.nextRunId = bundle.run.runId;
        prev.run.summary.gauntletNextRunId = bundle.run.runId;
      }
      bundles.push(bundle);
      credits = nextGauntletCredits(game.credits);
      cores = game.lives;
    }
    return bundles;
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

async function seedRunBundle(bundle: RunUploadBundle, rowId: string, options: { replayToken?: string; seedBoardRow?: boolean } = {}): Promise<void> {
  await withAdminDb(async (db) => {
    await setDoc(doc(db, 'config/balance'), LIVE_BALANCE_DOC);
    const runDoc = options.replayToken
      ? { ...bundle.run, replayTokenHash: replayTokenHash(options.replayToken) }
      : bundle.run;
    await setDoc(doc(db, 'runs', bundle.run.runId), runDoc);
    for (const chunk of bundle.chunks) {
      await setDoc(doc(db, 'runs', bundle.run.runId, 'chunks', `c${chunk.chunk}`), chunk);
    }
    if (options.seedBoardRow ?? true) {
      await setDoc(doc(db, 'boards/orbital_easy/scores', rowId), {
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
    const bundle = makeExpertRunBundle('orbital', 'easy', 4242);
    await seedRunBundle(bundle, 'unused', { replayToken, seedBoardRow: false });
    const truth = trueScore(bundle);

    const result = await callCallable<SubmitResult>('submitScore', {
      board: 'orbital_easy',
      entry: runScoreEntry(user, bundle, replayToken),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    assert.deepEqual(result.accepted_values, truth);

    const row = await adminDocData(`boards/orbital_easy/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.uid, user.uid);
    assert.equal(row?.cash, truth.cash);
    assert.equal(row?.runId, bundle.run.runId);
  });

  test("a typed name is replaced with the player's generated callsign, not rejected; a generated one is kept", async () => {
    const typed = signedInUser('nametyped');
    const typedToken = `tok_${unique('nametyped')}`;
    const typedRun = makeExpertRunBundle('orbital', 'easy', 5151);
    await seedRunBundle(typedRun, 'unused', { replayToken: typedToken, seedBoardRow: false });
    const typedResult = await callCallable<SubmitResult>('submitScore', {
      board: 'orbital_easy',
      entry: runScoreEntry(typed, typedRun, typedToken, { name: 'Real Name Here' }),
    }, typed);
    assert.equal(typedResult.accepted, true, typedResult.reason ?? '');
    const typedRow = await adminDocData(`boards/orbital_easy/scores/${typed.uid}_${typedRun.run.runId}`);
    assert.equal(typedRow?.name, callsignForSeed(typed.uid));
    assert.ok(isGeneratedCallsign(typedRow?.name));

    const picked = signedInUser('namepicked');
    const pickedToken = `tok_${unique('namepicked')}`;
    const pickedRun = makeExpertRunBundle('orbital', 'easy', 5252);
    await seedRunBundle(pickedRun, 'unused', { replayToken: pickedToken, seedBoardRow: false });
    const pickedResult = await callCallable<SubmitResult>('submitScore', {
      board: 'orbital_easy',
      entry: runScoreEntry(picked, pickedRun, pickedToken, { name: 'COBALT WARDEN 27' }),
    }, picked);
    assert.equal(pickedResult.accepted, true, pickedResult.reason ?? '');
    const pickedRow = await adminDocData(`boards/orbital_easy/scores/${picked.uid}_${pickedRun.run.runId}`);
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
      map: 'orbital',
      diff: 'easy',
      seed: 1234,
      wave: 60,
      kills: 6000,
    };
    await withAdminDb(async (db) => {
      await setDoc(doc(db, 'config/weeklyGauntlet'), crowned);
    });
    const replayToken = `tok_${unique('gauntlet')}`;
    // The client seeds the champion's run and records the crowned doc (GameScreen).
    const bundle = makeExpertRunBundle(crowned.map, crowned.diff, crowned.seed, (game) => game.setGauntletChallenge(crowned));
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

  test('submitGauntletProtocolScore accepts a verified three-leg chain and stores aggregate totals', async () => {
    const user = signedInUser('protocolhappy');
    const week = currentGauntletProtocolId();
    const bundles = makeGauntletProtocolBundles(week);
    const replayToken = `tok_${unique('protocol')}`;
    for (const bundle of bundles) {
      await seedRunBundle(bundle, `unused-${unique('protocol')}`, { replayToken, seedBoardRow: false });
    }
    const finalRun = bundles[2].run;

    const result = await callCallable<SubmitResult>('submitGauntletProtocolScore', {
      week,
      runIds: bundles.map((bundle) => bundle.run.runId),
      entry: scoreEntry(user, { runId: finalRun.runId, replayToken }, {
        cash: finalRun.summary.cashEarned,
        kills: finalRun.summary.kills,
        wave: finalRun.summary.wave,
        freeplay: false,
        gauntlet: week,
      }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    const totals = bundles.reduce((acc, bundle) => {
      acc.cash += bundle.run.summary.cashEarned;
      acc.kills += bundle.run.summary.kills;
      acc.wave += bundle.run.summary.wave;
      return acc;
    }, { cash: 0, kills: 0, wave: 0 });
    assert.deepEqual(result.accepted_values, totals);
    const gauntletRunId = bundles[0].run.setup.gauntletProtocol?.gauntletRunId ?? '';
    const row = await adminDocData(`gauntletProtocolBoards/${week}/scores/${user.uid}_${gauntletRunId}`);
    assert.equal(row?.gauntlet, week);
    assert.equal(row?.cash, totals.cash);
    assert.deepEqual(row?.gauntletRunIds, bundles.map((bundle) => bundle.run.runId));
    assert.equal(row?.name, callsignForSeed(user.uid), 'the typed CALL name is replaced');
  });

  test('submitGauntletProtocolScore rejects a tampered leg bank', async () => {
    const user = signedInUser('protocolbankbad');
    const week = currentGauntletProtocolId();
    const bundles = makeGauntletProtocolBundles(week).map(cloneBundle);
    if (bundles[1].run.setup.gauntletProtocol) bundles[1].run.setup.gauntletProtocol.startingCredits += 1;
    const replayToken = `tok_${unique('protocolbank')}`;
    for (const bundle of bundles) {
      await seedRunBundle(bundle, `unused-${unique('protocolbank')}`, { replayToken, seedBoardRow: false });
    }
    const finalRun = bundles[2].run;

    const result = await callCallable<SubmitResult>('submitGauntletProtocolScore', {
      week,
      runIds: bundles.map((bundle) => bundle.run.runId),
      entry: scoreEntry(user, { runId: finalRun.runId, replayToken }, {
        cash: finalRun.summary.cashEarned,
        kills: finalRun.summary.kills,
        wave: finalRun.summary.wave,
        freeplay: false,
        gauntlet: week,
      }),
    }, user);

    assert.equal(result.accepted, false);
    assert.equal(result.reason, 'bank-mismatch');
    const gauntletRunId = bundles[0].run.setup.gauntletProtocol?.gauntletRunId ?? '';
    assert.equal(await adminDocData(`gauntletProtocolBoards/${week}/scores/${user.uid}_${gauntletRunId}`), null);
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

    const row = await adminDocData(`boards/orbital_easy/scores/${rowId}`);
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

    const row = await adminDocData(`boards/orbital_easy/scores/${rowId}`);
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

    const row = await adminDocData(`boards/orbital_easy/scores/${rowId}`);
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

    const row = await adminDocData(`boards/orbital_easy/scores/${rowId}`);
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
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 777, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    game.startWave();
    for (let i = 0; i < 8_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i += 1) {
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    const bundle = game.buildRunUploadBundle('IDENTITY', 'callables-emulator-test');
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
      board: 'orbital_easy',
      entry: scoreEntry(user, { runId: bundle.run.runId, replayToken }, {
        cash: bundle.run.summary.cashEarned,
        kills: bundle.run.summary.kills,
        wave: bundle.run.summary.wave,
      }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    const rowPath = `boards/orbital_easy/scores/${user.uid}_${bundle.run.runId}`;
    const row = await waitForRowVerify(rowPath, 'verified');
    assert.equal(row?.verify, 'verified');
  });

  test('verifyRun is admin-only', async () => {
    await assertCallableError(
      () => callCallable('verifyRun', { runId: runId('verifydenied') }, signedInUser('verifydenied')),
      'permission-denied',
    );
  });
});

/** Upload a replay the way a signed-in player's client does: one batch through
 *  firestore.rules (owner index, run doc, chunks), against the live balance doc. */
async function uploadAsPlayer(user: TestAuth, bundle: RunUploadBundle, replayToken: string): Promise<void> {
  await withAdminDb(async (db) => { await setDoc(doc(db, 'config/balance'), LIVE_BALANCE_DOC); });
  const db = testEnv.authenticatedContext(user.uid).firestore() as unknown as Firestore;
  const batch = writeBatch(db);
  batch.set(doc(db, 'replayOwners', user.uid, 'runs', bundle.run.runId), {
    schemaVersion: 1, uid: user.uid, runId: bundle.run.runId, createdAt: bundle.run.createdAt, build: bundle.run.build,
  });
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
      board: 'orbital_easy',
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
    const row = await adminDocData(`boards/orbital_easy/scores/${user.uid}_${bundle.run.runId}`);
    assert.equal(row?.cash, undefined, 'a divergent row must carry no rank fields');
    assert.equal(row?.verify, 'divergent');
    assert.equal(globalTopRunIds(await adminDocData('aggregates/globalTop')).includes(bundle.run.runId), false);
    assert.equal((await adminDocData(`runVerificationReasons/${bundle.run.runId}`))?.verdict, 'divergent');
  });

  test('an honest replay posted through the rules lands verified on its board and the global top', async () => {
    const user = signedInUser('honest');
    const replayToken = `tok_${unique('honest')}`;
    const bundle = makeRealRunBundle();
    await uploadAsPlayer(user, bundle, replayToken);

    const result = await callCallable<SubmitResult>('submitScore', {
      board: 'orbital_easy',
      entry: scoreEntry(user, { runId: bundle.run.runId, replayToken }, {
        cash: bundle.run.summary.cashEarned,
        kills: bundle.run.summary.kills,
        wave: bundle.run.summary.wave,
      }),
    }, user);

    assert.equal(result.accepted, true, result.reason ?? '');
    // read immediately: the verdict must be settled before the callable returns
    const row = await adminDocData(`boards/orbital_easy/scores/${user.uid}_${bundle.run.runId}`);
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
      board: 'orbital_easy',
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
    const row = await adminDocData(`boards/orbital_easy/scores/${user.uid}_${bundle.run.runId}`);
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
    const row = await adminDocData(`boards/orbital_easy/scores/${rowId}`);
    assert.equal(row?.cash, undefined);
    assert.equal((row?.held as Record<string, unknown> | undefined)?.cash, bundle.run.summary.cashEarned);
    assert.deepEqual(globalTopRunIds(await adminDocData('aggregates/globalTop')), [keep.runId]);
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

    assert.equal(result.ok, true);
    assert.equal(result.uid, targetUid);
    assert.equal(result.errors, undefined);
    assert.equal(result.deleted.telemetry, 1);
    assert.equal(result.deleted.runAnalytics, 1);
    assert.equal(result.deleted.replayOwners, 2);
    assert.equal(result.deleted.boardScores, 1);
    assert.equal(result.deleted.feedback, 1);
    assert.equal(result.deleted.runs, 1);
    assert.equal(result.deleted.rateLimits, 2);
    assert.equal(result.deleted.skippedRuns, 1);

    assert.equal(await adminDocData(`runs/${goodRunId}`), null);
    assert.notEqual(await adminDocData(`runs/${skippedRunId}`), null);
    assert.equal(await adminDocData(`replayOwners/${targetUid}/runs/${goodRunId}`), null);
    assert.equal(await adminDocData(`replayOwners/${targetUid}/runs/${skippedRunId}`), null);
    assert.equal(await adminDocData('boards/orbital_easy/scores/delete-row'), null);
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
    assert.equal(await adminDocData(`replayStreams/${player.uid}/runs/${rid}`), null);
    assert.equal(await adminDocData(`replayStreams/${player.uid}/runs/${rid}/chunks/c0`), null);
    assert.equal(await adminDocData(`boards/orbital_easy/scores/${player.uid}_${rid}`), null);
    assert.equal(await adminDocData(`runs/${rid}`), null);
    assert.equal(await adminDocData(`runVerificationReasons/${rid}`), null);
    const top = await adminDocData('aggregates/globalTop');
    assert.deepEqual(((top?.campaign ?? []) as Array<{ uid?: string }>).map((row) => row.uid), [other.uid]);
    assert.equal(await authAccountExists(player), false);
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
