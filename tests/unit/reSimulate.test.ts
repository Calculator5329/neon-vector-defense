import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Bot } from '../../src/game/bot';
import { dailyChallengeForDate } from '../../src/game/dailyChallenge';
import { Game } from '../../src/game/engine';
import { ALL_MAPS, DIFFICULTIES } from '../../src/game/maps';
import { createReplayPlayback, reSimulate, setBalanceDoc } from '../../src/game/reSimulate';
import { buildRunManifest, type RunUploadBundle } from '../../src/game/runTelemetry';
import { weeklyChallengeForId } from '../../src/game/weeklyChallenge';
import { decodeReplayActionBundle, encodeReplayActions } from '../../src/game/replayCodec';
import { progress } from '../../src/game/storage';
import { TOWER_MAP, TOWERS } from '../../src/game/towers';

function seededRng(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t += 0x6D2B79F5;
    let x = t;
    x = Math.imul(x ^ (x >>> 15), x | 1);
    x ^= x + Math.imul(x ^ (x >>> 7), x | 61);
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

function cloneBundle(bundle: RunUploadBundle): RunUploadBundle {
  return JSON.parse(JSON.stringify(bundle)) as RunUploadBundle;
}

function runSeededBotCampaign(): RunUploadBundle {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 123, lifetimeKills: 1_000_000 });
  game.paused = false;
  game.speed = 4;
  game.autoNext = true;
  const bot = new Bot(game, 'standard', seededRng(5));
  game.startWave();
  for (let i = 0; i < 20_000 && game.wave <= 5 && game.phase !== 'gameover'; i++) {
    bot.act(game.time);
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  return game.buildRunUploadBundle('RESIM', 'test-build');
}

function runSeededRecalibrateCampaign(): RunUploadBundle {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 223, lifetimeKills: 1_000_000 });
  game.lives = 1_000_000;
  game.startingLives = game.lives;
  game.recorder.setStartingResources(game.credits, game.lives);
  game.paused = false;
  game.speed = 4;
  game.autoNext = true;
  const bot = new Bot(game, 'standard', seededRng(10));
  game.startWave();
  let cast = false;
  for (let i = 0; i < 120_000 && game.wave <= 28 && game.phase !== 'gameover' && game.phase !== 'victory'; i++) {
    bot.act(game.time);
    if (!cast && game.wave >= 28 && game.phase === 'build' && game.abilityReady('recalibrate')) {
      game.castAbility('recalibrate');
      cast = true;
    }
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  if (!cast && game.abilityReady('recalibrate')) game.castAbility('recalibrate');
  return game.buildRunUploadBundle('RESIM', 'test-build');
}

