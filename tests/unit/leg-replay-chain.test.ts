import assert from 'node:assert/strict';
import test from 'node:test';
import { LegReplayChain } from '../../src/game-ui/legReplayChain';
import type { RunUploadBundle } from '../../src/game/runTelemetry';

// Gauntlet Protocol leg uploads, one chain per Protocol run. RESTART PROTOCOL starts a
// new chain while the old run's uploads are still under way.

const leg = (runId: string) => ({ run: { runId } }) as unknown as RunUploadBundle;

test('an upload scheduled before RESTART PROTOCOL stays with its own run', async () => {
  const sent: string[] = [];
  let releaseFirst = () => {};
  const held = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const upload = async (bundle: RunUploadBundle) => {
    sent.push(bundle.run.runId);
    if (bundle.run.runId === 'old-leg-1') await held;
    return { ok: true };
  };
  const old = new LegReplayChain(upload);
  old.queue.push(leg('old-leg-1'));
  const oldFirst = old.post();
  old.queue.push(leg('old-leg-2'));
  const oldSecond = old.post(); // scheduled behind the held upload

  // RESTART PROTOCOL: the new run's legs upload at once, not behind the old run's.
  const restarted = new LegReplayChain(upload);
  restarted.queue.push(leg('new-leg-1'));
  assert.equal(await restarted.post(), true);
  assert.deepEqual(sent, ['old-leg-1', 'new-leg-1']);

  releaseFirst();
  assert.deepEqual(await Promise.all([oldFirst, oldSecond]), [true, true]);
  assert.deepEqual(sent, ['old-leg-1', 'new-leg-1', 'old-leg-2'], 'each run sends only its own legs');
  assert.equal(restarted.queue.length, 0);
});

test('a failed upload keeps that leg and the rest queued for the retry', async () => {
  let fail = true;
  const chain = new LegReplayChain(async () => ({ ok: !fail }));
  chain.queue.push(leg('leg-1'), leg('leg-2'));
  assert.equal(await chain.post(), false);
  assert.equal(chain.queue.length, 2);
  fail = false;
  assert.equal(await chain.post(), true);
  assert.equal(chain.queue.length, 0);
});

test('an upload that throws counts as failed, and the retry still sends the leg', async () => {
  let fail = true;
  const chain = new LegReplayChain(async () => {
    if (fail) throw new Error('the SDK did not load');
    return { ok: true };
  });
  chain.queue.push(leg('leg-1'));
  assert.equal(await chain.post(), false);
  assert.equal(chain.queue.length, 1);
  fail = false;
  assert.equal(await chain.post(), true);
  assert.equal(chain.queue.length, 0);
});

test('an upload that throws before it returns a promise counts as failed too', async () => {
  const chain = new LegReplayChain(() => { throw new Error('no bundle'); });
  chain.queue.push(leg('leg-1'));
  assert.equal(await chain.post(), false);
  assert.equal(chain.queue.length, 1);
});
