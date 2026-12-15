const RUN_ID_RE = /^r_[A-Za-z0-9_-]{8,80}$/;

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
