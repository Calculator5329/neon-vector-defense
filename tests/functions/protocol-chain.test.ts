import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  gauntletProtocolChainProblem,
  gauntletProtocolDraftOffer,
  nextGauntletCredits,
  type GauntletProtocolLegRecord,
} from '../../src/game/gauntletProtocol';
import { FREEPLAY_RELICS } from '../../src/game/freeplay';
import type { RunUploadBundle } from '../../src/game/runTelemetry';
import { protocolTwoLegBundles } from '../callables/honestRuns';

// A week whose leg 1 map the test bot wins (Eventide), so the legs are real recordings.
const WEEK = 'weekly-2026-W51';

function record(bundle: RunUploadBundle): GauntletProtocolLegRecord {
  const { setup, summary } = bundle.run;
  return {
    runId: bundle.run.runId,
    setup: {
      map: setup.map,
      diff: setup.diff,
      seed: setup.seed,
      startingCash: setup.startingCash,
      startingLives: setup.startingLives,
      gauntletProtocol: setup.gauntletProtocol ? JSON.parse(JSON.stringify(setup.gauntletProtocol)) : undefined,
    },
    summary: { outcome: summary.outcome, credits: summary.credits, coresLeft: summary.coresLeft },
  };
}

function honestLegs(): [GauntletProtocolLegRecord, GauntletProtocolLegRecord] {
  const legs = protocolTwoLegBundles(WEEK);
  assert.ok(legs, 'the bot wins leg 1 of this week');
  return [record(legs[0]), record(legs[1])];
}

/** A leg 3 that follows leg 2 by the rules, as if leg 2 had been won. */
function thirdLeg(leg2: GauntletProtocolLegRecord, pick = 0): GauntletProtocolLegRecord {
  const meta2 = leg2.setup.gauntletProtocol!;
  const relic = gauntletProtocolDraftOffer(leg2.setup.seed, 3, meta2.relicIds)[pick];
  const credits = nextGauntletCredits(leg2.summary.credits);
  const cores = Math.max(1, leg2.summary.coresLeft);
  return {
    runId: 'r_leg3honest0001',
    setup: {
      map: meta2.route[2],
      diff: 'hard',
      seed: 77,
      startingCash: credits,
      startingLives: cores,
      gauntletProtocol: { ...meta2, leg: 3, startingCredits: credits, startingCores: cores, relicIds: [...meta2.relicIds, relic.id], previousRunId: leg2.runId, nextRunId: undefined },
    },
    summary: { outcome: 'victory', credits: 100, coresLeft: 5 },
  };
}

function threeLegs(): GauntletProtocolLegRecord[] {
  const [leg1, leg2] = honestLegs();
  leg2.summary = { ...leg2.summary, outcome: 'victory', credits: 2400, coresLeft: 40 };
  const leg3 = thirdLeg(leg2);
  leg2.setup.gauntletProtocol!.nextRunId = leg3.runId;
  return [leg1, leg2, leg3];
}