function runSeededBotDaily(): RunUploadBundle {
  const challenge = dailyChallengeForDate('2026-06-01');
  const map = ALL_MAPS.find((candidate) => candidate.id === challenge.mapId) ?? ALL_MAPS[0];
  const diff = DIFFICULTIES.find((candidate) => candidate.id === challenge.diffId) ?? DIFFICULTIES[1];
  const game = new Game(map, diff, { seed: 987, lifetimeKills: 1_000_000 });
  game.paused = false;
  game.speed = 4;
  game.startDailyChallenge(challenge);
  const bot = new Bot(game, 'standard', seededRng(6));
  game.startWave();
  for (let i = 0; i < 20_000 && game.wave <= 3 && game.phase !== 'gameover'; i++) {
    bot.act(game.time);
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  return game.buildRunUploadBundle('DAILY', 'test-build');
}

function runSeededBotWeekly(): RunUploadBundle {
  const challenge = weeklyChallengeForId('weekly-2026-W27')!;
  const map = ALL_MAPS.find((candidate) => candidate.id === challenge.mapId) ?? ALL_MAPS[0];
  const diff = DIFFICULTIES.find((candidate) => candidate.id === challenge.diffId) ?? DIFFICULTIES[1];
  const game = new Game(map, diff, { seed: 654, lifetimeKills: 1_000_000 });
  game.paused = false;
  game.speed = 4;
  game.startWeeklyChallenge(challenge);
  const bot = new Bot(game, 'standard', seededRng(7));
  game.startWave();
  for (let i = 0; i < 20_000 && game.wave <= 3 && game.phase !== 'gameover'; i++) {
    bot.act(game.time);
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  return game.buildRunUploadBundle('WEEKLY', 'test-build');
}

function runVeteranDeployStyleActions(): RunUploadBundle {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 77, lifetimeKills: 1_000_000 });
  game.paused = false;
  game.speed = 4;
  game.credits = 20_000;
  game.recorder.setStartingResources(game.credits, game.lives);
  for (const [id, upgrades] of [['pulse', 4], ['tesla', 3]] as const) {
    const def = TOWER_MAP[id];
    let placed = false;
    for (let y = 40; y < 680 && !placed; y += 28) {
      for (let x = 40; x < 1240 && !placed; x += 28) {
        if (!game.canPlace({ x, y })) continue;
        const tower = game.placeTower(def, { x, y });
        if (!tower) continue;
        for (let i = 0; i < upgrades; i++) game.upgradeTower(tower, (i % 2) as 0 | 1);
        placed = true;
      }
    }
    assert.equal(placed, true);
  }
  game.startWave();
  for (let i = 0; i < 20_000 && game.wave <= 4 && game.phase !== 'gameover'; i++) {
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  return game.buildRunUploadBundle('VET', 'test-build');
}

function firstPlaceable(game: Game): { x: number; y: number } {
  for (let y = 40; y < 680; y += 28) {
    for (let x = 40; x < 1240; x += 28) {
      if (game.canPlace({ x, y })) return { x, y };
    }
  }
  throw new Error('no placeable cell found');
}

function runTargetFilterShredActions(): RunUploadBundle {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 404, lifetimeKills: 1_000_000 });
  game.paused = false;
  game.speed = 4;
  game.credits = 15_000;
  game.recorder.setStartingResources(game.credits, game.lives);
  const rail = game.placeTower(TOWER_MAP.rail, firstPlaceable(game));
  assert.ok(rail);
  assert.equal(game.upgradeTower(rail, 0), true, 'AP Slugs should apply shred/Exposed');
  game.setTargetFilter(rail, 'armored', true);
  game.startWave();
  for (let i = 0; i < 30_000 && game.wave <= 4 && game.phase !== 'gameover'; i++) {
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  const bundle = game.buildRunUploadBundle('FILTER', 'test-build');
  const events = allEvents(bundle);
  assert.ok(events.some((event) => event.type === 'target_filter'));
  assert.ok(events.some((event) => event.type === 'tower_upgrade'));
  assert.ok(bundle.run.final.damageByTower.rail > 0);
  return bundle;
}

function buildHighEndDefense(game: Game, limit: number): void {
  const ids = ['prismarr', 'gauss', 'sunspear', 'tesla', 'rail', 'missile', 'cryo', 'emp', 'watchfire', 'abyss', 'siphon', 'lure'] as const;
  let idx = 0;
  for (let y = 40; y < 680 && idx < limit; y += 56) {
    for (let x = 40; x < 1240 && idx < limit; x += 56) {
      if (!game.canPlace({ x, y })) continue;
      const tower = game.placeTower(TOWER_MAP[ids[idx % ids.length]], { x, y });
      if (!tower) continue;
      for (let i = 0; i < 6; i++) game.upgradeTower(tower, 0);
      for (let i = 0; i < 4; i++) game.upgradeTower(tower, 1);
      idx++;
    }
  }
}

