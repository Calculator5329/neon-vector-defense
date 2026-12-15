/**
 * Lantern 7 — server-side leaderboard gate + data deletion.
 *
 * submitScore / submitDailyScore / submitWeeklyScore / submitGauntletScore:
 *   the ONLY writers to boards/* and ritual board collections.
 *   Clients no longer write board entries directly (firestore.rules: create:if false).
 *   Each call is rate-limited per uid first, then needs a matching runs/{runId}
 *   replay (and, when its runOwners record exists, one naming the caller), sanity-
 *   bounds the claimed score against the run's recorded summary, and re-simulates
 *   the replay before answering. Only a `verified` run that may rank on that board
 *   (scoreRules.ts, judged from the re-simulated summary and end state) ranks there
 *   or in aggregates/globalTop, with the values the re-simulation reached; any other
 *   verdict is stored with its rank fields held back (see writeScoreVerdict) and the
 *   claim is rejected.
 *
 * deleteMyData: cascade-delete all docs keyed by one anonymous uid and its
 *   anonymous Auth account; the operator names any uid, a player erases their own.
 *   It first leaves a deletedPlayers/{uid} marker, which expires only after the
 *   deletion has finished; every server write that publishes a player's score checks
 *   it in the same transaction, so no score lands during or after an erasure, or
 *   while one is waiting for a retry.
 *
 * Trust model: the player uid is the Firebase Anonymous Auth uid from the
 * callable auth context — payload uids are ignored. Rate limits key on that
 * verified identity, so an attacker can no longer mint a fresh bucket per
 * request. The client-written summary is never trusted on its own: a score is
 * public only when the server's re-simulation of the replay reproduces it.
 */

import { initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import {
  getFirestore,
  FieldValue,
  Timestamp,
  type DocumentData,
  type DocumentReference,
  type Firestore,
  type Query,
  type Transaction,
} from 'firebase-admin/firestore';
import { onCall, HttpsError, type CallableRequest } from 'firebase-functions/v2/https';
import { setGlobalOptions, type MemoryOption } from 'firebase-functions/v2/options';
import { isAdminEmail } from './adminEmails.js';
import { mergeGlobalTopRows, strongestRowPerBoard, type GlobalTopRow } from './aggregateHelpers.js';
import { partitionRunDeletions, runErasure, validDeletedRunIds } from './deleteHelpers.js';
import {
  dailyChallengeForId,
  expectedStartingResources,
  gauntletProtocolChainProblem,
  getWeeklyOverrideDoc,
  reSimulate,
  sanitizeWeeklyGauntletDoc,
  setBalanceDoc,
  setDailyOverrideDoc,
  setWeeklyOverrideDoc,
  weeklyChallengeForId,
  type GauntletProtocolLegRecord,
  type ReSimResult,
} from './generated/reSimulate.js';
import { boardIneligibility, boardOfRowPath, runModes, simulatedRunIneligibility, type ScoreBoardKind } from './scoreRules.js';
import { callsignForSeed, isGeneratedCallsign } from './generated/callsign.js';
import { validateReplayManifest, type ReplayChunkInput } from './replayIntegrity.js';
import { applySalvagePurchase, readEntitlementState } from './entitlementHelpers.js';
import {
  canonicalLeaderboardCash,
  feedbackTokenHash,
  newFeedbackToken,
  RateLimitUnavailableError,
  rateLimitOk,
  type RateLimitTransaction,
  replayTokenHash,
  sanitizeFeedbackReceipts,
  validUid,
  VALID_MAP_IDS,
  type RateLimitStore,
} from './securityHelpers.js';

initializeApp();
setGlobalOptions({ region: 'us-central1', maxInstances: 10 });

const db: Firestore = getFirestore();

const VALID_MAPS = VALID_MAP_IDS;
const VALID_DIFFS = new Set(['easy', 'normal', 'hard', 'extinction']);

const BOARD_RE = /^(?<map>[a-z]+)_(?<diff>[a-z]+)(?<fp>_fp)?$/;
const DAILY_BOARD_RE = /^daily-[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const WEEKLY_BOARD_RE = /^weekly-[0-9]{4}-W[0-9]{2}$/;
const RUN_ID_RE = /^r_[A-Za-z0-9_-]{8,80}$/;
const UID_RE = /^[A-Za-z0-9_-]{6,40}$/;
const REPLAY_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;

const CASH_MAX = 100_000_000;
const KILLS_MAX = 10_000_000;
const WAVE_MAX = 10_000;

const SCORE_SLACK = 1.25;
const WAVE_SLACK = 2;
const MIN_RUN_DURATION_S = 3;
const MAX_RUN_DURATION_S = 86_400;
const VERIFY_REASON_COLLECTION = 'runVerificationReasons';
/** One immutable record per uploaded replay, naming its uploader (firestore.rules). */
const RUN_OWNERS = 'runOwners';
/** Server-written, admin-read marker left by deleteMyData, open until the deletion
 *  finishes; a TTL policy on expiresAt removes it after that. */
const DELETED_PLAYERS = 'deletedPlayers';
/** Counted from the end of the deletion: long enough to outlast any score call or ID
 *  token issued before it. */
const DELETION_MARKER_TTL_MS = 2 * 60 * 60 * 1000;
/** The expiresAt of a deletion that has not finished: never, in practice. */
const DELETION_OPEN = Timestamp.fromDate(new Date('9999-01-01T00:00:00Z'));
const MAX_PROTOCOL_LEGS = 3;

const APP_CHECK_ENFORCED = process.env.ENFORCE_APP_CHECK === 'true';

interface CallableRuntime {
  timeoutSeconds?: number;
  memory?: MemoryOption;
  concurrency?: number;
}

function callableOptions(maxInstances: number, runtime: CallableRuntime = {}) {
  return {
    region: 'us-central1' as const,
    cors: true,
    maxInstances,
    enforceAppCheck: APP_CHECK_ENFORCED,
    ...runtime,
  };
}

/**
 * Every callable that re-simulates a replay. Re-simulation is one synchronous CPU
 * loop: measured on Node 22 (docs/store/cost.md), an 80-wave win takes about 13 s
 * and a freeplay run to wave 100 82 to 94 s, peaking near 220 MB. So each request
 * gets its own instance (concurrency 1: a queued request would wait out another's
 * whole loop), 512 MiB, and a timeout above the re-simulation cap with room for
 * the Firestore reads and writes around it.
 */
const RESIM_RUNTIME: CallableRuntime = { timeoutSeconds: 300, memory: '512MiB', concurrency: 1 };

/** Cost cap for the five score callables: at most 3 busy instances each bounds a day of
 *  abuse (docs/store/cost.md). A call past it is refused with resource-exhausted, which
 *  the client shows as a busy server with RETRY. */
const SCORE_MAX_INSTANCES = 3;

interface ClaimedScore {
  name: string;
  cash: number;
  kills: number;
  wave: number;
  freeplay: boolean;
  ts: number;
  uid: string;
  runId: string;
  replayToken: string;
  daily?: string;
  weekly?: string;
  gauntlet?: string;
  checkpoint?: boolean;
}

/**
 * Why an honest player's run may be held (stored, not ranked), coarse enough to
 * show them and to give a cheater no oracle: `outdated-client` (recorded under a
 * balance, engine or map this server no longer has, or without the live balance
 * snapshot, or a banked freeplay run from a client that recorded the multiplier
 * differently or banked during a wave; reloading the game fixes the next run),
 * `verify-timeout` (the replay took longer than the re-simulation cap) or
 * `replay-incomplete` (anything else).
 */
type HeldDetail = 'outdated-client' | 'verify-timeout' | 'replay-incomplete';

interface SubmitResult {
  accepted: boolean;
  reason?: string;
  claimed: { cash: number; kills: number; wave: number };
  accepted_values?: { cash: number; kills: number; wave: number };
  /** The row was written but holds its score back from every board. */
  held?: boolean;
  /** Set when the run is held as `unverifiable`. */
  detail?: HeldDetail;
}

function heldDetail(result: ReSimResult): HeldDetail | undefined {
  // A freeplay run that matches in everything but its end multiplier (compared last)
  // was banked on a client from before banking stopped changing it.
  if (result.verdict === 'divergent' && result.reason === 'summary.scoreMultiplierEnd' && result.summary?.freeplay === true) {
    return 'outdated-client';
  }
  if (result.verdict !== 'unverifiable') return undefined;
  const reason = String(result.reason ?? '');
  if (/wall-clock budget exceeded|step limit exceeded/.test(reason)) return 'verify-timeout';
  if (/^(snapshot not authentic|balance mismatch|engine mismatch|map hash mismatch|unsupported schemaVersion)/.test(reason)) {
    return 'outdated-client';
  }
  return 'replay-incomplete';
}

interface CanonicalScore {
  cash: number;
  kills: number;
  wave: number;
}

/** The verdict one score row was settled with, and why when it is held. */
interface RowJudgement {
  verdict: ReSimResult['verdict'];
  reason?: string;
}

/** What happened to one of a run's score rows, by its board path (`boards/<id>` and so on). */
interface RowOutcome extends RowJudgement {
  board: string;
}

/** verifyRun's answer: the worst verdict any row of the run was settled with (the
 *  replay's own when it has no rows), the replay's divergence, and every row. */
interface VerifyRunResult {
  runId: string;
  verdict: ReSimResult['verdict'];
  reason?: string;
  divergence?: ReSimResult['divergence'];
  rowsUpdated: number;
  rows: RowOutcome[];
}

interface WeeklyGauntletResult {
  published: boolean;
  reason?: string;
  gauntlet?: {
    week: string;
    runId: string;
    callsign: string;
    map: string;
    diff: string;
    seed: number;
    wave: number;
    kills: number;
  };
}

function n(v: unknown, fallback = 0): number {
  const x = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(x) ? x : fallback;
}

/** Verified anonymous identity for player callables. Payload uids are never trusted. */
function requireAuthUid(req: CallableRequest): string {
  const uid = String(req.auth?.uid ?? '');
  if (!uid || !UID_RE.test(uid)) throw new HttpsError('unauthenticated', 'auth-required');
  return uid;
}

function isAdminRequest(req: CallableRequest): boolean {
  const email = String(req.auth?.token?.email ?? '').toLowerCase();
  return !!req.auth && req.auth.token?.email_verified === true && isAdminEmail(email);
}

function requireAdmin(req: CallableRequest): void {
  if (!isAdminRequest(req)) throw new HttpsError('permission-denied', 'admin-only');
}

function validBoard(board: string): boolean {
  const m = BOARD_RE.exec(board);
  return !!m?.groups && VALID_MAPS.has(m.groups.map) && VALID_DIFFS.has(m.groups.diff);
}

function boardIsFreeplay(board: string): boolean {
  return board.endsWith('_fp');
}

function dailyIdForOffset(offsetDays: number): string {
  const d = new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000);
  return `daily-${d.toISOString().slice(0, 10)}`;
}

function dailyIsCurrent(board: string): boolean {
  return board === dailyIdForOffset(0) || board === dailyIdForOffset(-1);
}

function isoWeekId(now: Date): string {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `weekly-${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

function weeklyIdForOffset(offsetDays: number): string {
  return isoWeekId(new Date(Date.now() + offsetDays * 24 * 60 * 60 * 1000));
}

function weeklyIsCurrent(board: string): boolean {
  return board === weeklyIdForOffset(0) || board === weeklyIdForOffset(-7);
}

function isoWeekStart(now: Date): Date {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() - day + 1);
  d.setUTCHours(0, 0, 0, 0);
  return d;
}

/** The name a score row stores. Board names are generated by the game (src/game/callsign.ts);
 *  anything else, such as a typed name from an already loaded older client, is replaced
 *  with the callsign derived from the player ID rather than rejected, so that run still posts. */
function boardName(name: string, uid: string): string {
  return isGeneratedCallsign(name) ? name : callsignForSeed(uid);
}

function readClaim(raw: unknown): ClaimedScore | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const name = String(d.name ?? '').slice(0, 20);
  const uid = String(d.uid ?? '');
  const runId = String(d.runId ?? '');
  const replayToken = String(d.replayToken ?? '');
  if (!UID_RE.test(uid)) return null;
  if (!RUN_ID_RE.test(runId)) return null;
  if (!REPLAY_TOKEN_RE.test(replayToken)) return null;
  const claim: ClaimedScore = {
    name,
    cash: Math.max(0, Math.floor(n(d.cash))),
    kills: Math.max(0, Math.floor(n(d.kills))),
    wave: Math.max(0, Math.floor(n(d.wave))),
    freeplay: !!d.freeplay,
    ts: Math.floor(n(d.ts, Date.now())),
    uid,
    runId,
    replayToken,
  };
  if (claim.cash >= CASH_MAX || claim.kills >= KILLS_MAX || claim.wave > WAVE_MAX) return null;
  if (typeof d.daily === 'string') claim.daily = d.daily.slice(0, 80);
  if (typeof d.weekly === 'string') claim.weekly = d.weekly.slice(0, 80);
  if (typeof d.gauntlet === 'string') claim.gauntlet = d.gauntlet.slice(0, 80);
  if (d.checkpoint !== undefined) claim.checkpoint = !!d.checkpoint;
  return claim;
}

interface RunSummary {
  wave: number; kills: number; credits: number; cashEarned: number;
  coresLeft: number; durationS: number; freeplay: boolean;
  map: string; diff: string; outcome: string; daily?: string; weekly?: string; gauntlet?: string; scoreMultiplierEnd?: number;
}

/**
 * Verify runs/{runId} exists, belongs to the caller and may rank on `board` by its
 * recorded summary, and return the replay-derived canonical score. `protocol` is the
 * last leg of a Gauntlet Protocol run, whose eligibility is the chain check.
 */
async function checkReplay(claim: ClaimedScore, board: string, kind: ScoreBoardKind | 'protocol'): Promise<{ reason?: string; canonical?: CanonicalScore }> {
  const [snap, ownerSnap] = await Promise.all([
    db.doc(`runs/${claim.runId}`).get(),
    db.doc(`${RUN_OWNERS}/${claim.runId}`).get(),
  ]);
  if (!snap.exists) return { reason: 'no-replay' };
  const run = snap.data() as Record<string, unknown>;

  const storedHash = String(run.replayTokenHash ?? '');
  if (!storedHash) return { reason: 'no-replay-token' };
  if (storedHash !== replayTokenHash(claim.replayToken)) return { reason: 'replay-token-mismatch' };
  // Replays uploaded by an older client carry no owner record; the token alone binds those.
  if (ownerSnap.exists && ownerSnap.get('uid') !== claim.uid) return { reason: 'replay-owner-mismatch' };

  const eventCount = n(run.eventCount, 0);
  if (eventCount <= 0) return { reason: 'empty-replay' };
  const chunkCount = Math.max(0, Math.min(100, Math.floor(n(run.chunkCount, 0))));
  if (!('manifest' in run)) return { reason: 'manifest-missing' };
  const chunkSnaps = await Promise.all(
    Array.from({ length: chunkCount }, (_, i) => db.doc(`runs/${claim.runId}/chunks/c${i}`).get()),
  );
  const chunks: ReplayChunkInput[] = chunkSnaps.map((chunkSnap) => {
    const data = chunkSnap.exists ? chunkSnap.data() as Record<string, unknown> : {};
    return {
      exists: chunkSnap.exists,
      actions: data.actions,
    };
  });
  const manifestStatus = validateReplayManifest(run, chunks);
  if (manifestStatus !== 'complete') return { reason: manifestStatus };

  const summary = (run.summary ?? {}) as Partial<RunSummary>;
  const recWave = n(summary.wave);
  const recKills = n(summary.kills);
  const recCashEarned = n(summary.cashEarned);
  const recCredits = n(summary.credits);
  const recDuration = n(summary.durationS);

  if (recDuration < MIN_RUN_DURATION_S) return { reason: 'too-short' };
  if (recDuration > MAX_RUN_DURATION_S) return { reason: 'too-long' };

  const createdAt = n(run.createdAt);
  const endedAt = n(run.endedAt);
  if (createdAt <= 0 || endedAt < createdAt) return { reason: 'bad-timestamps' };

  const wantFreeplay = kind === 'standard' && boardIsFreeplay(board);
  const canonicalCash = canonicalLeaderboardCash(Math.max(recCashEarned, recCredits), wantFreeplay, summary.scoreMultiplierEnd);
  const cashCeiling = Math.max(recCashEarned, recCredits, canonicalCash) * SCORE_SLACK + 5;
  if (claim.cash > cashCeiling) return { reason: 'cash-too-high' };
  if (claim.kills > recKills * SCORE_SLACK + 2) return { reason: 'kills-too-high' };
  if (claim.wave > recWave + WAVE_SLACK) return { reason: 'wave-too-high' };

  if (claim.freeplay !== wantFreeplay) return { reason: 'freeplay-mismatch' };

  if (kind === 'protocol') {
    if (summary.freeplay) return { reason: 'gauntlet-is-freeplay' };
    if (summary.gauntlet !== board) return { reason: 'gauntlet-mismatch' };
    if (summary.daily || summary.weekly) return { reason: 'mode-mismatch' };
  } else {
    const ineligible = boardIneligibility(kind, board, summary);
    if (ineligible) return { reason: ineligible };
  }

  return {
    canonical: {
      cash: canonicalCash,
      kills: Math.max(0, Math.floor(recKills)),
      wave: Math.max(0, Math.floor(recWave)),
    },
  };
}

/** Whether a deletion of `uid` is unfinished, or finished within the marker's lifetime.
 *  Pass the transaction that makes a public write, so the write and the check are atomic. */
async function playerDeleted(uid: string, tx?: Transaction): Promise<boolean> {
  const ref = db.doc(`${DELETED_PLAYERS}/${uid}`);
  const snap = tx ? await tx.get(ref) : await ref.get();
  return snap.exists && millis(snap.get('expiresAt')) > Date.now();
}

/** Write a player's score row, unless they are being deleted or an unfinished deletion
 *  kept this very row. False when refused. */
async function postScoreRow(uid: string, ref: ScoreRowRef, row: Record<string, unknown>): Promise<boolean> {
  return db.runTransaction(async (tx) => {
    if (await playerDeleted(uid, tx)) return false;
    if ((await tx.get(ref)).get('deletionPending') === true) return false;
    tx.set(ref, row, { merge: false });
    return true;
  });
}

/** Callers rate-limit before this, so a refused call reads nothing. */
async function processSubmit(claim: ClaimedScore, board: string, kind: ScoreBoardKind): Promise<SubmitResult> {
  const claimed = { cash: claim.cash, kills: claim.kills, wave: claim.wave };
  const acceptedAt = Date.now();

  if (await playerDeleted(claim.uid)) return { accepted: false, reason: 'player-deleted', claimed };
  const replay = await checkReplay(claim, board, kind);
  if (replay.reason || !replay.canonical) return { accepted: false, reason: replay.reason ?? 'bad-replay', claimed };
  const canonical = replay.canonical;

  const stored: Record<string, unknown> = {
    name: boardName(claim.name, claim.uid),
    cash: canonical.cash,
    kills: canonical.kills,
    wave: canonical.wave,
    freeplay: kind === 'standard' && boardIsFreeplay(board),
    ts: acceptedAt,
    clientTs: claim.ts,
    uid: claim.uid,
    runId: claim.runId,
    serverTs: FieldValue.serverTimestamp(),
  };
  if (claim.checkpoint !== undefined) stored.checkpoint = claim.checkpoint;
  if (kind === 'daily') stored.daily = board;
  if (kind === 'weekly') stored.weekly = board;
  if (kind === 'gauntlet') stored.gauntlet = board;

  const collPath = kind === 'daily'
    ? `dailyBoards/${board}/scores`
    : kind === 'weekly'
      ? `weeklyBoards/${board}/scores`
      : kind === 'gauntlet'
        ? `gauntletBoards/${board}/scores`
        : `boards/${board}/scores`;
  const docId = `${claim.uid}_${claim.runId}${claim.checkpoint ? `_w${canonical.wave}` : ''}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 180);
  const rowRef = db.collection(collPath).doc(docId);

  // The summary checkReplay read is client-written, so the re-simulation verdict,
  // and eligibility judged from the re-simulated summary and end state, decide what
  // the public sees, with the values the re-simulation reached. It is awaited:
  // Functions stops background work once the response is sent.
  const result = await reSimVerdict(claim.runId);
  const judged = rowJudgement(rowRef.path, result);
  const verdictFields = { verify: judged.verdict, verifyTs: FieldValue.serverTimestamp() };
  const ranked = { ...stored, ...simulatedRowValues(rowRef.path, result, 'set') };
  const written = await postScoreRow(claim.uid, rowRef, judged.verdict === 'verified' ? { ...ranked, ...verdictFields } : { ...heldRow(stored), ...verdictFields });
  if (!written) return { accepted: false, reason: 'player-deleted', claimed };
  // Settles every row of this run (an earlier checkpoint included) and the
  // global-top aggregate, then records the reason for the operator.
  await applyVerdict(claim.runId, result, await scoreRowsForRun(claim.runId), 'submit');
  if (judged.verdict !== 'verified') {
    if (result.verdict === 'verified') {
      // a bank only an older client offers (during a wave); reloading fixes the next one
      const detail: HeldDetail | undefined = judged.reason === 'bank-not-between-waves' ? 'outdated-client' : undefined;
      return { accepted: false, reason: 'board-ineligible', claimed, held: true, ...(detail ? { detail } : {}) };
    }
    const detail = heldDetail(result);
    return { accepted: false, reason: `replay-${result.verdict}`, claimed, held: true, ...(detail ? { detail } : {}) };
  }

  return {
    accepted: true,
    claimed,
    accepted_values: { ...canonical, cash: n(ranked.cash) },
  };
}

