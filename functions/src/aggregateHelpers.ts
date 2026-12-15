/**
 * Global-top aggregation. The client used to build its "global leaderboard"
 * view by fanning out every map/protocol board (now 12 sectors x 4 protocols,
 * plus freeplay variants) for hundreds of reads
 * per menu view — a free-tier read-quota sink. Since submitScore /
 * submitDailyScore are the ONLY board writers, they can maintain one
 * aggregates/globalTop doc instead, and the client reads a single doc.
 */

export interface GlobalTopRow {
  name: string;
  cash: number;
  kills: number;
  wave: number;
  freeplay: boolean;
  ts: number;
  uid: string;
  runId: string;
  board: string;
  checkpoint?: boolean;
  /** Only verified runs enter the aggregate; the client shows this as the badge. */
  verify?: 'verified';
}

export const GLOBAL_TOP_CAP = 20;

/**
 * Merge a newly accepted score row into a top list. Pure so it can be unit
 * tested: sorts by the mode's ranking field (campaign=cash, freeplay=wave),
 * tie-breaking on kills then recency, keeps one row per (uid, board, runId)
 * — a resubmission/checkpoint upgrade replaces its older self — and caps the
 * list length.
 */
export function mergeGlobalTopRows(rows: GlobalTopRow[], entry: GlobalTopRow, cap = GLOBAL_TOP_CAP): GlobalTopRow[] {
  const kept = rows.filter((r) => rowKey(r) !== rowKey(entry));
  kept.push(entry);
  kept.sort(rankOrder(entry.freeplay));
  return kept.slice(0, cap);
}

/**
 * A run can hold several rows on one board (each freeplay checkpoint is its own
 * row) and the merge keeps one per (uid, board, runId), last write winning. When
 * a verdict publishes a whole run, feed the merge only each board's strongest
 * row, so query order can never let an earlier checkpoint replace a later one.
 */
export function strongestRowPerBoard(rows: GlobalTopRow[]): GlobalTopRow[] {
  const best = new Map<string, GlobalTopRow>();
  for (const row of rows) {
    const held = best.get(rowKey(row));
    if (!held || rankOrder(row.freeplay)(row, held) < 0) best.set(rowKey(row), row);
  }
  return [...best.values()];
}

const rowKey = (r: GlobalTopRow) => `${r.uid}|${r.board}|${r.runId}`;

/** Descending rank: the mode's field (campaign=cash, freeplay=wave), then kills, then recency. */
function rankOrder(freeplay: boolean): (a: GlobalTopRow, b: GlobalTopRow) => number {
  const field: 'cash' | 'wave' = freeplay ? 'wave' : 'cash';
  return (a, b) => (b[field] - a[field]) || (b.kills - a.kills) || (b.ts - a.ts);
}