function runDeepFreeplayChoices(): RunUploadBundle {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], {
    seed: 13579,
    lifetimeKills: 0,
    availableTowerIds: TOWERS.map((tower) => tower.id),
  });
  game.paused = false;
  game.speed = 4;
  game.credits = 500_000;
  game.recorder.setStartingResources(game.credits, game.lives);
  buildHighEndDefense(game, 36);
  let acceptedRisk = false;
  game.startWave();
  for (let i = 0; i < 500_000 && game.phase !== 'gameover'; i++) {
    if (game.phase === 'victory' && !game.freeplay) {
      game.enterFreeplay('leanGrid');
      game.startWave();
    } else if (game.phase === 'build') {
      if (game.freeplayState.nextRelicOffer.length > 0) game.chooseRelic(game.freeplayState.nextRelicOffer[0].id);
      if (game.freeplayState.riskOffer && game.acceptRisk(game.freeplayState.riskOffer.id)) {
        acceptedRisk = true;
        break;
      }
      game.startWave();
    }
    game.update(0.05);
  }
  assert.equal(acceptedRisk, true, 'fixture should accept a freeplay risk packet');
  return game.buildRunUploadBundle('FREEPLAY', 'test-build');
}

/** A freeplay run on a score contract that banks a checkpoint in a build phase, the
 *  way the BANK button does, and is uploaded right after the bank; with
 *  `uploadMidWave`, two seconds into the next wave instead. `shown` is the score
 *  multiplier the freeplay panel showed when the bank was pressed. */
function runFreeplayBank(options: { uploadMidWave?: boolean } = {}): { bundle: RunUploadBundle; shown: number } {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], {
    seed: 8642,
    lifetimeKills: 0,
    availableTowerIds: TOWERS.map((tower) => tower.id),
  });
  game.paused = false;
  game.speed = 4;
  game.credits = 500_000;
  game.recorder.setStartingResources(game.credits, game.lives);
  buildHighEndDefense(game, 36);
  game.startWave();
  let banked = false;
  for (let i = 0; i < 500_000 && game.phase !== 'gameover' && !banked; i++) {
    if (game.phase === 'victory' && !game.freeplay) {
      game.enterFreeplay('ironcore');
    } else if (game.phase === 'build') {
      if (game.freeplayState.nextRelicOffer.length > 0) game.chooseRelic(game.freeplayState.nextRelicOffer[0].id);
      if (game.freeplay && game.wave >= game.diff.waves + 2 && game.canBankFreeplay()) {
        banked = game.markFreeplayCheckpoint();
        continue;
      }
      game.startWave();
    }
    game.update(0.05);
  }
  assert.equal(banked, true, 'fixture should bank a freeplay checkpoint');
  const shown = game.freeplayMeta().scoreMult;
  if (options.uploadMidWave) {
    game.startWave();
    for (let i = 0; i < 40; i++) game.update(0.05);
    assert.equal(game.phase, 'wave', 'the upload must happen during the next wave');
  }
  return { bundle: game.buildRunUploadBundle('BANK', 'test-build'), shown };
}

function runEliteUmbraLeakThrough(): RunUploadBundle {
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[3], {
    seed: 24680,
    lifetimeKills: 0,
    availableTowerIds: TOWERS.map((tower) => tower.id),
  });
  game.paused = false;
  game.speed = 4;
  game.lives = 1_000_000;
  game.startingLives = game.lives;
  game.recorder.setStartingResources(game.credits, game.lives);
  game.startWave();
  for (let i = 0; i < 800_000 && game.phase !== 'gameover' && game.phase !== 'victory'; i++) {
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  return game.buildRunUploadBundle('UMBRA', 'test-build');
}

function allEvents(bundle: RunUploadBundle) {
  return decodeReplayActionBundle(bundle.run.actions, bundle.chunks);
}

function replaceRootActions(bundle: RunUploadBundle, events: ReturnType<typeof allEvents>): void {
  const rootCount = bundle.run.actions.count;
  bundle.run.actions = encodeReplayActions(events.slice(0, rootCount), { towerIds: bundle.run.actions.towerIds });
  bundle.chunks = bundle.chunks.map((chunk, i) => ({
    ...chunk,
    actions: encodeReplayActions(events.slice(rootCount + i * 650, rootCount + (i + 1) * 650), { towerIds: bundle.run.actions.towerIds }),
  }));
  bundle.run.manifest = buildRunManifest(bundle.run.actions, bundle.chunks);
}

