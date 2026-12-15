import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { runErasure, type ErasurePlan, type RowRuns } from '../../functions/src/deleteHelpers';

/** A plan whose steps record their names (and the arguments that decide what is kept). */
function plan(log: string[], overrides: Partial<ErasurePlan> = {}): ErasurePlan {
  return {
    marker: async () => { log.push('marker'); },
    rowRuns: async () => { log.push('rowRuns'); return { proven: ['r_row0000001'], legs: [] }; },
    first: [{ name: 'telemetry', run: async () => { log.push('telemetry'); } }],
    replays: async (rows: RowRuns) => { log.push(`replays:${rows.proven.join(',')}`); return { errors: [], skipped: 0 }; },
    scoreRows: async (keepProof: boolean) => { log.push(`scoreRows:${keepProof ? 'keep-proof' : 'all'}`); return 0; },
    last: [{ name: 'runAnalytics', run: async () => { log.push('runAnalytics'); } }],
    finished: async () => { log.push('finished'); },
    account: async () => { log.push('account'); },
    ...overrides,
  };
}

const fail = (message: string) => async (): Promise<never> => { throw new Error(message); };

describe('deleting a player', () => {
  test('a clean deletion erases the rows without checking each one, and the account last', async () => {
    const log: string[] = [];
    assert.deepEqual(await runErasure(plan(log)), []);
    assert.deepEqual(log, ['marker', 'rowRuns', 'telemetry', 'replays:r_row0000001', 'scoreRows:all', 'runAnalytics', 'account', 'finished']);
  });

  test('when the marker cannot be written, nothing is erased', async () => {
    const log: string[] = [];
    const errors = await runErasure(plan(log, { marker: fail('quota') }));
    assert.deepEqual(errors, ['deletionMarker: quota']);
    assert.deepEqual(log, []);
  });

  test('when the row lookup fails, the rows that still prove a replay stay for the retry', async () => {
    const log: string[] = [];
    const errors = await runErasure(plan(log, { rowRuns: fail('deadline'), scoreRows: async (keepProof) => { log.push(`scoreRows:${keepProof ? 'keep-proof' : 'all'}`); return 2; } }));
    assert.deepEqual(log, ['marker', 'telemetry', 'replays:', 'scoreRows:keep-proof', 'runAnalytics']);
    assert.deepEqual(errors, ['scoreRowRunIds: deadline', 'boardScores: 2 rows kept as the proof of replays not yet deleted; retry']);
  });

  test('a replay left for review keeps the rows that could still prove one', async () => {
    const log: string[] = [];
    const errors = await runErasure(plan(log, { replays: async () => ({ errors: [], skipped: 1 }) }));
    assert.ok(log.includes('scoreRows:keep-proof'));
    assert.equal(log.includes('account'), false, 'the account stays so the player can retry');
    assert.equal(log.includes('finished'), false, 'the marker stays open until a retry finishes');
    assert.deepEqual(errors, ['runArtifacts: 1 replay left for operator review']);
  });

  test('an account that could not be deleted keeps the marker open', async () => {
    const log: string[] = [];
    assert.deepEqual(await runErasure(plan(log, { account: fail('unavailable') })), ['authAccount: unavailable']);
    assert.equal(log.includes('finished'), false);
  });

  test('a replay that could not be deleted keeps every row', async () => {
    const log: string[] = [];
    const errors = await runErasure(plan(log, { replays: async () => ({ errors: ['runArtifacts: r_x: unavailable'], skipped: 0 }) }));
    assert.equal(log.some((entry) => entry.startsWith('scoreRows')), false);
    assert.deepEqual(errors, ['runArtifacts: r_x: unavailable', 'boardScores: kept until every replay is deleted; retry']);
  });
});
