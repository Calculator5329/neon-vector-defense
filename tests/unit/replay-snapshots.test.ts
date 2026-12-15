import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Game } from '../../src/game/engine';
import { ALL_MAPS, DIFFICULTIES } from '../../src/game/maps';
import { reSimulate } from '../../src/game/reSimulate';
import { progress } from '../../src/game/storage';

const RUN_ID_RE = /^r_[A-Za-z0-9_-]{8,80}$/;

afterEach(() => {
  progress.reset();
});

/** One logical run is posted more than once (a campaign win, then freeplay banks). Every
 *  post is a distinct snapshot with its own immutable replay ID, so the create-only
 *  runs/{replayId} doc never has to change. */
describe('replay snapshot ids', () => {
  test('the first post of a run keeps the run ID and every later post gets a new one', () => {
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 31, lifetimeKills: 1_000_000 });
    const first = game.recorder.nextReplayId();
    const second = game.recorder.nextReplayId();
    const third = game.recorder.nextReplayId();
    assert.equal(first, game.runId);
    assert.notEqual(second, first);
    assert.notEqual(third, second);
    for (const id of [first, second, third]) assert.match(id, RUN_ID_RE);
  });

  test('a bundle built for a snapshot carries its replay ID in the run doc and every chunk', () => {
    const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 32, lifetimeKills: 1_000_000 });
    game.paused = false;
    game.speed = 4;
    game.startWave();
    for (let i = 0; i < 4_000 && game.wave <= 2 && game.phase !== 'gameover'; i++) {
      if (game.phase === 'build') game.startWave();
      game.update(0.05);
    }
    game.recorder.nextReplayId();
    const replayId = game.recorder.nextReplayId();
    const bundle = game.buildRunUploadBundle('SNAP', 'test-build', replayId);
    assert.equal(bundle.run.runId, replayId);
    for (const chunk of bundle.chunks) assert.equal(chunk.runId, replayId);
    assert.equal(reSimulate(bundle).verdict, 'verified');
  });
});