afterEach(() => {
  progress.reset();
});

describe('reSimulate', () => {
  test('verifies a seeded public campaign run', () => {
    const bundle = runSeededBotCampaign();
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
  });

  test('verifies a seeded daily challenge run', () => {
    const bundle = runSeededBotDaily();
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
    assert.equal(result.summary?.daily, 'daily-2026-06-01');
  });

  test('verifies a seeded weekly mutation run', () => {
    const bundle = runSeededBotWeekly();
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
    assert.equal(result.summary?.weekly, 'weekly-2026-W27');
    assert.ok(bundle.run.setup.weekly);
  });

  test('verifies replayed veteran-deploy-style place and upgrade actions', () => {
    const bundle = runVeteranDeployStyleActions();
    assert.ok(allEvents(bundle).some((event) => event.type === 'tower_upgrade'));
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
  });

  test('verifies a seeded run with target_filter actions and shred usage', () => {
    const bundle = runTargetFilterShredActions();
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
  });

  test('refuses a run that enters freeplay twice', () => {
    const { bundle } = runFreeplayBank();
    assert.equal(reSimulate(bundle).verdict, 'verified');
    const events = allEvents(bundle);
    const entered = events.findIndex((event) => event.type === 'freeplay_enter');
    assert.ok(entered >= 0);
    const entry = events[entered];

    const twice = structuredClone(bundle);
    twice.run.eventCount += 1;
    twice.run.actions.count += 1;
    replaceRootActions(twice, [...events.slice(0, entered), { ...entry, contractId: 'leanGrid' }, ...events.slice(entered)]);
    const second = reSimulate(twice);
    assert.equal(second.verdict, 'divergent');
    assert.equal(second.reason, 'freeplay already entered');
  });

  test('verifies a deep freeplay run with relic and risk choices', () => {
    const bundle = runDeepFreeplayChoices();
    const events = allEvents(bundle);
    assert.equal(bundle.run.summary.freeplay, true);
    assert.ok(bundle.run.summary.wave >= 61);
    assert.ok(events.some((event) => event.type === 'freeplay_relic_select'));
    assert.ok(events.some((event) => event.type === 'freeplay_risk_accept'));
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
    const driver = createReplayPlayback({ ...bundle.run, chunks: bundle.chunks });
    assert.ok(driver);
    assert.equal(driver.seekTo(driver.endT), true);
    assert.equal(driver.divergedAtT, null);
    assert.equal(driver.game.totalKills, bundle.run.summary.kills);
    assert.equal(driver.game.credits, bundle.run.summary.credits);
    assert.equal(Math.round(driver.game.time / Game.SIM_STEP), Math.round(driver.endT / Game.SIM_STEP));
  });

  test('verifies a freeplay run uploaded right after a banked checkpoint', () => {
    const { bundle } = runFreeplayBank();
    assert.equal(bundle.run.summary.freeplay, true);
    assert.equal(bundle.run.summary.contractId, 'ironcore');
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', `${result.reason ?? ''} ${JSON.stringify(result.divergence ?? {})}`);
    assert.equal(result.summary?.scoreMultiplierEnd, bundle.run.summary.scoreMultiplierEnd);
  });

  test('says whether a freeplay snapshot was taken between waves, from the re-simulated end', () => {
    const between = reSimulate(runFreeplayBank().bundle);
    assert.equal(between.verdict, 'verified', between.reason ?? '');
    assert.equal(between.freeplayBankable, true);
    const midWave = runFreeplayBank({ uploadMidWave: true }).bundle;
    assert.equal(midWave.run.summary.phase, 'wave');
    const during = reSimulate(midWave);
    assert.equal(during.verdict, 'verified', 'the replay itself is honest');
    assert.equal(during.freeplayBankable, false);
    assert.equal(reSimulate(runSeededBotCampaign()).freeplayBankable, undefined, 'a campaign run has no freeplay end');
  });

  test('returns the freeplay score multiplier the game showed at the end', () => {
    const { bundle, shown } = runFreeplayBank();
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
    assert.equal(result.freeplayScoreMultiplier, shown);
    // the recorded end multiplier moves only on risk clears and rival kills, so it trails the panel
    assert.ok(shown > (bundle.run.summary.scoreMultiplierEnd ?? 1), `panel ${shown} vs recorded ${bundle.run.summary.scoreMultiplierEnd}`);
    assert.equal(reSimulate(runSeededBotCampaign()).freeplayScoreMultiplier, undefined);
  });

  test('verifies a run containing elite wave metadata and the Umbra boss', () => {
    const bundle = runEliteUmbraLeakThrough();
    assert.equal(bundle.run.summary.wave, 80);
    assert.ok(allEvents(bundle).some((event) => event.type === 'wave_start'));
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
  });

  test('flags a tampered summary as divergent', () => {
    const bundle = cloneBundle(runSeededBotCampaign());
    bundle.run.summary.kills += 1;
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'divergent');
    assert.equal(result.divergence?.field, 'kills');
  });

  // Named-artifact regression: run r_mr2q0g0p (2026-07-01, The Throat freeplay)
  // logged wave 61 / kills 0 / 381 boss leak cores / 113s — a physically impossible
  // summary ("replay-desync ghost run", docs/plans/BALANCE-2026-07-18.md finding 4).
  // Whatever produced that doc, the re-sim path must never bless such a summary: it
  // reproduces the honest sim (real kills, real leaks, real duration/wave) and any
  // one mismatch is divergent. This locks that the whole ghost-shaped summary — not
  // just a single tampered field — is rejected.
  test('flags a ghost-run summary (impossible wave/kills/leaks/duration) as divergent', () => {
    const bundle = cloneBundle(runSeededBotCampaign());
    assert.ok(bundle.run.summary.kills > 0, 'fixture must record real kills to make the ghost shape a contradiction');
    bundle.run.summary.wave = 61;
    bundle.run.summary.kills = 0;
    bundle.run.summary.leaks = 381;
    bundle.run.summary.coresLeft = 0;
    bundle.run.summary.durationS = 113;
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'divergent', result.reason ?? '');
    // The re-sim's reconstructed summary is the honest run, never the ghost values.
    assert.notEqual(result.summary?.kills, 0);
    assert.notEqual(result.summary?.wave, 61);
  });

  test('flags a tampered player action as divergent', () => {
    const bundle = cloneBundle(runSeededBotCampaign());
    const events = allEvents(bundle);
    const event = events.find((candidate) => candidate.type === 'tower_place');
    assert.ok(event);
    event.x = 640;
    event.y = 360;
    replaceRootActions(bundle, events);
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'divergent');
    assert.match(result.reason ?? '', /placement|summary/);
  });

  test('flags a tampered target_filter action as divergent', () => {
    const bundle = cloneBundle(runTargetFilterShredActions());
    const events = allEvents(bundle);
    const event = events.find((candidate) => candidate.type === 'target_filter');
    assert.ok(event);
    event.towerUid = 999_999;
    replaceRootActions(bundle, events);
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'divergent');
    assert.match(result.reason ?? '', /target filter/);
  });

  test('flags tampered encoded actions with a stale manifest as unverifiable', () => {
    const bundle = cloneBundle(runSeededBotCampaign());
    bundle.run.actions.data = `${bundle.run.actions.data}0`;
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'unverifiable');
    assert.match(result.reason ?? '', /hash|decode|count/);
  });

  test('re-verifies from its embedded balance snapshot after live balance changes', () => {
    setBalanceDoc({ version: 'live-test-1', towers: { pulse: { damageMult: 1.15 } } });
    try {
      const bundle = runSeededBotCampaign();
      assert.equal(bundle.run.setup.balanceVersion, 'live-test-1');
      assert.ok(bundle.run.setup.balance);
      // Same balance injected at verify time → fully verifiable.
      assert.equal(reSimulate(bundle).verdict, 'verified');
      // Balance doc gone (or a different version published) → the engine math
      // no longer matches the recording; must be unverifiable, never divergent.
      setBalanceDoc(null);
      assert.equal(reSimulate(bundle).verdict, 'verified');
      setBalanceDoc({ version: 'live-test-2' });
      assert.equal(reSimulate(bundle).verdict, 'verified');
    } finally {
      setBalanceDoc(null);
    }
  });

  test('marks runs recorded under a different engine behavior as unverifiable', () => {
    const bundle = cloneBundle(runSeededBotCampaign());
    bundle.run.setup.replayEngine = (bundle.run.setup.replayEngine ?? 1) - 1;
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'unverifiable');
    assert.match(result.reason ?? '', /engine mismatch/);
  });

  test('verifies r3 ability_cast actions for Recalibrate', () => {
    const bundle = runSeededRecalibrateCampaign();
    const events = allEvents(bundle);
    assert.ok(events.some((event) => event.type === 'ability_cast' && event.abilityId === 'recalibrate'));
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified');
  });

  test('treats identity-balance runs as verifiable only under identity balance', () => {
    const bundle = runSeededBotCampaign();
    assert.equal(bundle.run.setup.balanceVersion, 'test-build');
    assert.equal(reSimulate(bundle).verdict, 'verified');
    setBalanceDoc({ version: 'published-later' });
    try {
      const result = reSimulate(bundle);
      assert.equal(result.verdict, 'unverifiable');
      assert.match(result.reason ?? '', /balance/);
    } finally {
      setBalanceDoc(null);
    }
  });
});