const GLOBAL_TOP_PATH = 'aggregates/globalTop';

async function updateGlobalTop(entry: GlobalTopRow): Promise<void> {
  await db.runTransaction(async (tx) => {
    const ref = db.doc(GLOBAL_TOP_PATH);
    const snap = await tx.get(ref);
    if (await playerDeleted(entry.uid, tx)) return;
    const data = (snap.exists ? snap.data() : {}) as { campaign?: GlobalTopRow[]; freeplay?: GlobalTopRow[] };
    const listKey = entry.freeplay ? 'freeplay' : 'campaign';
    const current = Array.isArray(data[listKey]) ? data[listKey]! : [];
    tx.set(ref, {
      schemaVersion: 1,
      campaign: listKey === 'campaign' ? mergeGlobalTopRows(current, entry) : (data.campaign ?? []),
      freeplay: listKey === 'freeplay' ? mergeGlobalTopRows(current, entry) : (data.freeplay ?? []),
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: false });
  });
}

/** Drop global-top entries (both lists) matching `drop`, e.g. a run that diverged
 *  or a player who deleted their data. Returns how many entries were removed. */
async function pruneGlobalTop(drop: (row: GlobalTopRow) => boolean): Promise<number> {
  return db.runTransaction(async (tx) => {
    const ref = db.doc(GLOBAL_TOP_PATH);
    const snap = await tx.get(ref);
    if (!snap.exists) return 0;
    const data = snap.data() as { campaign?: GlobalTopRow[]; freeplay?: GlobalTopRow[] };
    const campaign = (data.campaign ?? []).filter((row) => !drop(row));
    const freeplay = (data.freeplay ?? []).filter((row) => !drop(row));
    const removed = (data.campaign ?? []).length + (data.freeplay ?? []).length - campaign.length - freeplay.length;
    if (removed > 0) tx.set(ref, { schemaVersion: 1, campaign, freeplay, updatedAt: FieldValue.serverTimestamp() }, { merge: false });
    return removed;
  });
}

/** The score fields every public board ranks by. */
const RANK_FIELDS = ['cash', 'kills', 'wave'] as const;

/** The update that takes a ranked row out of every ranking: its rank fields move into `held`. */
function heldFields(data: DocumentData): Record<string, unknown> {
  return {
    held: Object.fromEntries(RANK_FIELDS.map((key) => [key, data[key] ?? 0])),
    ...Object.fromEntries(RANK_FIELDS.map((key) => [key, FieldValue.delete()])),
  };
}

/** A score row as stored when its run has not verified: rank fields held back. */
function heldRow(row: Record<string, unknown>): Record<string, unknown> {
  const { cash, kills, wave, ...rest } = row;
  return { ...rest, held: { cash, kills, wave } };
}

function globalTopRowFrom(data: Record<string, unknown>, board: string): GlobalTopRow {
  return {
    name: String(data.name ?? '???').slice(0, 20),
    cash: n(data.cash),
    kills: n(data.kills),
    wave: n(data.wave),
    freeplay: boardIsFreeplay(board),
    ts: n(data.ts),
    uid: String(data.uid ?? ''),
    runId: String(data.runId ?? ''),
    board,
    ...(typeof data.checkpoint === 'boolean' ? { checkpoint: data.checkpoint } : {}),
    verify: 'verified',
  };
}

type ScoreRowRef = DocumentReference<DocumentData>;

async function readReSimBundle(runId: string): Promise<{ bundle?: { run: Record<string, unknown>; chunks: Array<Record<string, unknown>> }; reason?: string }> {
  const runSnap = await db.doc(`runs/${runId}`).get();
  if (!runSnap.exists) return { reason: 'no-replay' };
  const run = runSnap.data() as Record<string, unknown>;
  const chunkCount = Math.max(0, Math.min(100, Math.floor(n(run.chunkCount, 0))));
  const chunkSnaps = await Promise.all(
    Array.from({ length: chunkCount }, (_, i) => db.doc(`runs/${runId}/chunks/c${i}`).get()),
  );
  if (chunkSnaps.some((snap) => !snap.exists)) return { reason: 'missing replay chunk' };
  return {
    bundle: {
      run,
      chunks: chunkSnaps.map((snap) => snap.data() as Record<string, unknown>),
    },
  };
}

async function scoreRowsForRun(runId: string): Promise<ScoreRowRef[]> {
  const snap = await db.collectionGroup('scores').where('runId', '==', runId).get();
  return snap.docs
    .map((docSnap) => docSnap.ref)
    .filter((ref) => /^(boards|dailyBoards|weeklyBoards|gauntletBoards|gauntletProtocolBoards)\/[^/]+\/scores\/[^/]+$/.test(ref.path));
}

/**
 * Settle a verdict on a run's score rows: the publishing gate. Only a `verified`
 * row carries rank fields (cash, kills, wave). Any other verdict moves them into a
 * `held` map; every public board query orders by one of those fields, so a held
 * row drops out of every ranking (it stays readable by path) while its verdict and
 * values stay in place for the operator. A later `verified` verdict restores them,
 * and with the re-simulation `result` a verified row also takes the values it
 * reached (simulatedRowValues). A row whose player is being deleted, or that an
 * unfinished deletion kept (`deletionPending`), is left alone. Returns the rows
 * written, the paths left alone, and the standard-board rows now ranked.
 */
async function writeScoreVerdict(rows: ScoreRowRef[], verdict: ReSimResult['verdict'], result?: ReSimResult): Promise<{ written: ScoreRowRef[]; erasing: string[]; ranked: GlobalTopRow[] }> {
  const written: ScoreRowRef[] = [];
  const erasing: string[] = [];
  const ranked: GlobalTopRow[] = [];
  for (let i = 0; i < rows.length; i += 200) {
    const slice = rows.slice(i, i + 200);
    const settled = await db.runTransaction(async (tx) => {
      const out = { written: [] as ScoreRowRef[], erasing: [] as string[], ranked: [] as GlobalTopRow[] };
      const snaps = await tx.getAll(...slice);
      const uids = new Set(snaps.filter((snap) => snap.exists).map((snap) => String(snap.get('uid') ?? '')));
      const deleted = new Set<string>();
      for (const uid of uids) if (validUid(uid) && await playerDeleted(uid, tx)) deleted.add(uid);
      for (const snap of snaps) {
        if (!snap.exists) continue;
        const data = snap.data() as Record<string, unknown>;
        if (data.deletionPending === true || deleted.has(String(data.uid ?? ''))) {
          out.erasing.push(snap.ref.path);
          continue;
        }
        const update: Record<string, unknown> = { verify: verdict, verifyTs: FieldValue.serverTimestamp() };
        const held = data.held && typeof data.held === 'object' ? data.held as Record<string, unknown> : null;
        let values: Record<string, unknown> = data;
        if (verdict === 'verified' && held) {
          values = { ...data, ...held };
          for (const key of RANK_FIELDS) update[key] = held[key] ?? 0;
          update.held = FieldValue.delete();
        } else if (verdict !== 'verified' && RANK_FIELDS.some((key) => key in data)) {
          Object.assign(update, heldFields(data));
        }
        if (verdict === 'verified' && result) {
          const simulated = simulatedRowValues(snap.ref.path, result, 'update');
          Object.assign(update, simulated);
          if (typeof simulated.cash === 'number') values = { ...values, cash: simulated.cash };
        }
        tx.update(snap.ref, update);
        out.written.push(snap.ref);
        const board = /^boards\/([^/]+)\/scores\/[^/]+$/.exec(snap.ref.path)?.[1];
        if (verdict === 'verified' && board) out.ranked.push(globalTopRowFrom(values, board));
      }
      return out;
    });
    written.push(...settled.written);
    erasing.push(...settled.erasing);
    ranked.push(...settled.ranked);
  }
  return { written, erasing, ranked };
}

/** The verdict one row gets: a run that verified but may not rank on the row's
 *  board, judged from the re-simulated summary and end state, is held there as
 *  divergent with the rule it broke (scoreRules.ts). */
function rowJudgement(rowPath: string, result: ReSimResult): RowJudgement {
  if (result.verdict !== 'verified') return { verdict: result.verdict, reason: String(result.reason ?? result.divergence?.field ?? 'unknown') };
  const target = boardOfRowPath(rowPath);
  if (!target || !result.summary) return { verdict: 'divergent', reason: 'board-ineligible' };
  const ineligible = simulatedRunIneligibility(target.kind, target.board, result.summary, { freeplayBankable: result.freeplayBankable === true });
  return ineligible ? { verdict: 'divergent', reason: ineligible } : { verdict: 'verified' };
}

/** The cash a freeplay board stores: the re-simulated cash at the multiplier the game
 *  showed at the end of the run, as the freeplay panel shows it. */
function simulatedFreeplayCash(result: ReSimResult): number {
  const summary = result.summary;
  return canonicalLeaderboardCash(Math.max(n(summary?.cashEarned), n(summary?.credits)), true, result.freeplayScoreMultiplier);
}

/** The fields a verified row takes from its re-simulation: the modifier line (or none,
 *  removed when `mode` is an update) and, on a freeplay board, the cash. */
function simulatedRowValues(rowPath: string, result: ReSimResult, mode: 'set' | 'update'): Record<string, unknown> {
  if (result.verdict !== 'verified') return {};
  const out: Record<string, unknown> = {};
  if (result.meta) out.meta = result.meta.slice(0, 240);
  else if (mode === 'update') out.meta = FieldValue.delete();
  const target = boardOfRowPath(rowPath);
  if (target?.kind === 'standard' && boardIsFreeplay(target.board)) out.cash = simulatedFreeplayCash(result);
  return out;
}

