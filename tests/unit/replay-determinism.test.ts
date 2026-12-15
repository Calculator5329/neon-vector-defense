import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Game } from '../../src/game/engine';
import { ALL_MAPS, DIFFICULTIES } from '../../src/game/maps';
import { BONUS_TARGET_RADIUS } from '../../src/game/bonusRound';
import { decodeReplayActionBundle, quantizeReplayPos } from '../../src/game/replayCodec';
import { reSimulate } from '../../src/game/reSimulate';
import { TOWER_MAP } from '../../src/game/towers';
import type { RunUploadBundle } from '../../src/game/runTelemetry';
import type { Vec } from '../../src/game/types';

// Regression lock for the owner's suspected drift: "replay playback is inaccurate —
// enemies don't die accurately," which they attributed to real browser frame jitter
// vs. re-sim's uniform cadence. The engine's TRUE fixed-timestep accumulator
// (engine.ts:1662-1681) makes the tick SEQUENCE frame-pacing-independent — every
// physics step is exactly SIM_STEP regardless of how dt is chunked. This test locks
// that invariant so a future accumulator/clamp edit that reintroduces variable-size
// tail stepping fails the build: record the SAME run twice — once with uniform
// update(SIM_STEP), once with a seeded jittered dt stream — and require byte-identical
// kill frames, action/tick timeline, and summary.

function seededRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6d2b79f5;
    let x = t;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

// Non-uniform dt in [0.010, 0.045]s, always < 0.05 so speed-1 stepping never trips the
// accumulator's per-frame clamp/budget — the tick sequence stays identical to uniform
// pacing, only the CHUNKING (ticks per update call) differs.
function jitteredStream(seed: number): () => number {
  const rng = seededRng(seed);
  return () => 0.010 + rng() * 0.035;
}

function firstPlaceable(game: Game): { x: number; y: number } {
  for (let y = 40; y < 680; y += 28) {
    for (let x = 40; x < 1240; x += 28) {
      if (game.canPlace({ x, y })) return { x, y };
    }
  }
  throw new Error('determinism fixture found no placeable cell');
}

interface Outcome {
  summary: RunUploadBundle['run']['summary'];
  actionHash: string;
  eventCount: number;
  totalKills: number;
  lives: number;
  credits: number;
  finalTick: number;
}

// A deliberately-thin two-tower defense on a normal Recruit run: it kills real enemies
// for several waves (locking kill-frame determinism) then leaks enough to reach a
// DETERMINISTIC gameover tick. autoNext advances waves INTERNALLY at fixed ticks, so
// there are zero pacing-dependent external calls during combat — the only variable
// across the two runs is the dt chunking. update() halts ticking exactly at the
// gameover tick, so both pacings land on the identical final tick.
function runToGameOver(dt: () => number): Outcome {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 20260718, lifetimeKills: 1_000_000 });
  game.paused = false;
  game.speed = 1;
  game.autoNext = true;
  game.lives = 8;
  game.startingLives = game.lives;
  game.credits = 5_000;
  game.recorder.setStartingResources(game.credits, game.lives);
  for (let i = 0; i < 2; i++) {
    const tower = game.placeTower(TOWER_MAP.pulse, firstPlaceable(game));
    assert.ok(tower, 'determinism fixture tower placement must succeed');
    game.upgradeTower(tower, 0);
  }
  game.startWave();
  let iter = 0;
  while (game.phase !== 'gameover' && iter++ < 500_000) game.update(dt());
  assert.equal(game.phase, 'gameover', 'fixture must reach a deterministic gameover');
  const bundle = game.buildRunUploadBundle('DET', 'test-build');
  return {
    summary: bundle.run.summary,
    actionHash: bundle.run.manifest.actionHash,
    eventCount: bundle.run.eventCount,
    totalKills: game.totalKills,
    lives: game.lives,
    credits: game.credits,
    finalTick: Math.round(game.time / Game.SIM_STEP),
  };
}

describe('replay determinism under variable frame pacing', () => {
  test('jittered dt yields byte-identical kill frames and summary as uniform dt', () => {
    const uniform = runToGameOver(() => Game.SIM_STEP);
    const jittered = runToGameOver(jitteredStream(0xc0ffee));

    // The lock is only meaningful if the fixture actually fought and lost.
    assert.ok(uniform.totalKills > 0, 'fixture must record real enemy deaths');
    assert.ok(uniform.summary.leaks > 0, 'fixture must record real leaks');

    assert.deepEqual(jittered.summary, uniform.summary, 'summary drifted under jittered pacing');
    assert.equal(jittered.actionHash, uniform.actionHash, 'action/tick timeline drifted under jittered pacing');
    assert.equal(jittered.eventCount, uniform.eventCount, 'event count drifted under jittered pacing');
    assert.equal(jittered.totalKills, uniform.totalKills, 'kill count drifted under jittered pacing');
    assert.equal(jittered.finalTick, uniform.finalTick, 'gameover tick drifted under jittered pacing');
    assert.equal(jittered.lives, uniform.lives, 'lives drifted under jittered pacing');
    assert.equal(jittered.credits, uniform.credits, 'credits drifted under jittered pacing');
  });

  test('a second independent jitter seed converges to the same run', () => {
    const uniform = runToGameOver(() => Game.SIM_STEP);
    const jittered = runToGameOver(jitteredStream(0x1234abcd));
    assert.equal(jittered.actionHash, uniform.actionHash);
    assert.equal(jittered.totalKills, uniform.totalKills);
    assert.equal(jittered.finalTick, uniform.finalTick);
  });
});