// A player just below an unlock threshold crosses it mid-run and places the
// newly unlocked tower. Availability must re-derive dynamically in re-sim
// (recorded lifetimeKillsAtStart + live ladder) or this legal placement gets
// rejected as a desync — the owner-reported REPLAY DESYNC of 2026-07-05.
function runMidRunUnlockCampaign(): { bundle: RunUploadBundle; placedTowerId: string } {
  const tesla = TOWER_MAP.tesla;
  const baseKills = Math.max(0, tesla.unlockAt - 100);
  const game = new Game(ALL_MAPS[0], DIFFICULTIES[0], { seed: 321, lifetimeKills: baseKills });
  game.paused = false;
  game.speed = 4;
  game.autoNext = true;
  const bot = new Bot(game, 'standard', seededRng(7));
  game.startWave();
  let placed = false;
  for (let i = 0; i < 80_000 && game.wave <= 10 && game.phase !== 'gameover'; i++) {
    const unlocked = baseKills + game.totalKills >= tesla.unlockAt;
    // once the threshold is crossed, stop the bot's spending so credits bank
    // up for the newly unlocked tower — the scenario under test
    if (placed || !unlocked) bot.act(game.time);
    if (!placed && unlocked && game.credits >= tesla.cost + 10) {
      for (const pos of [
        { x: 480, y: 250 }, { x: 200, y: 250 }, { x: 700, y: 480 },
        { x: 900, y: 300 }, { x: 1050, y: 550 }, { x: 400, y: 470 },
      ]) {
        if (game.placeTower(tesla, pos)) { placed = true; break; }
      }
    }
    if (game.phase === 'build') game.startWave();
    game.update(0.05);
  }
  assert.ok(placed, 'live run must place the mid-run-unlocked tower');
  return { bundle: game.buildRunUploadBundle('UNLOCK', 'test-build'), placedTowerId: tesla.id };
}

