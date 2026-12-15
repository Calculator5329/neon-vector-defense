/**
 * Honest runs for the score tests. A balance bot plays through the client's own
 * engine and recorder from the starting resources live play gives, and the upload
 * bundles are what the client would send, so the server can re-play and verify
 * them. Used by tests/callables (through the emulators) and tests/functions.
 *
 * The bots win few runs today: the standard bot clears the 50-wave Recruit campaign
 * on Carousel, and Gauntlet Protocol leg 1 on most maps but not every week's. So
 * campaign wins use Carousel, and a Protocol chain past leg 1 is played on a week
 * whose first map the bot can win.
 */
import assert from 'node:assert/strict';
import { setBalanceDoc } from '../../src/game/balanceConfig';
import { Bot, PROFILES, type Profile } from '../../src/game/bot';
import { Game } from '../../src/game/engine';
import {
  currentGauntletProtocolId,
  gauntletProtocolDifficulty,
  gauntletProtocolDraftOffer,
  gauntletProtocolMap,
  gauntletProtocolRouteForWeek,
  nextGauntletCredits,
  GAUNTLET_PROTOCOL_START_CORES,
  type GauntletProtocolLeg,
} from '../../src/game/gauntletProtocol';
import { ALL_MAPS, DIFFICULTIES } from '../../src/game/maps';
import type { RunUploadBundle } from '../../src/game/runTelemetry';

export const LIVE_BALANCE_DOC = { version: 'callables-live-1', towers: { pulse: { damageMult: 1 } } };
export const TEST_BUILD = 'callables-emulator-test';

const DT = 1 / 20;
const MAX_GAME_SECONDS = 60 * 120;

/** Deep copy, so a test may tamper with a fixture without touching the cache. */
export function cloneBundle(bundle: RunUploadBundle): RunUploadBundle {
  return JSON.parse(JSON.stringify(bundle)) as RunUploadBundle;
}

/** Run `fn` under the live balance doc the emulator tests publish, or under identity balance. */
function withBalance<T>(balance: boolean, fn: () => T): T {
  setBalanceDoc(balance ? LIVE_BALANCE_DOC : null);
  try {
    return fn();
  } finally {
    setBalanceDoc(null);
  }
}

/**
 * Play the way the balance simulator does: the bot acts on game time and gets a
 * four-second shopping window before each wave. `step` runs every tick before the
 * engine advances; it returns true to stop. Without a bot nothing is built, which
 * is an honest way to be overrun quickly.
 */
function play(game: Game, bot: Bot | null, step: (game: Game) => boolean = () => false): void {
  game.paused = false;
  let time = 0;
  let idle = 0;
  while (time < MAX_GAME_SECONDS) {
    if (step(game) || game.phase === 'gameover' || game.phase === 'victory') return;
    bot?.act(time);
    if (game.phase === 'build') {
      idle += DT;
      if (idle > 4) { idle = 0; game.startWave(); }
    }
    game.update(DT);
    time += DT;
  }
  assert.fail('fixture run did not end in time');
}

function newGame(mapId: string, diffId: string, seed: number): Game {
  const map = ALL_MAPS.find((candidate) => candidate.id === mapId);
  const diff = DIFFICULTIES.find((candidate) => candidate.id === diffId);
  assert.ok(map && diff, `unknown map or difficulty ${mapId}/${diffId}`);
  return new Game(map, diff, { seed, lifetimeKills: 1_000_000 });
}

const cache = new Map<string, unknown>();
function memo<T>(key: string, make: () => T): T {
  if (!cache.has(key)) cache.set(key, make());
  return cache.get(key) as T;
}

/** The Carousel campaign seed the standard bot wins on Recruit. */
export const CAMPAIGN_WIN = { map: 'carousel', diff: 'easy', board: 'carousel_easy', seed: 4242 } as const;

/** An honest campaign win: all 50 Recruit waves on Carousel. `prepare` sets the run up
 *  (a crowned gauntlet, say) before the first wave; `balance: false` plays under identity balance. */
export function campaignWinBundle(options: { balance?: boolean; prepare?: (game: Game) => void; key?: string } = {}): RunUploadBundle {
  const balance = options.balance ?? true;
  const bundle = memo(`win:${balance}:${options.key ?? ''}`, () => withBalance(balance, () => {
    const game = newGame(CAMPAIGN_WIN.map, CAMPAIGN_WIN.diff, CAMPAIGN_WIN.seed);
    options.prepare?.(game);
    play(game, new Bot(game, 'standard', () => 0.3));
    assert.equal(game.phase, 'victory', 'the campaign fixture must be a real win');
    return game.buildRunUploadBundle('HONEST', TEST_BUILD);
  }));
  return cloneBundle(bundle);
}

