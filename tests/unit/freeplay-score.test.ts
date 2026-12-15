import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalLeaderboardCash } from '../../functions/src/securityHelpers';
import { freeplayBoardMultiplier, freeplayBoardScore } from '../../src/game/freeplay';

// The debrief's freeplay score is the one the server stores on the freeplay board.

test('the debrief score matches what the server stores, multiplier held to 1..100', () => {
  const runs = [
    { cashEarned: 4200.6, credits: 310.9, mult: 1.5 },
    { cashEarned: 1200, credits: 9000.4, mult: 150 },
    { cashEarned: 999.5, credits: 0, mult: 0.4 },
    { cashEarned: 50, credits: 20, mult: Number.NaN },
  ];
  for (const run of runs) {
    // The run summary rounds credits earned and floors credits held; the server takes the larger.
    const stored = canonicalLeaderboardCash(Math.max(Math.round(run.cashEarned), Math.floor(run.credits)), true, run.mult);
    assert.equal(freeplayBoardScore(run.cashEarned, run.credits, run.mult), stored, JSON.stringify(run));
  }
  assert.deepEqual([150, 0.4, 2.25].map(freeplayBoardMultiplier), [100, 1, 2.25]);
});