/** The board path of a score row: `boards/<id>`, `gauntletProtocolBoards/<week>` and so on. */
function boardPathOf(row: ScoreRowRef): string {
  return row.parent.parent?.path ?? row.parent.path;
}

/** What a row was settled with: `judged`, or that writeScoreVerdict left it alone. */
function rowOutcome(row: ScoreRowRef, judged: RowJudgement, erasing: string[]): RowOutcome {
  return { board: boardPathOf(row), ...(erasing.includes(row.path) ? { verdict: 'unverifiable', reason: 'player-deleted' } : judged) };
}

const VERDICT_SEVERITY: Record<ReSimResult['verdict'], number> = { verified: 0, unverifiable: 1, divergent: 2 };

/** The answer a run gets from its rows: the first of the worst-settled rows, or the
 *  replay's own verdict when it has no rows. */
function worstOutcome(result: ReSimResult, rows: RowOutcome[]): RowJudgement {
  const worst = rows.reduce<RowOutcome | null>((acc, row) => (!acc || VERDICT_SEVERITY[row.verdict] > VERDICT_SEVERITY[acc.verdict] ? row : acc), null);
  if (!worst) return { verdict: result.verdict, ...(result.reason ? { reason: result.reason } : {}) };
  return { verdict: worst.verdict, ...(worst.reason ? { reason: worst.reason } : {}) };
}

/** Settle a run's score rows on its board kinds, each by rowJudgement, and the
 *  global-top aggregate (verified rows in, anything else out). Gauntlet Protocol rows
 *  are judged as a chain (reverifyProtocolRows). Returns the rows written and what
 *  happened to each. */
async function settleRows(runId: string, result: ReSimResult, rows: ScoreRowRef[]): Promise<{ written: ScoreRowRef[]; outcomes: RowOutcome[] }> {
  const byVerdict = new Map<ReSimResult['verdict'], ScoreRowRef[]>();
  const judgements = rows.filter((ref) => boardOfRowPath(ref.path)).map((row) => ({ row, judged: rowJudgement(row.path, result) }));
  for (const { row, judged } of judgements) byVerdict.set(judged.verdict, [...(byVerdict.get(judged.verdict) ?? []), row]);
  const erasing: string[] = [];
  const written: ScoreRowRef[] = [];
  const heldBoards = new Set<string>();
  for (const [verdict, group] of byVerdict) {
    const settled = await writeScoreVerdict(group, verdict, result);
    written.push(...settled.written);
    erasing.push(...settled.erasing);
    if (verdict !== 'verified') {
      for (const row of group) heldBoards.add(boardOfRowPath(row.path)?.board ?? '');
      continue;
    }
    // Best-effort, as before: an aggregate failure must not reject a verified score.
    for (const row of strongestRowPerBoard(settled.ranked)) {
      await updateGlobalTop(row).catch((error) => console.warn('globalTop aggregate update failed', error));
    }
  }
  if (result.verdict !== 'verified') {
    await pruneGlobalTop((row) => row.runId === runId);
  } else if (heldBoards.size > 0) {
    await pruneGlobalTop((row) => row.runId === runId && heldBoards.has(row.board));
  }
  return { written, outcomes: judgements.map(({ row, judged }) => rowOutcome(row, judged, erasing)) };
}

/** Apply a verdict everywhere the server publishes a run's score (settleRows) and
 *  record the worst row's reason for the operator. */
async function applyVerdict(runId: string, result: ReSimResult, rows: ScoreRowRef[], source: string): Promise<void> {
  const settled = await settleRows(runId, result, rows);
  await writeVerificationReason(runId, result, worstOutcome(result, settled.outcomes), settled.written, source);
}

function compactUnknown(value: unknown): unknown {
  if (value === undefined) return null;
  if (value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') {
    return typeof value === 'string' ? value.slice(0, 240) : value;
  }
  try {
    return JSON.stringify(value).slice(0, 240);
  } catch {
    return String(value).slice(0, 240);
  }
}

function compactDivergence(result: ReSimResult): Record<string, unknown> | undefined {
  if (result.divergence) {
    return {
      field: result.divergence.field.slice(0, 80),
      expected: compactUnknown(result.divergence.expected),
      actual: compactUnknown(result.divergence.actual),
      ...(result.divergence.at ? { at: result.divergence.at } : {}),
    };
  }
  return undefined;
}

function compactReason(result: ReSimResult): Record<string, unknown> {
  const out: Record<string, unknown> = {
    verdict: result.verdict,
    reason: String(result.reason ?? result.divergence?.field ?? 'unknown').slice(0, 160),
  };
  const divergence = compactDivergence(result);
  if (divergence) out.divergence = divergence;
  return out;
}

/** Record why a run is not public for the operator (runVerificationReasons/{runId}),
 *  or remove the record once it is: the `outcome` its rows were settled with, the
 *  replay's divergence, and the boards of the rows written. Board paths, never row
 *  IDs, which carry the player's uid. */
async function writeVerificationReason(runId: string, result: ReSimResult, outcome: RowJudgement, rows: ScoreRowRef[], source: string): Promise<void> {
  const ref = db.doc(`${VERIFY_REASON_COLLECTION}/${runId}`);
  if (outcome.verdict === 'verified') {
    await ref.delete().catch(() => undefined);
    return;
  }
  const reported: ReSimResult = result.verdict === outcome.verdict
    ? { ...result, ...(outcome.reason ? { reason: outcome.reason } : {}) }
    : { verdict: outcome.verdict, ...(outcome.reason ? { reason: outcome.reason } : {}) };
  await ref.set({
    schemaVersion: 1,
    runId,
    ...compactReason(reported),
    rowCount: rows.length,
    boardPaths: [...new Set(rows.map(boardPathOf))].slice(0, 20),
    source,
    verifyTs: FieldValue.serverTimestamp(),
  }, { merge: false });
}

/** The bundled engine boots with identity balance and no daily override; inject
 *  the live config docs so re-simulation runs under the same math the player saw.
 *  reSimulate itself compares balance versions and returns 'unverifiable' when
 *  the run was recorded under a balance we no longer have. */
interface ReSimConfigDocs {
  balance: Record<string, unknown> | null;
  balanceExists: boolean;
  dailyOverride: Record<string, unknown> | null;
  weeklyOverride: Record<string, unknown> | null;
  weeklyGauntlet: Record<string, unknown> | null;
}

async function loadReSimConfig(): Promise<ReSimConfigDocs> {
  const [balanceSnap, overrideSnap, weeklyOverrideSnap, weeklyGauntletSnap] = await Promise.all([
    db.doc('config/balance').get(),
    db.doc('config/dailyOverride').get(),
    db.doc('config/weeklyOverride').get(),
    db.doc('config/weeklyGauntlet').get(),
  ]);
  const balance = balanceSnap.exists ? balanceSnap.data() as Record<string, unknown> : null;
  const dailyOverride = overrideSnap.exists ? overrideSnap.data() as Record<string, unknown> : null;
  const weeklyOverride = weeklyOverrideSnap.exists ? weeklyOverrideSnap.data() as Record<string, unknown> : null;
  const weeklyGauntlet = weeklyGauntletSnap.exists ? weeklyGauntletSnap.data() as Record<string, unknown> : null;
  setBalanceDoc(balance);
  setDailyOverrideDoc(dailyOverride);
  setWeeklyOverrideDoc(weeklyOverride);
  return { balance, balanceExists: balanceSnap.exists, dailyOverride, weeklyOverride, weeklyGauntlet };
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) out[key] = canonicalize(entry);
    }
    return out;
  }
  return value;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function snapshotNotAuthentic(): ReSimResult {
  return { verdict: 'unverifiable', reason: 'snapshot not authentic' };
}

function authenticateSetupSnapshots(run: Record<string, unknown>, config: ReSimConfigDocs): ReSimResult | null {
  const setup = (run.setup ?? {}) as Record<string, unknown>;
  // A run has one mode: live play starts a daily, weekly, Champion Gauntlet or
  // Protocol run, never two, and each would apply its own snapshot.
  if (runModes(setup, (run.summary ?? {}) as Record<string, unknown>).length > 1) {
    return { verdict: 'unverifiable', reason: 'run names more than one mode' };
  }
  // Presence must be symmetric: identity balance (no live doc) means the run
  // must carry NO snapshot, and a published live doc means it must carry one
  // that canonically matches. Either asymmetry is a forgery or a stale record.
  if (config.balanceExists !== ('balance' in setup)) return snapshotNotAuthentic();
  if (config.balanceExists && canonicalJson(setup.balance) !== canonicalJson(config.balance)) {
    return snapshotNotAuthentic();
  }

  // setupReplayGame applies setup.daily whenever it is present, so it must be
  // authenticated whenever present — a non-daily run smuggling a daily snapshot
  // (easy boons) would otherwise re-simulate under forged rules.
  const summary = (run.summary ?? {}) as Record<string, unknown>;
  const dailyId = typeof summary.daily === 'string' ? summary.daily : '';
  if (!dailyId && 'daily' in setup) return snapshotNotAuthentic();
  if (dailyId) {
    const expectedDaily = dailyChallengeForId(dailyId);
    if (!expectedDaily || !('daily' in setup)) return snapshotNotAuthentic();
    if (canonicalJson(setup.daily) !== canonicalJson(expectedDaily)) return snapshotNotAuthentic();
  }
  const weeklyId = typeof summary.weekly === 'string' ? summary.weekly : '';
  if (!weeklyId && 'weekly' in setup) return snapshotNotAuthentic();
  if (weeklyId) {
    // the challenge the client built: the week's own, or the live override for it
    const expectedWeekly = weeklyChallengeForId(weeklyId, getWeeklyOverrideDoc());
    if (!expectedWeekly || !('weekly' in setup)) return snapshotNotAuthentic();
    if (canonicalJson(setup.weekly) !== canonicalJson(expectedWeekly)) return snapshotNotAuthentic();
  }
  const gauntletWeek = typeof summary.gauntlet === 'string' ? summary.gauntlet : '';
  if (!gauntletWeek && ('gauntlet' in setup || 'gauntletProtocol' in setup)) return snapshotNotAuthentic();
  if (gauntletWeek) {
    if ('gauntletProtocol' in setup) {
      const proto = setup.gauntletProtocol as Record<string, unknown>;
      if (proto.week !== gauntletWeek) return snapshotNotAuthentic();
    } else {
      // The client plays the crowned doc as it reads it (sanitized, without the
      // operator fields), on the crowned run's own map, difficulty and seed.
      const crowned = sanitizeWeeklyGauntletDoc(config.weeklyGauntlet);
      if (!crowned || crowned.week !== gauntletWeek || !('gauntlet' in setup)) return snapshotNotAuthentic();
      if (canonicalJson(setup.gauntlet) !== canonicalJson(crowned)) return snapshotNotAuthentic();
      if (setup.map !== crowned.map || setup.diff !== crowned.diff || n(setup.seed, -1) !== crowned.seed) return snapshotNotAuthentic();
    }
  }
  // Starting credits and cores are recorded by the client, so they must be the ones
  // live play gives this setup (for a Protocol leg, its bank, checked as a chain).
  const start = expectedStartingResources(run);
  if (!start || n(setup.startingCash, -1) !== start.cash || n(setup.startingLives, -1) !== start.lives) {
    return { verdict: 'unverifiable', reason: 'starting resources not authentic' };
  }
  return null;
}