/** An honest campaign loss: nothing is built and the run is overrun. */
export function campaignLossBundle(seed = 4242): RunUploadBundle {
  return cloneBundle(memo(`loss:${seed}`, () => withBalance(true, () => {
    const game = newGame('orbital', 'easy', seed);
    play(game, null);
    assert.equal(game.phase, 'gameover');
    return game.buildRunUploadBundle('IDLE', TEST_BUILD);
  })));
}

/**
 * One honest run posted three times, as the client does: the campaign win from the
 * victory screen, then two freeplay banks a wave apart. Each post is its own replay
 * snapshot with its own replay ID. `shown` holds the score multiplier the freeplay
 * panel showed at each bank.
 */
export function campaignWinThenTwoBanks(): { win: RunUploadBundle; banks: [RunUploadBundle, RunUploadBundle]; shown: [number, number]; runId: string } {
  const made = memo('win-banks', () => withBalance(true, () => {
    const game = newGame(CAMPAIGN_WIN.map, CAMPAIGN_WIN.diff, CAMPAIGN_WIN.seed);
    const bot = new Bot(game, 'standard', () => 0.3);
    let win: RunUploadBundle | null = null;
    const banks: RunUploadBundle[] = [];
    const shown: number[] = [];
    play(game, bot, (g) => {
      if (g.phase === 'victory' && !g.freeplay) {
        win = g.buildRunUploadBundle('HONEST', TEST_BUILD, g.recorder.nextReplayId());
        g.enterFreeplay('standard');
        return false;
      }
      if (!g.freeplay || g.phase !== 'build') return g.phase === 'gameover';
      const relic = g.freeplayState.nextRelicOffer[0];
      if (relic) g.chooseRelic(relic.id);
      if (g.freeplayState.riskOffer) g.declineRisk();
      if (g.canBankFreeplay() && g.markFreeplayCheckpoint()) {
        banks.push(g.buildRunUploadBundle('HONEST', TEST_BUILD, g.recorder.nextReplayId()));
        shown.push(g.freeplayMeta().scoreMult);
      }
      return banks.length === 2;
    });
    assert.ok(win, 'the run must win the campaign');
    assert.equal(banks.length, 2, 'the bot must survive two freeplay waves');
    return { win: win as RunUploadBundle, banks: banks as [RunUploadBundle, RunUploadBundle], shown: shown as [number, number], runId: game.runId };
  }));
  return { win: cloneBundle(made.win), banks: [cloneBundle(made.banks[0]), cloneBundle(made.banks[1])], shown: made.shown, runId: made.runId };
}

/** The same run's first bank, but with the replay captured two seconds into the next
 *  wave, as a client that took the snapshot after an await could send it. */
export function campaignWinThenMidWaveBank(): RunUploadBundle {
  return cloneBundle(memo('win-midwave-bank', () => withBalance(true, () => {
    const game = newGame(CAMPAIGN_WIN.map, CAMPAIGN_WIN.diff, CAMPAIGN_WIN.seed);
    const bot = new Bot(game, 'standard', () => 0.3);
    let bankedAt = -1;
    let bank: RunUploadBundle | null = null;
    play(game, bot, (g) => {
      if (g.phase === 'victory' && !g.freeplay) {
        g.recorder.nextReplayId();
        g.enterFreeplay('standard');
        return false;
      }
      if (bankedAt >= 0) {
        if (g.time - bankedAt < 2) return false;
        assert.equal(g.phase, 'wave', 'the snapshot must be taken during the next wave');
        bank = g.buildRunUploadBundle('HONEST', TEST_BUILD, g.recorder.nextReplayId());
        return true;
      }
      if (!g.freeplay || g.phase !== 'build') return g.phase === 'gameover';
      const relic = g.freeplayState.nextRelicOffer[0];
      if (relic) g.chooseRelic(relic.id);
      if (g.freeplayState.riskOffer) g.declineRisk();
      if (g.canBankFreeplay() && g.markFreeplayCheckpoint()) {
        bankedAt = g.time;
        g.startWave();
      }
      return false;
    });
    assert.ok(bank, 'the bot must reach a freeplay bank');
    return bank as RunUploadBundle;
  })));
}

