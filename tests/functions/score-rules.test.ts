import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { boardIneligibility, boardOfRowPath } from '../../functions/src/scoreRules';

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

  test('a row path names its board', () => {
    assert.deepEqual(boardOfRowPath('boards/carousel_easy_fp/scores/u_r'), { kind: 'standard', board: 'carousel_easy_fp' });
    assert.deepEqual(boardOfRowPath('weeklyBoards/weekly-2026-W51/scores/u_r'), { kind: 'weekly', board: 'weekly-2026-W51' });
    assert.equal(boardOfRowPath('gauntletProtocolBoards/weekly-2026-W51/scores/u_gp'), null);
  });
});