describe('mid-run unlock availability', () => {
  test('re-sim verifies a run that places a tower unlocked mid-run', () => {
    const { bundle } = runMidRunUnlockCampaign();
    const result = reSimulate(bundle);
    assert.equal(result.verdict, 'verified', result.reason ?? '');
  });

  test('playback driver re-applies the mid-run-unlocked placement without desync', () => {
    const { bundle, placedTowerId } = runMidRunUnlockCampaign();
    const driver = createReplayPlayback({ ...bundle.run, chunks: bundle.chunks });
    assert.ok(driver, 'driver builds');
    assert.equal(driver.seekTo(driver.endT), true);
    assert.equal(driver.divergedAtT, null, 'no REPLAY DESYNC');
    assert.ok(driver.game.towers.some((t) => t.def.id === placedTowerId), 'unlocked tower present in replay');
  });

  test('sub-tick backward jitter never rebuilds from the seed', () => {
    // At 0.5x-4x the playhead advances less than one tick per frame while
    // game.time carries float drift — the driver must tolerate a 1-tick
    // "rewind" without a full re-simulation (the SIMULATING-loop bug).
    const bundle = runSeededBotCampaign();
    const driver = createReplayPlayback({ ...bundle.run, chunks: bundle.chunks });
    assert.ok(driver);
    assert.equal(driver.seekTo(driver.endT / 2), true);
    const before = driver.game;
    assert.equal(driver.seekTo(driver.endT / 2 - Game.SIM_STEP * 0.4), true, 'jitter seek settles');
    assert.equal(driver.game, before, 'game instance not rebuilt for sub-tick jitter');
  });
});

