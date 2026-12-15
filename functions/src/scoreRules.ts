/**
 * Which board a run may rank on, judged from its summary: the rules the live client
 * applies before it offers a post (GameScreen's EndReport and freeplay bank), so
 * the server holds anything else. The score callables apply them to the recorded
 * summary before re-simulating and to the re-simulated summary before publishing,
 * and re-verification applies them to every row a run has.
 *
 *  - campaign board (`<map>_<diff>`): a campaign win on that map and difficulty;
 *  - freeplay board (`<map>_<diff>_fp`): a freeplay run that was overrun, or a bank
 *    (a snapshot taken mid-run, recorded as abandoned);
 *  - daily and weekly boards: that day's or week's challenge, won or overrun;
 *  - Champion Gauntlet board: a win of that week's crowned run, not a Protocol leg.
 *
 * Gauntlet Protocol rows are judged as a chain (gauntletProtocolChainProblem).
 */

export type ScoreBoardKind = 'standard' | 'daily' | 'weekly' | 'gauntlet';

/** The summary fields eligibility reads; anything else in the summary is ignored. */
export interface EligibilitySummary {
  freeplay?: unknown;
  outcome?: unknown;
  map?: unknown;
  diff?: unknown;
  daily?: unknown;
  weekly?: unknown;
  gauntlet?: unknown;
  gauntletLeg?: unknown;
  gauntletRunId?: unknown;
}

const BOARD_RE = /^(?<map>[a-z]+)_(?<diff>[a-z]+)(?<fp>_fp)?$/;

/** Why the run may not rank on `board`, or null when it may. */
export function boardIneligibility(kind: ScoreBoardKind, board: string, summary: EligibilitySummary): string | null {
  const outcome = String(summary.outcome ?? '');
  const freeplay = summary.freeplay === true;
  if (kind === 'standard') {
    const m = BOARD_RE.exec(board);
    if (!m?.groups) return 'bad-board';
    if (summary.map !== m.groups.map) return 'map-mismatch';
    if (summary.diff !== m.groups.diff) return 'diff-mismatch';
    if (summary.daily || summary.weekly || summary.gauntlet) return 'ritual-on-board';
    const ok = m.groups.fp
      ? freeplay && (outcome === 'gameover' || outcome === 'abandoned')
      : !freeplay && outcome === 'victory';
    return ok ? null : 'board-ineligible';
  }
  if (kind === 'daily') {
    if (freeplay) return 'daily-is-freeplay';
    if (summary.daily !== board) return 'daily-mismatch';
  } else if (kind === 'weekly') {
    if (freeplay) return 'weekly-is-freeplay';
    if (summary.weekly !== board) return 'weekly-mismatch';
  } else {
    if (freeplay) return 'gauntlet-is-freeplay';
    if (summary.gauntlet !== board) return 'gauntlet-mismatch';
    if (summary.gauntletLeg !== undefined || summary.gauntletRunId !== undefined) return 'board-ineligible';
    return outcome === 'victory' ? null : 'board-ineligible';
  }
  return outcome === 'victory' || outcome === 'gameover' ? null : 'board-ineligible';
}

/** The board kind and id of a score row path, or null for a Protocol row or any other path. */
export function boardOfRowPath(path: string): { kind: ScoreBoardKind; board: string } | null {
  const m = /^(boards|dailyBoards|weeklyBoards|gauntletBoards)\/([^/]+)\/scores\/[^/]+$/.exec(path);
  if (!m) return null;
  const kind: ScoreBoardKind = m[1] === 'boards' ? 'standard' : m[1] === 'dailyBoards' ? 'daily' : m[1] === 'weeklyBoards' ? 'weekly' : 'gauntlet';
  return { kind, board: m[2] };
}
