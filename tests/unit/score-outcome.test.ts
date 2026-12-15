import assert from 'node:assert/strict';
import test from 'node:test';
import { outcomeNotice, scoreOutcome, thrownOutcome } from '../../src/game/scoreOutcome';

// The score callables answer accepted, held (stored, not ranked) or rejected; the
// client adds "unreachable" for a call that never got an answer. Only an unreachable
// server or a rate limit offers RETRY, since re-sending a held or rejected run
// gets the same answer.

test('a server answer maps to accepted, held or rejected', () => {
  assert.deepEqual(scoreOutcome({ accepted: true, claimed: { cash: 1, kills: 1, wave: 1 } }), { kind: 'accepted' });
  assert.deepEqual(scoreOutcome({ accepted: false, reason: 'replay-unverifiable', held: true, detail: 'outdated-client' }), { kind: 'held', detail: 'outdated-client' });
  assert.deepEqual(scoreOutcome({ accepted: false, reason: 'replay-divergent', held: true }), { kind: 'held' });
  assert.deepEqual(scoreOutcome({ accepted: false, reason: 'rate-limited' }), { kind: 'rejected', reason: 'rate-limited' });
  assert.deepEqual(scoreOutcome({ accepted: false, reason: 'leg-2-unverifiable', detail: 'outdated-client' }), { kind: 'rejected', reason: 'leg-2-unverifiable', detail: 'outdated-client' });
  assert.deepEqual(scoreOutcome({ accepted: false, held: true, detail: 'not-a-detail' }), { kind: 'held' });
  assert.deepEqual(scoreOutcome(null), { kind: 'unreachable' });
  assert.deepEqual(scoreOutcome({ accepted: false }), { kind: 'unreachable' });
});

test('held and rejected runs explain themselves and offer no retry', () => {
  assert.equal(outcomeNotice({ kind: 'accepted' }), null);
  assert.deepEqual(outcomeNotice({ kind: 'held', detail: 'outdated-client' }), { text: 'Recorded on an older version. Reload to post your next run.', retry: false });
  assert.deepEqual(outcomeNotice({ kind: 'held', detail: 'verify-timeout' }), { text: 'Too long to verify, held for review.', retry: false });
  assert.deepEqual(outcomeNotice({ kind: 'held', detail: 'replay-incomplete' }), { text: 'Could not verify this run.', retry: false });
  assert.deepEqual(outcomeNotice({ kind: 'held' }), { text: 'Could not verify this run.', retry: false });
  assert.deepEqual(outcomeNotice({ kind: 'rejected', reason: 'leg-1-unverifiable', detail: 'outdated-client' }), { text: 'Recorded on an older version. Reload to post your next run.', retry: false });
  assert.deepEqual(outcomeNotice({ kind: 'rejected', reason: 'bank-mismatch' }), { text: 'Could not verify this run.', retry: false });
});

test('only an unreachable server or a rate limit offers retry', () => {
  assert.equal(outcomeNotice({ kind: 'unreachable' })?.retry, true);
  assert.equal(outcomeNotice({ kind: 'rejected', reason: 'rate-limited' })?.retry, true);
});

test('a call refused because every instance is busy lands on RETRY, not "could not verify"', () => {
  // The callable SDK throws code functions/resource-exhausted for an HTTP 429 (maxInstances reached).
  const busy = thrownOutcome({ code: 'functions/resource-exhausted', message: 'resource-exhausted' });
  assert.deepEqual(busy, { kind: 'unreachable', busy: true });
  assert.deepEqual(outcomeNotice(busy), { text: 'The leaderboard server is busy. Try again in a minute.', retry: true });
  assert.deepEqual(thrownOutcome(new Error('network down')), { kind: 'unreachable' });
  assert.deepEqual(thrownOutcome({ code: 'functions/internal' }), { kind: 'unreachable' });
});

test('a refusal no retry can change, such as an ended challenge or a bad request, offers no RETRY', () => {
  // The callable SDK throws the server's HttpsError code with a functions/ prefix and its message.
  const ended = thrownOutcome({ code: 'functions/failed-precondition', message: 'stale-daily' });
  assert.deepEqual(ended, { kind: 'rejected', reason: 'stale-daily' });
  assert.deepEqual(outcomeNotice(ended), { text: 'This challenge has ended, so the score cannot be posted.', retry: false });
  const bad = thrownOutcome({ code: 'functions/invalid-argument', message: 'bad-entry' });
  assert.deepEqual(bad, { kind: 'rejected', reason: 'bad-entry' });
  assert.deepEqual(outcomeNotice(bad), { text: 'Could not verify this run.', retry: false });
  assert.deepEqual(thrownOutcome({ code: 'invalid-argument' }), { kind: 'rejected', reason: 'invalid-argument' });
  // A Protocol leg that took too long to verify keeps the text it gives today.
  assert.deepEqual(outcomeNotice(scoreOutcome({ accepted: false, reason: 'leg-2-unverifiable', detail: 'verify-timeout' })), { text: 'Could not verify this run.', retry: false });
});