describe('playback driver budgeted seeks', () => {
  test('budget-sliced seeks converge to the same state as a synchronous seek', () => {
    const bundle = runSeededBotCampaign();
    const sync = createReplayPlayback({ ...cloneBundle(bundle).run, chunks: cloneBundle(bundle).chunks });
    assert.ok(sync, 'synchronous driver builds');
    assert.equal(sync.seekTo(sync.endT), true);
    assert.equal(sync.divergedAtT, null);

    // Slice the same seek the way the viewer does per animation frame (small
    // tick budgets) — every speed button rides this path, so a slice must
    // always converge to the identical engine state.
    const sliced = createReplayPlayback({ ...bundle.run, chunks: bundle.chunks });
    assert.ok(sliced, 'sliced driver builds');
    let frames = 0;
    while (!sliced.seekTo(sliced.endT, 500) && frames < 50_000) {
      frames++;
      const seekProgress: number | null = sliced.seekProgress;
      assert.ok(seekProgress != null && seekProgress >= 0 && seekProgress <= 1, 'pending seek reports progress');
    }
    assert.ok(frames < 50_000, 'sliced seek converged');
    assert.equal(sliced.seekProgress, null);
    assert.equal(sliced.game.time.toFixed(3), sync.game.time.toFixed(3));
    assert.equal(sliced.game.towers.length, sync.game.towers.length);
    assert.equal(sliced.game.totalKills, sync.game.totalKills);
    assert.equal(sliced.game.lives, sync.game.lives);
    assert.equal(sliced.divergedAtT, null);
  });

  test('rewind re-simulates deterministically', () => {
    const bundle = runSeededBotCampaign();
    const driver = createReplayPlayback({ ...bundle.run, chunks: bundle.chunks });
    assert.ok(driver);
    assert.equal(driver.seekTo(driver.endT), true);
    const kills = driver.game.totalKills;
    const towers = driver.game.towers.length;
    assert.equal(driver.seekTo(driver.endT / 2), true, 'backward seek settles');
    assert.ok(driver.game.time <= driver.endT / 2 + 0.02);
    assert.equal(driver.seekTo(driver.endT), true, 'forward re-seek settles');
    assert.equal(driver.game.totalKills, kills);
    assert.equal(driver.game.towers.length, towers);
    assert.equal(driver.divergedAtT, null);
  });
});