// Off-grid input lock. Canvas clicks are fractional (client px / canvas scale) but
// the r3 codec stores positions at 0.1 px. Two honest wave-100 runs once failed
// verification because a strike centred 0.03 px off the stored value caught one
// more enemy live than in the re-play. Every positional action below is aimed at
// a point the exact hit test reaches but its stored value does not, so any input
// the engine consumes at higher precision than the replay stores shows up here.

/** A point inside `radius` of `center` whose 0.1 px stored value lies outside it. */
function edgeClick(center: Vec, radius: number): Vec {
  for (let k = 0; k < 3600; k++) {
    const a = (k / 3600) * 2 * Math.PI;
    const p = { x: center.x + Math.cos(a) * (radius - 0.001), y: center.y + Math.sin(a) * (radius - 0.001) };
    const stored = quantizeReplayPos(p);
    if (Math.hypot(stored.x - center.x, stored.y - center.y) > radius) return p;
  }
  throw new Error('no edge point found');
}

function offGridPlaceable(game: Game): Vec {
  for (let y = 40; y < 680; y += 28) {
    for (let x = 40; x < 1240; x += 28) {
      const p = { x: x + 0.37, y: y + 0.71 };
      if (game.canPlace(p)) return p;
    }
  }
  throw new Error('off-grid fixture found no placeable cell');
}

type Click = { type: 'tower_place' | 'ability_cast' | 'pickup_collect' | 'bonus_shot'; at: Vec };

function recordOffGridRun(): { game: Game; bundle: RunUploadBundle; clicks: Click[] } {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 20261215, lifetimeKills: 1_000_000, bonusRoundsEnabled: true });
  game.paused = false;
  game.speed = 1;
  game.lives = 1_000;
  game.startingLives = game.lives;
  game.credits = 50_000;
  game.recorder.setStartingResources(game.credits, game.lives);
  const clicks: Click[] = [];
  const step = () => game.update(Game.SIM_STEP);

  // Orbital Strike on the rim of a wave-1 enemy, with no towers to clean up after it.
  game.startWave();
  for (let i = 0; i < 6_000 && !game.enemies.some((e) => e.dist > 60); i++) step();
  const enemy = game.enemies.find((e) => e.dist > 60);
  assert.ok(enemy, 'fixture needs a wave-1 enemy on the lane');
  const strikeAt = edgeClick(enemy.pos, 95 + enemy.def.radius);
  assert.ok(game.castAbility('strike', strikeAt));
  clicks.push({ type: 'ability_cast', at: strikeAt });
  for (let i = 0; i < 60_000 && game.phase === 'wave'; i++) step();

  // A bonus-round shot on the rim of a target (retired live, still replayable).
  assert.ok(game.startBonusRound());
  const shotAt = edgeClick(game.bonusRound!.targets[0], BONUS_TARGET_RADIUS);
  game.shootBonusTarget(shotAt);
  clicks.push({ type: 'bonus_shot', at: shotAt });
  for (let i = 0; i < 6_000 && game.bonusRound; i++) step();

  // Towers built off the 0.1 px grid.
  for (let i = 0; i < 3; i++) {
    const at = offGridPlaceable(game);
    const tower = game.placeTower(TOWER_MAP.pulse, at);
    assert.ok(tower, 'off-grid placement must succeed');
    clicks.push({ type: 'tower_place', at });
  }

  // A pickup clicked off its centre.
  for (let i = 0; i < 200_000 && game.pickups.length === 0; i++) {
    if (game.phase === 'build') game.startWave();
    step();
  }
  const pickup = game.pickups[0];
  assert.ok(pickup, 'fixture needs a pickup drop');
  const pickAt = { x: pickup.pos.x + 11.23, y: pickup.pos.y - 7.77 };
  assert.ok(game.collectPickup(pickAt));
  clicks.push({ type: 'pickup_collect', at: pickAt });
  for (let i = 0; i < 60_000 && game.phase === 'wave'; i++) step();

  game.abandonRun('test');
  return { game, bundle: game.buildRunUploadBundle('GRID', 'test-build'), clicks };
}

describe('replay determinism under off-grid input', () => {
  test('live play consumes exactly the positions the replay stores, and re-plays to the same summary', () => {
    const { game, bundle, clicks } = recordOffGridRun();
    const events = decodeReplayActionBundle(bundle.run.actions, bundle.chunks);
    const mismatches: string[] = [];

    // each click is stored at 0.1 px, and the engine acted on that same value
    for (const click of clicks) {
      const event = events.find((e) => e.type === click.type && e.x === quantizeReplayPos(click.at).x && e.y === quantizeReplayPos(click.at).y);
      if (!event) mismatches.push(`${click.type} at (${click.at.x}, ${click.at.y}) not stored as its 0.1 px value`);
    }
    for (const tower of game.towers) {
      const event = events.find((e) => e.type === 'tower_place' && e.towerUid === tower.uid);
      if (!event || event.x !== tower.pos.x || event.y !== tower.pos.y) {
        mismatches.push(`tower ${tower.uid} live at (${tower.pos.x}, ${tower.pos.y}), stored (${event?.x}, ${event?.y})`);
      }
    }

    const result = reSimulate(bundle);
    if (result.verdict !== 'verified') mismatches.push(`re-play ${result.verdict}: ${result.reason} ${JSON.stringify(result.divergence ?? null)}`);
    else if (JSON.stringify(result.summary) !== JSON.stringify(bundle.run.summary)) mismatches.push('re-play summary differs from live summary');

    assert.ok(bundle.run.summary.kills > 0, 'fixture must fight');
    assert.deepEqual(mismatches, []);
  });
});