// Re-simulation wall-clock budget (ms) for one run. A run that needs longer is
// `unverifiable` and held, so the cap must clear the longest honest run with margin:
// the measured worst case is a freeplay run to wave 100, 82 to 94 s on Node 22
// (docs/store/cost.md). It stays under RESIM_RUNTIME's 300 s timeout so a
// pathological run ends in a verdict, not a Function timeout.
const VERIFY_RESIM_WALL_CLOCK_MS = 240_000;
// Gauntlet Protocol verifies up to three legs in one call. Legs are 20 to 30 waves
// (about 1.4 s measured), so 60 s each keeps all three under the 300 s timeout.
const PROTOCOL_LEG_RESIM_WALL_CLOCK_MS = 60_000;

/** Re-simulate runs/{runId} under the live config docs and return the verdict.
 *  Snapshot authentication runs first, so a forged balance or challenge snapshot
 *  is `unverifiable` before any simulation. */
async function reSimVerdict(runId: string, wallClockMs = VERIFY_RESIM_WALL_CLOCK_MS): Promise<ReSimResult> {
  const bundle = await readReSimBundle(runId);
  if (!bundle.bundle) return { verdict: 'unverifiable', reason: bundle.reason ?? 'unverifiable' };
  const config = await loadReSimConfig();
  return authenticateSetupSnapshots(bundle.bundle.run, config)
    ?? reSimulate(bundle.bundle, { wallClockMs });
}

/** One leg as the chain check reads it, from its stored doc and a summary (recorded or re-simulated). */
function protocolLegRecord(runId: string, run: Record<string, unknown>, summary: Record<string, unknown>): GauntletProtocolLegRecord {
  const setup = (run.setup ?? {}) as Record<string, unknown>;
  const meta = setup.gauntletProtocol;
  return {
    runId,
    setup: {
      map: String(setup.map ?? ''),
      diff: String(setup.diff ?? ''),
      seed: n(setup.seed, -1),
      startingCash: n(setup.startingCash, -1),
      startingLives: n(setup.startingLives, -1),
      ...(meta && typeof meta === 'object' && !Array.isArray(meta) ? { gauntletProtocol: meta as Record<string, unknown> } : {}),
    },
    summary: { outcome: String(summary.outcome ?? ''), credits: n(summary.credits), coresLeft: n(summary.coresLeft) },
  };
}

type ProtocolChainCheck =
  | { ok: true; runs: Record<string, unknown>[]; route: unknown; gauntletRunId: string }
  | { ok: false; reason: string; verdict: ReSimResult['verdict']; detail?: HeldDetail };

/**
 * Judge a Gauntlet Protocol run from its legs: every leg must exist and, where it
 * has an owner record, belong to `uid`; the legs must form one chain of the week's
 * route (gauntletProtocolChainProblem), by their recorded summaries and again by
 * their re-simulated ones; and every leg must re-simulate as verified.
 */
async function verifyProtocolChain(week: string, runIds: string[], uid: string, source: string): Promise<ProtocolChainCheck> {
  const [legSnaps, ownerSnaps] = await Promise.all([
    Promise.all(runIds.map((id) => db.doc(`runs/${id}`).get())),
    Promise.all(runIds.map((id) => db.doc(`${RUN_OWNERS}/${id}`).get())),
  ]);
  if (legSnaps.some((snap) => !snap.exists)) return { ok: false, reason: 'missing-leg-replay', verdict: 'unverifiable' };
  if (ownerSnaps.some((snap) => snap.exists && snap.get('uid') !== uid)) return { ok: false, reason: 'replay-owner-mismatch', verdict: 'divergent' };
  const runs = legSnaps.map((snap) => snap.data() as Record<string, unknown>);
  const recorded = runs.map((run) => (run.summary ?? {}) as Record<string, unknown>);
  const recordedProblem = gauntletProtocolChainProblem(week, runs.map((run, i) => protocolLegRecord(runIds[i], run, recorded[i])));
  if (recordedProblem) return { ok: false, reason: recordedProblem, verdict: 'divergent' };
  for (let i = 0; i < runs.length; i++) {
    if (recorded[i].gauntlet !== week || n(recorded[i].gauntletLeg) !== i + 1) return { ok: false, reason: 'leg-summary-mismatch', verdict: 'divergent' };
  }
  const simulated: Record<string, unknown>[] = [];
  for (let i = 0; i < runIds.length; i++) {
    const result = await reSimVerdict(runIds[i], PROTOCOL_LEG_RESIM_WALL_CLOCK_MS);
    await writeVerificationReason(runIds[i], result, worstOutcome(result, []), [], source);
    if (result.verdict !== 'verified' || !result.summary) {
      const detail = heldDetail(result);
      return { ok: false, reason: `leg-${i + 1}-${result.verdict}`, verdict: result.verdict, ...(detail ? { detail } : {}) };
    }
    simulated.push(result.summary);
  }
  const replayedProblem = gauntletProtocolChainProblem(week, runs.map((run, i) => protocolLegRecord(runIds[i], run, simulated[i])));
  if (replayedProblem) return { ok: false, reason: replayedProblem, verdict: 'divergent' };
  const firstMeta = ((runs[0].setup ?? {}) as Record<string, unknown>).gauntletProtocol as Record<string, unknown>;
  return { ok: true, runs, route: firstMeta.route, gauntletRunId: String(firstMeta.gauntletRunId ?? '') };
}

/** Re-judge each Gauntlet Protocol row of a run as a whole chain. Returns the rows
 *  written and what happened to each. */
async function reverifyProtocolRows(rows: ScoreRowRef[], source: string): Promise<{ written: ScoreRowRef[]; outcomes: RowOutcome[] }> {
  const out = { written: [] as ScoreRowRef[], outcomes: [] as RowOutcome[] };
  for (const row of rows) {
    const snap = await row.get();
    if (!snap.exists) continue;
    const week = row.parent.parent?.id ?? '';
    const ids = validDeletedRunIds(Array.isArray(snap.get('gauntletRunIds')) ? snap.get('gauntletRunIds') : []).slice(0, MAX_PROTOCOL_LEGS);
    const check = ids.length > 0
      ? await verifyProtocolChain(week, ids, String(snap.get('uid') ?? ''), source)
      : { ok: false as const, reason: 'bad-leg-count', verdict: 'divergent' as const };
    const judged: RowJudgement = check.ok ? { verdict: 'verified' } : { verdict: check.verdict, reason: check.reason };
    const settled = await writeScoreVerdict([row], judged.verdict);
    out.written.push(...settled.written);
    out.outcomes.push(rowOutcome(row, judged, settled.erasing));
  }
  return out;
}

/** Re-verify one run (admin verifyRun), settle every row that names it, and answer
 *  with the worst verdict a row was settled with and what happened to each row. */
