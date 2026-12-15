// What a score submit ended as, and what the player is told. The score callables
// (functions/src/index.ts) re-simulate the replay before answering: a verified run
// is accepted, any other verdict is stored with its score held back from the boards
// (held), and a claim that fails a check before that is rejected. The client adds
// "unreachable" for a call that got no answer. Pure, so it is unit tested without
// Firebase (tests/unit/score-outcome.test.ts).

/** Why an honest run was held, coarse on purpose (see functions/src/index.ts). */
export type HeldDetail = 'outdated-client' | 'verify-timeout' | 'replay-incomplete';

/** The score callables' answer, as sent over the wire. */
export interface SubmitScoreResult {
  accepted: boolean;
  reason?: string;
  claimed?: { cash: number; kills: number; wave: number };
  accepted_values?: { cash: number; kills: number; wave: number };
  /** The row was written but holds its score back from every board. */
  held?: boolean;
  /** Set when an unverifiable run is held, or a Gauntlet Protocol leg is unverifiable. */
  detail?: HeldDetail;
}

export type ScoreSubmitOutcome =
  | { kind: 'accepted' }
  | { kind: 'held'; detail?: HeldDetail }
  | { kind: 'rejected'; reason: string; detail?: HeldDetail }
  | { kind: 'unreachable'; busy?: true };

function heldDetail(value: unknown): HeldDetail | undefined {
  return value === 'outdated-client' || value === 'verify-timeout' || value === 'replay-incomplete' ? value : undefined;
}

/** Classify a callable answer. Anything without a verdict counts as unreachable. */
export function scoreOutcome(data: unknown): ScoreSubmitOutcome {
  if (!data || typeof data !== 'object') return { kind: 'unreachable' };
  const raw = data as Record<string, unknown>;
  if (raw.accepted === true) return { kind: 'accepted' };
  const detail = heldDetail(raw.detail);
  if (raw.held === true) return detail ? { kind: 'held', detail } : { kind: 'held' };
  if (typeof raw.reason === 'string' && raw.reason) {
    return detail ? { kind: 'rejected', reason: raw.reason, detail } : { kind: 'rejected', reason: raw.reason };
  }
  return { kind: 'unreachable' };
}

/** Callable error codes that sending the same claim again can never change: a challenge
 *  that has ended (failed-precondition) or a request the server will not take
 *  (invalid-argument). */
const PERMANENT_CODES = new Set(['failed-precondition', 'invalid-argument']);

/** Classify a score call that threw instead of answering. Every score callable runs at most
 *  3 instances; past that the platform refuses the call (HTTP 429), which the callable SDK
 *  throws as functions/resource-exhausted. That is a busy server, worth a retry. A
 *  permanent refusal is rejected with the server's message as the reason. */
export function thrownOutcome(error: unknown): ScoreSubmitOutcome {
  const raw = error && typeof error === 'object' ? error as { code?: unknown; message?: unknown } : {};
  const code = typeof raw.code === 'string' ? raw.code.replace(/^functions\//, '') : '';
  if (code === 'resource-exhausted') return { kind: 'unreachable', busy: true };
  if (PERMANENT_CODES.has(code)) {
    return { kind: 'rejected', reason: typeof raw.message === 'string' && raw.message ? raw.message : code };
  }
  return { kind: 'unreachable' };
}

const OUTDATED = 'Recorded on an older version. Reload to post your next run.';
const UNVERIFIED = 'Could not verify this run.';

/** The message for a submit that did not post, and whether RETRY can help. Re-sending
 *  a held or rejected run gets the same answer, so only an unreachable server or a
 *  rate limit offers it. Null when the score posted. */
export function outcomeNotice(outcome: ScoreSubmitOutcome): { text: string; retry: boolean } | null {
  switch (outcome.kind) {
    case 'accepted':
      return null;
    case 'unreachable':
      return { text: outcome.busy ? 'The leaderboard server is busy. Try again in a minute.' : 'Could not reach the leaderboard server.', retry: true };
    case 'held':
      return {
        text: outcome.detail === 'outdated-client' ? OUTDATED : outcome.detail === 'verify-timeout' ? 'Too long to verify, held for review.' : UNVERIFIED,
        retry: false,
      };
    case 'rejected':
      if (outcome.reason === 'rate-limited') return { text: 'Too many posts right now. Try again in a minute.', retry: true };
      if (outcome.reason.startsWith('stale-')) return { text: 'This challenge has ended, so the score cannot be posted.', retry: false };
      return { text: outcome.detail === 'outdated-client' ? OUTDATED : UNVERIFIED, retry: false };
  }
}
