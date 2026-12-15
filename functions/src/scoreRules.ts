/**
 * Which board a run may rank on, judged from its summary: the rules the live client
 * applies before it offers a post (GameScreen's EndReport and freeplay bank), so
 * the server holds anything else. The score callables apply them to the recorded
 * summary before re-simulating, and to the re-simulated summary and end state
 * (simulatedRunIneligibility) before publishing; re-verification applies them to
 * every row a run has.
 *
 *  - campaign board (`<map>_<diff>`): a campaign win on that map and difficulty;
 *  - freeplay board (`<map>_<diff>_fp`): a freeplay run that was overrun, or a bank
 *    (a snapshot recorded as abandoned) taken between waves after at least one
 *    completed freeplay wave, as Game.canBankFreeplay allows. Only the standard
 *    contract ranks: the game offers no other, and the others score more;
 *  - daily and weekly boards: that day's or week's challenge, won or overrun;
 *  - Champion Gauntlet board: a win of that week's crowned run, not a Protocol leg.
 *
 * A run has one mode: a challenge board refuses a summary that also names another.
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
  contractId?: unknown;
}

/** What a re-simulation ended on, beyond its summary (reSimulate's result). */
export interface SimulatedEnd {
  /** A freeplay run that ended between waves after at least one completed freeplay wave. */
  freeplayBankable: boolean;
}

const BOARD_RE = /^(?<map>[a-z]+)_(?<diff>[a-z]+)(?<fp>_fp)?$/;

/** The challenge modes a run's setup and summary name: daily (a Protocol drill and the
 *  freeplay daily contract included), weekly, Champion Gauntlet or Gauntlet Protocol,
 *  for which summary.gauntlet names the week. Live play starts at most one. */
export function runModes(setup: Record<string, unknown>, summary: Record<string, unknown>): string[] {
  const modes = new Set<string>();
  if ('daily' in setup || summary.daily) modes.add('daily');
  if ('weekly' in setup || summary.weekly) modes.add('weekly');
  if ('gauntlet' in setup) modes.add('gauntlet');
  if ('gauntletProtocol' in setup) modes.add('gauntletProtocol');
  if (summary.gauntlet && !modes.has('gauntlet') && !modes.has('gauntletProtocol')) modes.add('gauntlet');
  return [...modes];
}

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
    if (summary.weekly || summary.gauntlet) return 'mode-mismatch';
  } else if (kind === 'weekly') {
    if (freeplay) return 'weekly-is-freeplay';
    if (summary.weekly !== board) return 'weekly-mismatch';
    if (summary.daily || summary.gauntlet) return 'mode-mismatch';
  } else {
    if (freeplay) return 'gauntlet-is-freeplay';
    if (summary.gauntlet !== board) return 'gauntlet-mismatch';
    if (summary.daily || summary.weekly) return 'mode-mismatch';
    if (summary.gauntletLeg !== undefined || summary.gauntletRunId !== undefined) return 'board-ineligible';
    return outcome === 'victory' ? null : 'board-ineligible';
  }
  return outcome === 'victory' || outcome === 'gameover' ? null : 'board-ineligible';
}

/** Why a re-simulated run may not rank on `board`, or null when it may: the summary
 *  rules, for a freeplay run the contract it signed, and for a bank, the moment the
 *  re-simulation says it was taken. */
export function simulatedRunIneligibility(kind: ScoreBoardKind, board: string, summary: EligibilitySummary, end: SimulatedEnd): string | null {
  const ineligible = boardIneligibility(kind, board, summary);
  if (ineligible) return ineligible;
  if (kind !== 'standard' || !board.endsWith('_fp')) return null;
  if (summary.contractId !== 'standard') return 'contract-not-offered';
  return summary.outcome === 'abandoned' && !end.freeplayBankable ? 'bank-not-between-waves' : null;
}

/** The board kind and id of a score row path, or null for a Protocol row or any other path. */
export function boardOfRowPath(path: string): { kind: ScoreBoardKind; board: string } | null {
  const m = /^(boards|dailyBoards|weeklyBoards|gauntletBoards)\/([^/]+)\/scores\/[^/]+$/.exec(path);
  if (!m) return null;
  const kind: ScoreBoardKind = m[1] === 'boards' ? 'standard' : m[1] === 'dailyBoards' ? 'daily' : m[1] === 'weeklyBoards' ? 'weekly' : 'gauntlet';
  return { kind, board: m[2] };
}