async function verifyRunCore(runId: string, source = 'callable'): Promise<VerifyRunResult> {
  const result = await reSimVerdict(runId);
  const rows = await scoreRowsForRun(runId);
  const protocolRows = rows.filter((row) => /^gauntletProtocolBoards\//.test(row.path));
  const settled = await settleRows(runId, result, rows);
  // after settleRows: the chain check rewrites this run's reason doc as a leg's
  const protocol = await reverifyProtocolRows(protocolRows, source);
  const outcomes = [...settled.outcomes, ...protocol.outcomes];
  const worst = worstOutcome(result, outcomes);
  await writeVerificationReason(runId, result, worst, [...settled.written, ...protocol.written], source);
  return {
    runId,
    verdict: worst.verdict,
    ...(worst.reason ? { reason: worst.reason } : {}),
    ...(result.divergence ? { divergence: compactDivergence(result) as ReSimResult['divergence'] } : {}),
    rowsUpdated: settled.written.length + protocol.written.length,
    rows: outcomes,
  };
}

async function allowRateLimitedAction(key: string, uncounted?: (tx: RateLimitTransaction) => Promise<boolean>): Promise<boolean> {
  try {
    return await rateLimitOk(db as unknown as RateLimitStore, key, uncounted);
  } catch (error) {
    if (error instanceof RateLimitUnavailableError) {
      throw new HttpsError('unavailable', 'rate-limit-unavailable');
    }
    throw error;
  }
}

/** allowRateLimitedAction for a player's own call. While the player is being deleted it
 *  counts nothing, so the deletion leaves no counter naming them, and lets the call
 *  through: every caller checks playerDeleted next and refuses it. */
function allowRateLimitedCall(uid: string, prefix = ''): Promise<boolean> {
  return allowRateLimitedAction(`${prefix}${uid}`, (tx) => playerDeleted(uid, tx as unknown as Transaction));
}

interface FeedbackSubmitResult {
  accepted: boolean;
  reason?: string;
  id?: string;
  token?: string;
}

interface FeedbackReplyRow {
  id: string;
  ctx: string;
  ts: number;
  reply: string;
  replyTs: number;
  status: string;
}

interface FeedbackRepliesResult {
  replies: FeedbackReplyRow[];
}

interface EntitlementPurchaseResult {
  granted: boolean;
  alreadyOwned: boolean;
  cosmeticIds: string[];
  salvageBalance: number;
}

const ENTITLEMENT_REQUEST_RE = /^[A-Za-z0-9_-]{8,80}$/;

/**
 * The single grant path for cosmetic entitlements. The transaction owns the
 * catalog price, wallet check, entitlement snapshot, and immutable receipt.
 * A later payment webhook can call the same internal shape with a different
 * source; this task deliberately exposes only Salvage purchases.
 */
async function grantSalvageEntitlement(uid: string, cosmeticId: string, requestId: string): Promise<EntitlementPurchaseResult> {
  const entitlementRef = db.doc(`entitlements/${uid}`);
  const receiptRef = entitlementRef.collection('grants').doc(requestId);
  return db.runTransaction(async (tx) => {
    const [entitlementSnap, receiptSnap, deleting] = await Promise.all([
      tx.get(entitlementRef),
      tx.get(receiptRef),
      playerDeleted(uid, tx),
    ]);
    if (deleting) throw new HttpsError('failed-precondition', 'player-deleted');
    const current = readEntitlementState(entitlementSnap.exists ? entitlementSnap.data() : undefined);

    if (receiptSnap.exists) {
      if (receiptSnap.get('cosmeticId') !== cosmeticId) {
        throw new HttpsError('already-exists', 'request-id-reused');
      }
      return {
        granted: true,
        alreadyOwned: current.cosmeticIds.includes(cosmeticId),
        cosmeticIds: current.cosmeticIds,
        salvageBalance: current.salvageBalance,
      };
    }

    const purchase = applySalvagePurchase(current, cosmeticId);
    if (!purchase.ok) {
      if (purchase.reason === 'unknown-cosmetic') throw new HttpsError('invalid-argument', 'unknown-cosmetic');
      throw new HttpsError('failed-precondition', 'insufficient-salvage');
    }
    if (purchase.alreadyOwned) {
      return {
        granted: true,
        alreadyOwned: true,
        cosmeticIds: purchase.state.cosmeticIds,
        salvageBalance: purchase.state.salvageBalance,
      };
    }

    tx.set(entitlementRef, {
      schemaVersion: 1,
      uid,
      cosmeticIds: purchase.state.cosmeticIds,
      salvageBalance: purchase.state.salvageBalance,
      salvageSpent: purchase.state.salvageSpent,
      updatedAt: FieldValue.serverTimestamp(),
    }, { merge: false });
    tx.create(receiptRef, {
      schemaVersion: 1,
      uid,
      cosmeticId,
      source: 'salvage',
      cost: purchase.cost,
      requestId,
      grantedAt: FieldValue.serverTimestamp(),
    });
    return {
      granted: true,
      alreadyOwned: false,
      cosmeticIds: purchase.state.cosmeticIds,
      salvageBalance: purchase.state.salvageBalance,
    };
  });
}

const purchaseCosmeticEntitlement = onCall(
  callableOptions(10),
  async (req: CallableRequest): Promise<EntitlementPurchaseResult> => {
    const uid = requireAuthUid(req);
    const data = req.data as Record<string, unknown> | undefined;
    const cosmeticId = typeof data?.cosmeticId === 'string' ? data.cosmeticId : '';
    const requestId = typeof data?.requestId === 'string' ? data.requestId : '';
    if (!ENTITLEMENT_REQUEST_RE.test(requestId)) throw new HttpsError('invalid-argument', 'bad-request-id');
    return grantSalvageEntitlement(uid, cosmeticId, requestId);
  },
);

export { purchaseCosmeticEntitlement };

function readFeedbackPayload(raw: unknown): { uid: string; text: string; ctx: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  const uid = String(d.uid ?? '');
  if (!validUid(uid)) return null;
  const text = String(d.text ?? '').trim();
  const ctx = String(d.ctx ?? '').slice(0, 200);
  if (text.length < 1) return null;
  return { uid, text: text.slice(0, 1000), ctx };
}

function millis(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (v && typeof v === 'object' && 'toMillis' in v && typeof v.toMillis === 'function') {
    return Number(v.toMillis());
  }
  return 0;
}

export const submitFeedback = onCall(
  callableOptions(10),
  async (req: CallableRequest): Promise<FeedbackSubmitResult> => {
    const authUid = requireAuthUid(req);
    const payload = readFeedbackPayload(req.data);
    if (!payload) throw new HttpsError('invalid-argument', 'bad-feedback');
    const feedback = { ...payload, uid: authUid };
    if (!(await allowRateLimitedCall(feedback.uid, 'feedback_'))) {
      return { accepted: false, reason: 'rate-limited' };
    }

    const token = newFeedbackToken();
    const ref = db.collection('feedback').doc();
    // The doc carries the uid, so it lands only while no deletion of that player is running.
    const written = await db.runTransaction(async (tx) => {
      if (await playerDeleted(feedback.uid, tx)) return false;
      tx.create(ref, {
        uid: feedback.uid,
        text: feedback.text,
        ts: Date.now(),
        ctx: feedback.ctx,
        status: 'open',
        replyTokenHash: feedbackTokenHash(token),
        serverTs: FieldValue.serverTimestamp(),
      });
      return true;
    });
    if (!written) return { accepted: false, reason: 'player-deleted' };
    return { accepted: true, id: ref.id, token };
  },
);

export const fetchFeedbackReplies = onCall(
  callableOptions(10),
  async (req: CallableRequest): Promise<FeedbackRepliesResult> => {
    const receipts = sanitizeFeedbackReceipts((req.data as Record<string, unknown> | undefined)?.receipts);
    if (receipts.length === 0) return { replies: [] };
    const rows = await Promise.all(receipts.map(async ({ id, token }) => {
      const snap = await db.doc(`feedback/${id}`).get();
      if (!snap.exists) return null;
      const data = snap.data() as Record<string, unknown>;
      if (data.replyTokenHash !== feedbackTokenHash(token)) return null;
      const reply = typeof data.reply === 'string' ? data.reply : '';
      if (!reply) return null;
      return {
        id,
        ctx: typeof data.ctx === 'string' ? data.ctx : '',
        ts: millis(data.ts),
        reply,
        replyTs: millis(data.replyTs),
        status: typeof data.status === 'string' ? data.status : 'open',
      };
    }));
    return { replies: rows.filter((row): row is FeedbackReplyRow => row !== null) };
  },
);

/** The claimed values a refused call echoes back. */
function claimedOf(claim: ClaimedScore): SubmitResult['claimed'] {
  return { cash: claim.cash, kills: claim.kills, wave: claim.wave };
}

/** Every score callable validates its input, then spends the caller's rate limit
 *  before it reads anything, so a flood of calls costs no replay reads. */
const RATE_LIMITED = (claim: ClaimedScore): SubmitResult => ({ accepted: false, reason: 'rate-limited', claimed: claimedOf(claim) });

export const submitScore = onCall(
  callableOptions(SCORE_MAX_INSTANCES, RESIM_RUNTIME),
  async (req: CallableRequest): Promise<SubmitResult> => {
    const authUid = requireAuthUid(req);
    const board = String((req.data as Record<string, unknown> | undefined)?.board ?? '');
    if (!validBoard(board)) throw new HttpsError('invalid-argument', 'bad-board');
    const claim = readClaim((req.data as Record<string, unknown> | undefined)?.entry);
    if (!claim) throw new HttpsError('invalid-argument', 'bad-entry');
    if (claim.daily || claim.weekly || claim.gauntlet) throw new HttpsError('invalid-argument', 'ritual-on-board');
    if (!(await allowRateLimitedCall(authUid))) return RATE_LIMITED(claim);
    return processSubmit({ ...claim, uid: authUid }, board, 'standard');
  },
);

export const submitDailyScore = onCall(
  callableOptions(SCORE_MAX_INSTANCES, RESIM_RUNTIME),
  async (req: CallableRequest): Promise<SubmitResult> => {
    const authUid = requireAuthUid(req);
    const dailyId = String((req.data as Record<string, unknown> | undefined)?.dailyId ?? '');
    if (!DAILY_BOARD_RE.test(dailyId)) throw new HttpsError('invalid-argument', 'bad-daily');
    if (!dailyIsCurrent(dailyId)) throw new HttpsError('failed-precondition', 'stale-daily');
    const claim = readClaim((req.data as Record<string, unknown> | undefined)?.entry);
    if (!claim) throw new HttpsError('invalid-argument', 'bad-entry');
    if (!(await allowRateLimitedCall(authUid))) return RATE_LIMITED(claim);
    return processSubmit({ ...claim, uid: authUid, freeplay: false, daily: dailyId }, dailyId, 'daily');
  },
);

export const submitWeeklyScore = onCall(
  callableOptions(SCORE_MAX_INSTANCES, RESIM_RUNTIME),
  async (req: CallableRequest): Promise<SubmitResult> => {
    const authUid = requireAuthUid(req);
    const weeklyId = String((req.data as Record<string, unknown> | undefined)?.weeklyId ?? '');
    if (!WEEKLY_BOARD_RE.test(weeklyId)) throw new HttpsError('invalid-argument', 'bad-weekly');
    if (!weeklyIsCurrent(weeklyId)) throw new HttpsError('failed-precondition', 'stale-weekly');
    const claim = readClaim((req.data as Record<string, unknown> | undefined)?.entry);
    if (!claim) throw new HttpsError('invalid-argument', 'bad-entry');
    if (!(await allowRateLimitedCall(authUid))) return RATE_LIMITED(claim);
    return processSubmit({ ...claim, uid: authUid, freeplay: false, weekly: weeklyId }, weeklyId, 'weekly');
  },
);

export const submitGauntletScore = onCall(
  callableOptions(SCORE_MAX_INSTANCES, RESIM_RUNTIME),
  async (req: CallableRequest): Promise<SubmitResult> => {
    const authUid = requireAuthUid(req);
    const week = String((req.data as Record<string, unknown> | undefined)?.week ?? '');
    if (!WEEKLY_BOARD_RE.test(week)) throw new HttpsError('invalid-argument', 'bad-gauntlet');
    if (!weeklyIsCurrent(week)) throw new HttpsError('failed-precondition', 'stale-gauntlet');
    const claim = readClaim((req.data as Record<string, unknown> | undefined)?.entry);
    if (!claim) throw new HttpsError('invalid-argument', 'bad-entry');
    if (!(await allowRateLimitedCall(authUid))) return RATE_LIMITED(claim);
    const gauntlet = await db.doc('config/weeklyGauntlet').get();
    if (!gauntlet.exists || gauntlet.get('week') !== week) throw new HttpsError('failed-precondition', 'gauntlet-not-crowned');
    return processSubmit({ ...claim, uid: authUid, freeplay: false, gauntlet: week }, week, 'gauntlet');
  },
);

export const submitGauntletProtocolScore = onCall(
  callableOptions(SCORE_MAX_INSTANCES, RESIM_RUNTIME),
  async (req: CallableRequest): Promise<SubmitResult> => {
    const authUid = requireAuthUid(req);
    const data = req.data as Record<string, unknown> | undefined;
    const week = String(data?.week ?? '');
    if (!WEEKLY_BOARD_RE.test(week)) throw new HttpsError('invalid-argument', 'bad-gauntlet-protocol');
    if (!weeklyIsCurrent(week)) throw new HttpsError('failed-precondition', 'stale-gauntlet-protocol');
    const claim = readClaim(data?.entry);
    if (!claim) throw new HttpsError('invalid-argument', 'bad-entry');
    // A Protocol run has one to three legs; anything else is refused before any read.
    const rawRunIds = data?.runIds;
    if (!Array.isArray(rawRunIds) || rawRunIds.length < 1 || rawRunIds.length > MAX_PROTOCOL_LEGS) {
      throw new HttpsError('invalid-argument', 'bad-leg-runids');
    }
    const runIds = rawRunIds.map((id) => String(id));
    if (runIds.some((id, index) => !RUN_ID_RE.test(id) || runIds.indexOf(id) !== index) || claim.runId !== runIds[runIds.length - 1]) {
      throw new HttpsError('invalid-argument', 'bad-leg-runids');
    }
    const claimed = claimedOf(claim);
    if (!(await allowRateLimitedCall(authUid))) return RATE_LIMITED(claim);
    if (await playerDeleted(authUid)) return { accepted: false, reason: 'player-deleted', claimed };

    const replay = await checkReplay({ ...claim, uid: authUid, freeplay: false, gauntlet: week }, week, 'protocol');
    if (replay.reason) return { accepted: false, reason: replay.reason, claimed };

    const chain = await verifyProtocolChain(week, runIds, authUid, 'gauntlet-protocol-submit');
    if (!chain.ok) return { accepted: false, reason: chain.reason, claimed, ...(chain.detail ? { detail: chain.detail } : {}) };

    const acceptedAt = Date.now();
    const totals = chain.runs.reduce<{ wave: number; kills: number; cash: number }>((acc, run) => {
      const summary = (run.summary ?? {}) as Record<string, unknown>;
      acc.wave += Math.max(0, Math.floor(n(summary.wave)));
      acc.kills += Math.max(0, Math.floor(n(summary.kills)));
      acc.cash += Math.max(0, Math.floor(n(summary.cashEarned)));
      return acc;
    }, { wave: 0, kills: 0, cash: 0 });
    const stored = {
      name: boardName(claim.name, authUid),
      cash: totals.cash,
      kills: totals.kills,
      wave: totals.wave,
      freeplay: false,
      ts: acceptedAt,
      clientTs: claim.ts,
      uid: authUid,
      runId: claim.runId,
      gauntlet: week,
      gauntletRunId: chain.gauntletRunId,
      gauntletRunIds: runIds,
      route: chain.route,
      serverTs: FieldValue.serverTimestamp(),
      verify: 'verified',
    };
    const docId = `${authUid}_${chain.gauntletRunId}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 180);
    const rowRef = db.collection(`gauntletProtocolBoards/${week}/scores`).doc(docId);
    const written = await postScoreRow(authUid, rowRef, stored);
    if (!written) return { accepted: false, reason: 'player-deleted', claimed };
    return { accepted: true, claimed, accepted_values: { cash: totals.cash, kills: totals.kills, wave: totals.wave } };
  },
);

export const verifyRun = onCall(
  callableOptions(5, RESIM_RUNTIME),
  async (req: CallableRequest): Promise<VerifyRunResult> => {
    requireAdmin(req);
    const runId = String((req.data as Record<string, unknown> | undefined)?.runId ?? '');
    if (!RUN_ID_RE.test(runId)) throw new HttpsError('invalid-argument', 'bad-run-id');
    return verifyRunCore(runId);
  },
);

export const crownWeeklyGauntlet = onCall(
  callableOptions(5, { timeoutSeconds: 120 }),
  async (req: CallableRequest): Promise<WeeklyGauntletResult> => {
    requireAdmin(req);
    const now = new Date();
    const week = String((req.data as Record<string, unknown> | undefined)?.week ?? isoWeekId(now));
    if (!WEEKLY_BOARD_RE.test(week)) throw new HttpsError('invalid-argument', 'bad-week');
    const thisWeekStart = isoWeekStart(now);
    const prevStart = thisWeekStart.getTime() - 7 * 24 * 60 * 60 * 1000;
    const prevEnd = thisWeekStart.getTime();
    const snap = await db.collectionGroup('scores')
      .where('freeplay', '==', false)
      .where('verify', '==', 'verified')
      .where('ts', '>=', prevStart)
      .where('ts', '<', prevEnd)
      .orderBy('ts', 'desc')
      .limit(100)
      .get();
    const candidates = snap.docs
      .filter((docSnap) => /^boards\/[^/]+\/scores\/[^/]+$/.test(docSnap.ref.path) && docSnap.get('deletionPending') !== true)
      .map((docSnap) => {
        const data = docSnap.data() as Record<string, unknown>;
        return {
          ref: docSnap.ref,
          uid: String(data.uid ?? ''),
          runId: String(data.runId ?? ''),
          callsign: String(data.name ?? 'WARDEN').slice(0, 20),
          cash: n(data.cash),
          wave: Math.max(0, Math.floor(n(data.wave))),
          kills: Math.max(0, Math.floor(n(data.kills))),
        };
      })
      .filter((row) => RUN_ID_RE.test(row.runId))
      .sort((a, b) => b.cash - a.cash || b.wave - a.wave || b.kills - a.kills);
    for (const champion of candidates) {
      // Read again with the write: the row may have been held, or its player erased,
      // since the query. A run doc can be gone for that reason, so eligibility comes first.
      const result = await db.runTransaction(async (tx) => {
        const row = await tx.get(champion.ref);
        if (row.get('verify') !== 'verified' || row.get('deletionPending') === true) return null;
        if (validUid(champion.uid) && await playerDeleted(champion.uid, tx)) return null;
        const run = (await tx.get(db.doc(`runs/${champion.runId}`))).data() as Record<string, unknown> | undefined;
        const setup = (run?.setup ?? {}) as Record<string, unknown>;
        const summary = (run?.summary ?? {}) as Record<string, unknown>;
        const map = String(summary.map ?? setup.map ?? '');
        const diff = String(summary.diff ?? setup.diff ?? '');
        const seed = Math.floor(n(setup.seed, -1));
        if (!VALID_MAPS.has(map) || !VALID_DIFFS.has(diff) || seed < 0) {
          return { published: false, reason: 'champion-replay-missing-setup' };
        }
        const gauntlet = {
          week,
          runId: champion.runId,
          callsign: champion.callsign,
          map,
          diff,
          seed: seed >>> 0,
          wave: champion.wave,
          kills: champion.kills,
        };
        // config/* is publicly readable, so the doc names no operator.
        tx.set(db.doc('config/weeklyGauntlet'), { ...gauntlet, crownedAt: Date.now(), source: 'callable' }, { merge: false });
        return { published: true, gauntlet };
      });
      if (result) return result;
    }
    return { published: false, reason: 'no-verified-campaign-row' };
  },
);

interface DeleteResult {
  ok: boolean;
  uid: string;
  deleted: {
    telemetry: number;
    runAnalytics: number;
    runCheckpoints: number;
    replayOwners: number;
    /** runOwners records of the deleted replays */
    runOwners: number;
    boardScores: number;
    feedback: number;
    entitlementGrants: number;
    entitlements: number;
    runs: number;
    rateLimits: number;
    replayStreams: number;
    globalTopRows: number;
    authAccounts: number;
    /** replays tied to the uid only by its own pointer, left for operator review */
    skippedRuns: number;
  };
  /** Set when anything was left; the deletion is then not complete and can be retried. */
  errors?: string[];
}

const BATCH = 300;

async function deleteByQuery(build: () => Query): Promise<number> {
  let total = 0;
  for (;;) {
    const snap = await build().limit(BATCH).get();
    if (snap.empty) break;
    const batch = db.batch();
    snap.docs.forEach((d) => batch.delete(d.ref));
    await batch.commit();
    total += snap.size;
    if (snap.size < BATCH) break;
  }
  return total;
}

/** The replays the uid's own score rows name: every row's run, and every leg of a Protocol row. */
async function collectScoreRowRunIds(uid: string): Promise<{ proven: string[]; legs: string[] }> {
  const snap = await db.collectionGroup('scores').where('uid', '==', uid).get();
  return {
    proven: validDeletedRunIds(snap.docs.map((d) => d.get('runId'))),
    legs: validDeletedRunIds(snap.docs.flatMap((d) => {
      const ids = d.get('gauntletRunIds');
      return Array.isArray(ids) ? ids : [];
    })),
  };
}

interface RunArtifactsDeleted {
  runs: number;
  runOwners: number;
  replayOwners: number;
  runCheckpoints: number;
  skippedRuns: number;
  errors: string[];
}

/**
 * Delete the public replays a uid owns, then its private checkpoint chunks. A replay
 * is the uid's when its runOwners record names the uid (the record is written in
 * the replay's own upload batch and never changes), or, for a replay an older
 * client uploaded without a record, when one of the uid's server-written score
 * rows names it. Analytics, checkpoints and replayOwners pointers are player-
 * written, so they only point at candidates and never prove ownership. A replay
 * with no record and no row is left in place with its pointer, so a retry finds
 * it again, and is counted in skippedRuns. The record of a deleted replay goes
 * last, so a failure part way leaves it findable. Board rows must still exist when
 * this runs (deleteMyData deletes them after, keeping any that still name a replay).
 */
async function deleteRunArtifacts(uid: string, proven: string[], legs: string[]): Promise<RunArtifactsDeleted> {
  const out: RunArtifactsDeleted = { runs: 0, runOwners: 0, replayOwners: 0, runCheckpoints: 0, skippedRuns: 0, errors: [] };
  const [recordSnap, pointerSnap] = await Promise.all([
    db.collection(RUN_OWNERS).where('uid', '==', uid).get(),
    db.collection(`replayOwners/${uid}/runs`).get(),
  ]);
  const pointers = new Set(pointerSnap.docs.map((d) => d.id));
  const candidates = validDeletedRunIds([...recordSnap.docs.map((d) => d.id), ...pointers, ...proven, ...legs]);
  const records = new Map(await Promise.all(candidates.map(async (id) => [id, await db.doc(`${RUN_OWNERS}/${id}`).get()] as const)));
  const recordless = candidates.filter((id) => !records.get(id)?.exists);
  const { deletable, skipped } = partitionRunDeletions(recordless, proven.filter((id) => recordless.includes(id)));
  const owned = new Set([...candidates.filter((id) => records.get(id)?.get('uid') === uid), ...deletable]);
  const unproven = new Set(skipped);
  for (const runId of candidates) {
    try {
      const record = records.get(runId);
      const run = await db.doc(`runs/${runId}`).get();
      if (unproven.has(runId) && run.exists) {
        out.skippedRuns += 1;
        continue;
      }
      if (owned.has(runId)) {
        await deleteByQuery(() => db.collection(`runs/${runId}/chunks`));
        // the operator reason doc describes this replay, so it goes with it
        await db.doc(`${VERIFY_REASON_COLLECTION}/${runId}`).delete();
        if (run.exists) { await run.ref.delete(); out.runs += 1; }
      }
      if (pointers.has(runId)) { await db.doc(`replayOwners/${uid}/runs/${runId}`).delete(); out.replayOwners += 1; }
      if (owned.has(runId) && record?.exists) { await record.ref.delete(); out.runOwners += 1; }
    } catch (error) {
      out.errors.push(`runArtifacts: ${runId}: ${String((error as Error)?.message ?? error)}`);
    }
  }
  // Checkpoint chunks are uid-stamped wherever they are; this query needs the chunks.uid
  // collection-group index (firestore.indexes.json), and a failure surfaces for a retry.
  const chunks = await db.collectionGroup('chunks').where('uid', '==', uid).get();
  const checkpointChunks = chunks.docs.filter((d) => d.ref.parent.parent?.parent.id === 'runCheckpoints');
  for (let i = 0; i < checkpointChunks.length; i += BATCH) {
    const batch = db.batch();
    checkpointChunks.slice(i, i + BATCH).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  out.runCheckpoints = checkpointChunks.length;
  return out;
}

/** Take every score row of a player who is being deleted off the rankings for good,
 *  before the rest of the deletion runs. `deletionPending` outlives the deletion
 *  marker, so a row kept as proof for a retry or the operator's review can never be
 *  ranked or crowned again. */
async function unrankScoreRows(uid: string): Promise<void> {
  const snap = await db.collectionGroup('scores').where('uid', '==', uid).get();
  for (let i = 0; i < snap.docs.length; i += BATCH) {
    const batch = db.batch();
    for (const d of snap.docs.slice(i, i + BATCH)) {
      const ranked = RANK_FIELDS.some((key) => key in d.data());
      batch.update(d.ref, { deletionPending: true, ...(ranked ? heldFields(d.data()) : {}) });
    }
    await batch.commit();
  }
}

/** The run IDs a score row names: its own run and, for a Protocol row, every leg. */
function rowRunIds(data: DocumentData): string[] {
  const legs = data.gauntletRunIds;
  return validDeletedRunIds([data.runId, ...(Array.isArray(legs) ? legs : [])]);
}

/**
 * Delete the uid's score rows. With keepProof, a row that names a replay still in
 * runs/ stays: it may be the only proof that a replay with no owner record is this
 * player's, for the retry or the operator's review. Returns the rows deleted and kept.
 */
async function deleteScoreRows(uid: string, keepProof: boolean): Promise<{ deleted: number; kept: number }> {
  const rows = () => db.collectionGroup('scores').where('uid', '==', uid);
  if (!keepProof) return { deleted: await deleteByQuery(rows), kept: 0 };
  const snap = await rows().get();
  const runIds = validDeletedRunIds(snap.docs.flatMap((d) => rowRunIds(d.data())));
  const runSnaps = runIds.length > 0 ? await db.getAll(...runIds.map((id) => db.doc(`runs/${id}`))) : [];
  const remaining = new Set(runSnaps.filter((s) => s.exists).map((s) => s.id));
  const proof = snap.docs.filter((d) => rowRunIds(d.data()).some((id) => remaining.has(id)));
  const gone = snap.docs.filter((d) => !proof.includes(d));
  for (let i = 0; i < gone.length; i += BATCH) {
    const batch = db.batch();
    gone.slice(i, i + BATCH).forEach((d) => batch.delete(d.ref));
    await batch.commit();
  }
  return { deleted: gone.length, kept: proof.length };
}

/** Delete the uid's Firebase Auth account, but only an anonymous one: an operator
 *  typo must never remove a Google-signed-in admin. Returns 1 when deleted. Inside
 *  the Functions emulator it acts only when the Auth emulator is running, because
 *  otherwise the Admin SDK would reach the production project. */
async function deleteAnonymousAuthAccount(uid: string): Promise<number> {
  if (process.env.FUNCTIONS_EMULATOR === 'true' && !process.env.FIREBASE_AUTH_EMULATOR_HOST) return 0;
  try {
    const user = await getAuth().getUser(uid);
    if (user.providerData.length > 0) return 0;
    await getAuth().deleteUser(uid);
    return 1;
  } catch (error) {
    if ((error as { code?: string })?.code === 'auth/user-not-found') return 0;
    throw error;
  }
}

/**
 * deleteMyData: erase everything keyed by one anonymous uid. Two callers:
 *   - the operator (admin) names any `uid`, for a removal request by email;
 *   - a signed-in player sends no uid and erases their own. The server uses the
 *     verified auth uid, so a player can never name someone else's (uids are
 *     public on board rows), and the call is rate-limited per uid.
 * It first writes the deletedPlayers/{uid} marker, which stops any score still in
 * flight from publishing and, through the rules, any new upload that names the
 * player, until DELETION_MARKER_TTL_MS after a run of it has finished; without the
 * marker nothing is erased. The
 * order and what each failure keeps is runErasure's (deleteHelpers.ts). Steps are
 * idempotent so a partial failure can be retried; every failure, and every replay
 * left for review, is in `errors` and makes `ok` false. The anonymous Auth account
 * goes last and only when nothing was left, so a player can always retry under the
 * same uid.
 */
export const deleteMyData = onCall(
  callableOptions(5, { timeoutSeconds: 300 }),
  async (req: CallableRequest): Promise<DeleteResult> => {
    const requested = (req.data as Record<string, unknown> | undefined)?.uid;
    let uid: string;
    if (isAdminRequest(req)) {
      uid = String(requested ?? '');
      if (!UID_RE.test(uid)) throw new HttpsError('invalid-argument', 'bad-uid');
    } else {
      uid = requireAuthUid(req);
      if (requested !== undefined && requested !== uid) throw new HttpsError('permission-denied', 'own-data-only');
      // Keyed apart from the score limiter and never cleared by the delete itself,
      // so repeating the call cannot reset it. The counter doc expires by TTL.
      if (!(await allowRateLimitedAction(`delete_${uid}`))) throw new HttpsError('resource-exhausted', 'rate-limited');
    }

    const deleted: DeleteResult['deleted'] = {
      telemetry: 0, runAnalytics: 0, runCheckpoints: 0,
      replayOwners: 0, runOwners: 0, replayStreams: 0, boardScores: 0, globalTopRows: 0,
      feedback: 0, entitlementGrants: 0, entitlements: 0,
      runs: 0, rateLimits: 0, authAccounts: 0,
      skippedRuns: 0,
    };
    const errors = await runErasure({
      marker: async () => {
        // A deletion that finished a moment ago, perhaps while this call was starting,
        // left nothing to erase: its marker keeps its end, or a failure here would
        // hold the player's ID with no account left to retry from.
        await db.runTransaction(async (tx) => {
          if (await playerDeleted(uid, tx)) return;
          tx.set(db.doc(`${DELETED_PLAYERS}/${uid}`), {
            schemaVersion: 1,
            deletedAt: FieldValue.serverTimestamp(),
            expiresAt: DELETION_OPEN,
          }, { merge: false });
        });
      },
      rowRuns: () => collectScoreRowRunIds(uid),
      first: [
        { name: 'unrankScores', run: () => unrankScoreRows(uid) },
        { name: 'globalTop', run: async () => { deleted.globalTopRows = await pruneGlobalTop((row) => row.uid === uid); } },
        { name: 'telemetry', run: async () => { deleted.telemetry = await deleteByQuery(() => db.collection('telemetry').where('uid', '==', uid)); } },
        { name: 'feedback', run: async () => { deleted.feedback = await deleteByQuery(() => db.collection('feedback').where('uid', '==', uid)); } },
        {
          name: 'entitlements',
          run: async () => {
            deleted.entitlementGrants = await deleteByQuery(() => db.collection(`entitlements/${uid}/grants`));
            const ref = db.doc(`entitlements/${uid}`);
            if ((await ref.get()).exists) { await ref.delete(); deleted.entitlements = 1; }
          },
        },
      ],
      replays: async (rows) => {
        const r = await deleteRunArtifacts(uid, rows.proven, rows.legs);
        deleted.runs = r.runs;
        deleted.runOwners = r.runOwners;
        deleted.replayOwners = r.replayOwners;
        deleted.runCheckpoints = r.runCheckpoints;
        deleted.skippedRuns = r.skippedRuns;
        return { errors: r.errors, skipped: r.skippedRuns };
      },
      scoreRows: async (keepProof) => {
        const r = await deleteScoreRows(uid, keepProof);
        deleted.boardScores = r.deleted;
        return r.kept;
      },
      last: [
        {
          name: 'replayStreams',
          run: async () => {
            const streams = await db.collection(`replayStreams/${uid}/runs`).get();
            for (const stream of streams.docs) {
              await deleteByQuery(() => stream.ref.collection('chunks'));
              await stream.ref.delete();
              deleted.replayStreams++;
            }
          },
        },
        { name: 'runAnalytics', run: async () => { deleted.runAnalytics = await deleteByQuery(() => db.collection('runAnalytics').where('uid', '==', uid)); } },
        {
          name: 'rateLimits',
          run: async () => {
            for (const key of [uid, `feedback_${uid}`]) {
              const rl = db.doc(`rateLimits/${key}`);
              if ((await rl.get()).exists) { await rl.delete(); deleted.rateLimits++; }
            }
          },
        },
      ],
      account: async () => { deleted.authAccounts = await deleteAnonymousAuthAccount(uid); },
      finished: async () => {
        await db.doc(`${DELETED_PLAYERS}/${uid}`).set({
          schemaVersion: 1,
          expiresAt: Timestamp.fromMillis(Date.now() + DELETION_MARKER_TTL_MS),
        }, { merge: true });
      },
    });

    return errors.length ? { ok: false, uid, deleted, errors } : { ok: true, uid, deleted };
  },
);
