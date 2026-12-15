import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { boardIneligibility, boardOfRowPath, runModes, simulatedRunIneligibility } from '../../functions/src/scoreRules';

const win = { freeplay: false, outcome: 'victory', map: 'carousel', diff: 'easy' };

describe('board eligibility', () => {
  test('a campaign board ranks campaign wins on its map and difficulty only', () => {
    assert.equal(boardIneligibility('standard', 'carousel_easy', win), null);
    assert.equal(boardIneligibility('standard', 'carousel_easy', { ...win, outcome: 'gameover' }), 'board-ineligible');
    assert.equal(boardIneligibility('standard', 'carousel_easy', { ...win, freeplay: true, outcome: 'abandoned' }), 'board-ineligible');
    assert.equal(boardIneligibility('standard', 'orbital_easy', win), 'map-mismatch');
    assert.equal(boardIneligibility('standard', 'carousel_hard', win), 'diff-mismatch');
    assert.equal(boardIneligibility('standard', 'carousel_easy', { ...win, daily: 'daily-2026-12-15' }), 'ritual-on-board');
  });

  test('a freeplay board ranks freeplay runs that were overrun or banked', () => {
    assert.equal(boardIneligibility('standard', 'carousel_easy_fp', { ...win, freeplay: true, outcome: 'gameover' }), null);
    assert.equal(boardIneligibility('standard', 'carousel_easy_fp', { ...win, freeplay: true, outcome: 'abandoned' }), null);
    assert.equal(boardIneligibility('standard', 'carousel_easy_fp', win), 'board-ineligible');
  });

  test('daily and weekly boards rank their own challenge, won or overrun', () => {
    const daily = { freeplay: false, outcome: 'gameover', daily: 'daily-2026-12-15' };
    assert.equal(boardIneligibility('daily', 'daily-2026-12-15', daily), null);
    assert.equal(boardIneligibility('daily', 'daily-2026-12-14', daily), 'daily-mismatch');
    assert.equal(boardIneligibility('daily', 'daily-2026-12-15', { ...daily, outcome: 'abandoned' }), 'board-ineligible');
    assert.equal(boardIneligibility('daily', 'daily-2026-12-15', { ...daily, freeplay: true }), 'daily-is-freeplay');
    const weekly = { freeplay: false, outcome: 'victory', weekly: 'weekly-2026-W51' };
    assert.equal(boardIneligibility('weekly', 'weekly-2026-W51', weekly), null);
    assert.equal(boardIneligibility('weekly', 'weekly-2026-W50', weekly), 'weekly-mismatch');
  });

  test('the Champion Gauntlet board ranks wins of that week, not Protocol legs', () => {
    const gauntlet = { freeplay: false, outcome: 'victory', gauntlet: 'weekly-2026-W51' };
    assert.equal(boardIneligibility('gauntlet', 'weekly-2026-W51', gauntlet), null);
    assert.equal(boardIneligibility('gauntlet', 'weekly-2026-W51', { ...gauntlet, outcome: 'gameover' }), 'board-ineligible');
    assert.equal(boardIneligibility('gauntlet', 'weekly-2026-W51', { ...gauntlet, gauntletLeg: 3, gauntletRunId: 'gp_x' }), 'board-ineligible');
    assert.equal(boardIneligibility('gauntlet', 'weekly-2026-W50', gauntlet), 'gauntlet-mismatch');
  });

  test('a run has one mode, and each challenge board refuses a summary that names another', () => {
    const week = 'weekly-2026-W51';
    const day = 'daily-2026-12-15';
    // what honest clients record: one mode each (a drill or the freeplay daily contract is a daily)
    assert.deepEqual(runModes({ daily: {} }, { daily: day }), ['daily']);
    assert.deepEqual(runModes({}, { daily: day, freeplay: true }), ['daily']);
    assert.deepEqual(runModes({ weekly: {} }, { weekly: week }), ['weekly']);
    assert.deepEqual(runModes({ gauntlet: {} }, { gauntlet: week }), ['gauntlet']);
    assert.deepEqual(runModes({ gauntletProtocol: {} }, { gauntlet: week, gauntletLeg: 1 }), ['gauntletProtocol']);
    assert.deepEqual(runModes({}, { freeplay: true }), []);
    // more than one
    assert.equal(runModes({ daily: {}, gauntletProtocol: {} }, { daily: day, gauntlet: week }).length, 2);
    assert.equal(runModes({ gauntlet: {}, gauntletProtocol: {} }, { gauntlet: week }).length, 2);
    assert.equal(runModes({}, { daily: day, weekly: week }).length, 2);

    const both = { freeplay: false, outcome: 'gameover', daily: day, weekly: week, gauntlet: week };
    assert.equal(boardIneligibility('daily', day, { ...both, weekly: undefined }), 'mode-mismatch');
    assert.equal(boardIneligibility('daily', day, { ...both, gauntlet: undefined }), 'mode-mismatch');
    assert.equal(boardIneligibility('weekly', week, { ...both, gauntlet: undefined }), 'mode-mismatch');
    assert.equal(boardIneligibility('weekly', week, { ...both, daily: undefined }), 'mode-mismatch');
    assert.equal(boardIneligibility('gauntlet', week, { ...both, outcome: 'victory', weekly: undefined }), 'mode-mismatch');
    assert.equal(boardIneligibility('gauntlet', week, { ...both, outcome: 'victory', daily: undefined }), 'mode-mismatch');
  });

  test('a freeplay bank ranks only when the re-simulation ended between waves after a freeplay wave', () => {
    const bank = { ...win, freeplay: true, outcome: 'abandoned', contractId: 'standard' };
    const overrun = { ...win, freeplay: true, outcome: 'gameover', contractId: 'standard' };
    assert.equal(simulatedRunIneligibility('standard', 'carousel_easy_fp', bank, { freeplayBankable: true }), null);
    assert.equal(simulatedRunIneligibility('standard', 'carousel_easy_fp', bank, { freeplayBankable: false }), 'bank-not-between-waves');
    // the game offers no scoring contract, so a run signed to one was not played here
    assert.equal(simulatedRunIneligibility('standard', 'carousel_easy_fp', { ...bank, contractId: 'leanGrid' }, { freeplayBankable: true }), 'contract-not-offered');
    assert.equal(simulatedRunIneligibility('standard', 'carousel_easy_fp', { ...overrun, contractId: undefined }, { freeplayBankable: false }), 'contract-not-offered');
    // an overrun ends whenever the grid falls
    assert.equal(simulatedRunIneligibility('standard', 'carousel_easy_fp', overrun, { freeplayBankable: false }), null);
    // the summary rules still apply
    assert.equal(simulatedRunIneligibility('standard', 'carousel_easy', bank, { freeplayBankable: true }), 'board-ineligible');
    assert.equal(simulatedRunIneligibility('standard', 'carousel_easy', win, { freeplayBankable: false }), null);
  });

  test('a row path names its board', () => {
    assert.deepEqual(boardOfRowPath('boards/carousel_easy_fp/scores/u_r'), { kind: 'standard', board: 'carousel_easy_fp' });
    assert.deepEqual(boardOfRowPath('weeklyBoards/weekly-2026-W51/scores/u_r'), { kind: 'weekly', board: 'weekly-2026-W51' });
    assert.equal(boardOfRowPath('gauntletProtocolBoards/weekly-2026-W51/scores/u_gp'), null);
  });
});