/** Play one Gauntlet Protocol leg from the given start, with a bot or (profile null) with nothing built. */
export function playProtocolLeg(week: string, gauntletRunId: string, leg: 1 | 2 | 3, seed: number, start: { credits: number; cores: number; relicIds: GauntletProtocolLeg['relicIds']; previousRunId?: string }, profile: Profile | null): Game {
  const route = gauntletProtocolRouteForWeek(week);
  const game = new Game(gauntletProtocolMap(route, leg), gauntletProtocolDifficulty(leg), { seed, lifetimeKills: 1_000_000 });
  game.startGauntletProtocolLeg({
    week,
    gauntletRunId,
    leg,
    route: route.route,
    startingCredits: start.credits,
    startingCores: start.cores,
    relicIds: [...start.relicIds],
    ...(start.previousRunId ? { previousRunId: start.previousRunId } : {}),
  });
  play(game, profile ? new Bot(game, profile, () => 0.9) : null);
  return game;
}

const LEG_ONE_TRIES: Array<{ profile: Profile; seed: number }> = [
  { profile: PROFILES.standard, seed: 1 },
  { profile: PROFILES.standard, seed: 3 },
  { profile: { ...PROFILES.standard, actInterval: 0.5, upgradeDiligence: 1, abilityChance: 1, reserve: 1 }, seed: 2 },
  { profile: { ...PROFILES.standard, actInterval: 0.5, upgradeDiligence: 1, abilityChance: 1, reserve: 1 }, seed: 6 },
];

/** An honest Gauntlet Protocol leg 1 overrun: one leg, nothing built, real leg 1 bank. */
export function protocolOverrunBundle(week = currentGauntletProtocolId()): RunUploadBundle {
  return cloneBundle(memo(`proto-overrun:${week}`, () => withBalance(true, () => {
    const game = playProtocolLeg(week, `gp_overrun_${week.slice(-3)}`, 1, 7, {
      credits: gauntletProtocolDifficulty(1).cash,
      cores: GAUNTLET_PROTOCOL_START_CORES,
      relicIds: [],
    }, null);
    assert.equal(game.phase, 'gameover');
    return game.buildRunUploadBundle('PROTO', TEST_BUILD);
  })));
}

/**
 * An honest two-leg Gauntlet Protocol run: leg 1 won by the bot, the first relic of
 * the real draft, the real bank carried over, and leg 2 overrun. Null when the bot
 * cannot win this week's leg 1 map.
 */
export function protocolTwoLegBundles(week: string, options: { bankDelta?: number } = {}): [RunUploadBundle, RunUploadBundle] | null {
  // bankDelta plays leg 2 from a bank that many credits off the real one.
  const bankDelta = options.bankDelta ?? 0;
  const made = memo(`proto-two:${week}:${bankDelta}`, () => withBalance(true, () => {
    const gauntletRunId = `gp_honest_${week.slice(-3)}`;
    const start = { credits: gauntletProtocolDifficulty(1).cash, cores: GAUNTLET_PROTOCOL_START_CORES, relicIds: [] };
    let leg1: Game | null = null;
    for (const attempt of LEG_ONE_TRIES) {
      const game = playProtocolLeg(week, gauntletRunId, 1, attempt.seed, start, attempt.profile);
      if (game.phase === 'victory') { leg1 = game; break; }
    }
    if (!leg1) return null;
    const relic = gauntletProtocolDraftOffer(leg1.seed, 2, [])[0];
    const leg2 = playProtocolLeg(week, gauntletRunId, 2, 11, {
      credits: nextGauntletCredits(leg1.credits) + bankDelta,
      cores: leg1.lives,
      relicIds: [relic.id],
      previousRunId: leg1.runId,
    }, null);
    assert.equal(leg2.phase, 'gameover');
    const first = leg1.buildRunUploadBundle('PROTO', TEST_BUILD);
    // What the client does when the next leg starts (GameScreen): the leg names its successor.
    first.run.summary.gauntletNextRunId = leg2.runId;
    if (first.run.setup.gauntletProtocol) first.run.setup.gauntletProtocol.nextRunId = leg2.runId;
    return [first, leg2.buildRunUploadBundle('PROTO', TEST_BUILD)] as [RunUploadBundle, RunUploadBundle];
  }));
  return made ? [cloneBundle(made[0]), cloneBundle(made[1])] : null;
}

/** The current or previous Protocol week (both still accept posts) whose leg 1 the bot can win. */
export function winnableProtocolWeek(now = new Date()): string | null {
  const weeks = [currentGauntletProtocolId(now), currentGauntletProtocolId(new Date(now.getTime() - 7 * 86_400_000))];
  return weeks.find((week) => protocolTwoLegBundles(week) !== null) ?? null;
}