describe('Gauntlet Protocol chain', () => {
  test('an honest leg 1 win followed by a leg 2 overrun is one run', () => {
    assert.equal(gauntletProtocolChainProblem(WEEK, honestLegs()), null);
  });

  test('a leg 1 overrun posts alone, and a won leg 1 or 2 cannot end a chain', () => {
    const [leg1, leg2] = honestLegs();
    assert.equal(gauntletProtocolChainProblem(WEEK, [{ ...leg1, summary: { ...leg1.summary, outcome: 'gameover' } }]), null);
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1]), 'incomplete-run-not-overrun');
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, { ...leg2, summary: { ...leg2.summary, outcome: 'victory' } }]), 'incomplete-run-not-overrun');
    assert.equal(gauntletProtocolChainProblem(WEEK, [{ ...leg1, summary: { ...leg1.summary, outcome: 'gameover' } }, leg2]), 'prior-leg-not-victory');
  });

  test('leg 1 starts from the leg 1 bank and 150 cores', () => {
    const [leg1, leg2] = honestLegs();
    const meta = leg1.setup.gauntletProtocol!;
    const forged = { ...leg1, setup: { ...leg1.setup, startingCash: 90_000_000, gauntletProtocol: { ...meta, startingCredits: 90_000_000 } } };
    assert.equal(gauntletProtocolChainProblem(WEEK, [forged, leg2]), 'leg-start-mismatch');
    const cores = { ...leg1, setup: { ...leg1.setup, startingLives: 500, gauntletProtocol: { ...meta, startingCores: 500 } } };
    assert.equal(gauntletProtocolChainProblem(WEEK, [cores, leg2]), 'leg-start-mismatch');
    const recorded = { ...leg1, setup: { ...leg1.setup, startingCash: leg1.setup.startingCash + 1 } };
    assert.equal(gauntletProtocolChainProblem(WEEK, [recorded, leg2]), 'leg-start-mismatch', 'the recorded start must be the leg record');
  });

  test('every leg is on the week route at its difficulty', () => {
    const [leg1, leg2] = honestLegs();
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, { ...leg2, setup: { ...leg2.setup, map: 'orbital' } }]), 'leg-route-mismatch');
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, { ...leg2, setup: { ...leg2.setup, diff: 'easy' } }]), 'leg-route-mismatch');
    assert.equal(gauntletProtocolChainProblem('weekly-2026-W50', [leg1, leg2]), 'leg-metadata-mismatch');
  });

  test('the bank carries 60% of the credits and every core', () => {
    const [leg1, leg2] = honestLegs();
    const meta = leg2.setup.gauntletProtocol!;
    const richer = { ...leg2, setup: { ...leg2.setup, startingCash: leg2.setup.startingCash + 1, gauntletProtocol: { ...meta, startingCredits: meta.startingCredits + 1 } } };
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, richer]), 'bank-mismatch');
    const cored = { ...leg2, setup: { ...leg2.setup, startingLives: leg2.setup.startingLives + 1, gauntletProtocol: { ...meta, startingCores: meta.startingCores + 1 } } };
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, cored]), 'bank-mismatch');
  });

  test('legs name each other both ways', () => {
    const [leg1, leg2] = honestLegs();
    const unlinked = { ...leg1, setup: { ...leg1.setup, gauntletProtocol: { ...leg1.setup.gauntletProtocol!, nextRunId: 'r_someoneelse01' } } };
    assert.equal(gauntletProtocolChainProblem(WEEK, [unlinked, leg2]), 'leg-link-mismatch');
    const borrowed = { ...leg2, setup: { ...leg2.setup, gauntletProtocol: { ...leg2.setup.gauntletProtocol!, previousRunId: 'r_someoneelse01' } } };
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, borrowed]), 'leg-link-mismatch');
  });

  test('each relic is one the draft offered, and relics carry forward', () => {
    const [leg1, leg2] = honestLegs();
    const offered = gauntletProtocolDraftOffer(leg1.setup.seed, 2, []).map((relic) => relic.id);
    const other = FREEPLAY_RELICS.find((relic) => !offered.includes(relic.id))!.id;
    const meta = leg2.setup.gauntletProtocol!;
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, { ...leg2, setup: { ...leg2.setup, gauntletProtocol: { ...meta, relicIds: [other] } } }]), 'relic-not-offered');
    assert.equal(gauntletProtocolChainProblem(WEEK, [leg1, { ...leg2, setup: { ...leg2.setup, gauntletProtocol: { ...meta, relicIds: [] } } }]), 'relic-mismatch');

    const legs = threeLegs();
    assert.equal(gauntletProtocolChainProblem(WEEK, legs), null, 'a three-leg run that follows the rules');
    const meta3 = legs[2].setup.gauntletProtocol!;
    const kept = legs[1].setup.gauntletProtocol!.relicIds;
    const offer3 = gauntletProtocolDraftOffer(legs[1].setup.seed, 3, kept).map((relic) => relic.id);
    const notOffered = FREEPLAY_RELICS.find((relic) => !offer3.includes(relic.id) && !kept.includes(relic.id))!.id;
    assert.equal(gauntletProtocolChainProblem(WEEK, [legs[0], legs[1], { ...legs[2], setup: { ...legs[2].setup, gauntletProtocol: { ...meta3, relicIds: [...kept, notOffered] } } }]), 'relic-not-offered');
    assert.equal(gauntletProtocolChainProblem(WEEK, [legs[0], legs[1], { ...legs[2], setup: { ...legs[2].setup, gauntletProtocol: { ...meta3, relicIds: [offer3[0], offer3[1]] } } }]), 'relic-mismatch');
    assert.equal(gauntletProtocolChainProblem(WEEK, [legs[0], legs[1], { ...legs[2], summary: { ...legs[2].summary, outcome: 'abandoned' } }]), 'run-not-finished');
  });
});
