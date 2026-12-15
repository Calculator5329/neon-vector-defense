const RUN_ID_RE = /^r_[A-Za-z0-9_-]{8,80}$/;

/** The replays a player's own score rows name: every row's run, the proof for a replay
 *  without an owner record, and every leg of a Protocol row. */
export interface RowRuns { proven: string[]; legs: string[] }

/** One named step of a deletion; a throw is recorded as `<name>: <message>`. */
export interface ErasureStep { name: string; run: () => Promise<void> }

/** What a pass over a player's replays left: each failure, and how many replays it
 *  left in place for operator review (no owner record and no row naming them). */
export interface ReplayPass { errors: string[]; skipped: number }

/** The steps of deleting one player (deleteMyData), in the order runErasure takes them.
 *  Steps report their own counts; runErasure decides which run. */
export interface ErasurePlan {
  /** Leaves the deletedPlayers marker, open: it stays until `finished` runs. */
  marker: () => Promise<void>;
  /** Reads the replays the player's score rows name. */
  rowRuns: () => Promise<RowRuns>;
  /** Steps that need nothing from the others. */
  first: ErasureStep[];
  /** Deletes the player's replays, with the rows as proof for those without an owner record. */
  replays: (rows: RowRuns) => Promise<ReplayPass>;
  /** Deletes the player's score rows, or with keepProof every row except those naming
   *  a replay that still exists; returns how many it kept. */
  scoreRows: (keepProof: boolean) => Promise<number>;
  /** Steps after the score rows. */
  last: ErasureStep[];
  /** Lets the marker expire, once nothing but the account is left. */
  finished: () => Promise<void>;
  /** Deletes the anonymous account. */
  account: () => Promise<void>;
}

type Attempt<T> = { ok: true; value: T } | { ok: false };

/**
 * Run a deletion plan; returns every failure (none when it finished). Nothing is
 * erased unless the marker was written first, since the marker is what stops new
 * writes for the player during the deletion. Score rows are the only proof that a
 * replay with no owner record is the player's, so they go after the replays: all
 * of them when the pass finished, only the ones still naming a replay when the row
 * lookup failed or a replay was left for review, none when a replay failed. The
 * marker starts to expire, and then the account goes, only when nothing was left: an
 * unfinished deletion keeps blocking new writes, and the player can retry it.
 */
export async function runErasure(plan: ErasurePlan): Promise<string[]> {
  const errors: string[] = [];
  const attempt = async <T>(name: string, fn: () => Promise<T>): Promise<Attempt<T>> => {
    try { return { ok: true, value: await fn() }; } catch (e) {
      errors.push(`${name}: ${String((e as Error)?.message ?? e)}`);
      return { ok: false };
    }
  };
  if (!(await attempt('deletionMarker', plan.marker)).ok) return errors;
  const rows = await attempt('scoreRowRunIds', plan.rowRuns);
  for (const s of plan.first) await attempt(s.name, s.run);
  const replays = await attempt('runArtifacts', () => plan.replays(rows.ok ? rows.value : { proven: [], legs: [] }));
  if (replays.ok) {
    errors.push(...replays.value.errors);
    const { skipped } = replays.value;
    if (skipped > 0) errors.push(`runArtifacts: ${skipped} ${skipped === 1 ? 'replay' : 'replays'} left for operator review`);
  }
  if (replays.ok && replays.value.errors.length === 0) {
    const keepProof = !rows.ok || replays.value.skipped > 0;
    const kept = await attempt('boardScores', () => plan.scoreRows(keepProof));
    if (kept.ok && kept.value > 0) {
      errors.push(`boardScores: ${kept.value} ${kept.value === 1 ? 'row' : 'rows'} kept as the proof of replays not yet deleted; retry`);
    }
  } else {
    errors.push('boardScores: kept until every replay is deleted; retry');
  }
  for (const s of plan.last) await attempt(s.name, s.run);
  if (errors.length === 0) await attempt('deletionMarkerExpiry', plan.finished);
  if (errors.length === 0) await attempt('authAccount', plan.account);
  return errors;
}

export function validDeletedRunIds(values: unknown[]): string[] {
  return [...new Set(values.map((v) => String(v ?? '')).filter((v) => RUN_ID_RE.test(v)))];
}

/**
 * Split the candidate runIds of replays that have no runOwners record into
 * publicly-deletable vs skipped.
 *
 * Such a replay was uploaded by an older client, and its public runs/{runId} doc is
 * deleted only when a corroborating signal ties it to the uid being deleted: one of
 * the uid's server-written score rows. Player-written docs (replayOwners pointers,
 * runAnalytics, runCheckpoints) can name any runId, so they never corroborate.
 */
export function partitionRunDeletions(
  ownerIndexRunIds: Iterable<string>,
  corroboratedRunIds: Iterable<string>,
): { deletable: string[]; skipped: string[] } {
  const corroborated = new Set(validDeletedRunIds([...corroboratedRunIds]));
  const skipped = validDeletedRunIds([...ownerIndexRunIds]).filter((id) => !corroborated.has(id));
  return { deletable: [...corroborated], skipped };
}
