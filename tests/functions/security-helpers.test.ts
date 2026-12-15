import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  canonicalLeaderboardCash,
  feedbackTokenHash,
  newFeedbackToken,
  rateLimitOk,
  replayTokenHash,
  sanitizeFeedbackReceipts,
  VALID_MAP_IDS,
  type RateLimitStore,
} from '../../functions/src/securityHelpers.ts';
import { readFileSync } from 'node:fs';
import { ALL_MAPS } from '../../src/game/maps';

describe('feedback receipt helpers', () => {
  test('hashes tokens deterministically without exposing the token', () => {
    const token = 'abcdefghijklmnop';
    const hash = feedbackTokenHash(token);
    assert.equal(hash, feedbackTokenHash(token));
    assert.notEqual(hash, token);
    assert.match(hash, /^[a-f0-9]{64}$/);
    assert.equal(replayTokenHash(token), hash);
  });

  test('hashes replay claim tokens with the same hex contract', () => {
    const token = 'abcdefghijklmnop';
    const hash = replayTokenHash(token);
    assert.equal(hash, replayTokenHash(token));
    assert.notEqual(hash, token);
    assert.match(hash, /^[a-f0-9]{64}$/);
  });

  test('generates base64url receipt tokens with enough entropy', () => {
    const token = newFeedbackToken();
    assert.match(token, /^[A-Za-z0-9_-]{16,128}$/);
    assert.notEqual(token, newFeedbackToken());
  });

  test('sanitizes private reply receipts and drops malformed entries', () => {
    const rows = sanitizeFeedbackReceipts([
      { id: 'short', token: 'abcdefghijklmnop' },
      { id: 'feedback_123456', token: 'bad token' },
      { id: 'feedback_123456', token: 'abcdefghijklmnop' },
      { id: 'feedback_123456', token: 'duplicateignored' },
      { id: 'feedback_abcdef', token: 'ABCDEFGHIJKLMNOP' },
    ]);
    assert.deepEqual(rows, [
      { id: 'feedback_123456', token: 'abcdefghijklmnop' },
      { id: 'feedback_abcdef', token: 'ABCDEFGHIJKLMNOP' },
    ]);
  });
});

describe('leaderboard score helpers', () => {
  test('applies replay-recorded score multipliers only to freeplay cash', () => {
    assert.equal(canonicalLeaderboardCash(1000.8, false, 3), 1000);
    assert.equal(canonicalLeaderboardCash(1000, true, 2.5), 2500);
  });

  test('clamps malformed or extreme freeplay multipliers', () => {
    assert.equal(canonicalLeaderboardCash(1000, true, 0.2), 1000);
    assert.equal(canonicalLeaderboardCash(1000, true, 'bad'), 1000);
    assert.equal(canonicalLeaderboardCash(1000, true, 500), 100_000);
  });
});

describe('rateLimitOk', () => {
  test('fails closed when the backing transaction is unavailable', async () => {
    const store: RateLimitStore = {
      doc: (path) => ({ path }),
      runTransaction: async () => {
        throw new Error('firestore unavailable');
      },
    };
    await assert.rejects(
      () => rateLimitOk(store, 'feedback_w_test123'),
      (error: unknown) => typeof error === 'object'
        && error !== null
        && 'code' in error
        && error.code === 'unavailable'
        && error instanceof Error
        && error.message === 'rate-limit-unavailable',
    );
  });
});

describe('server map allowlists', () => {
  // Sectors 13-16 shipped in the client while both server allowlists still named 12
  // maps, so every score on them was rejected (changelog 2026-08-13).
  test('the callables and firestore.rules accept exactly the maps the game ships', () => {
    const gameMaps = ALL_MAPS.map((map) => map.id).sort();
    assert.deepEqual([...VALID_MAP_IDS].sort(), gameMaps);
    const rules = readFileSync('firestore.rules', 'utf8');
    const list = /function isValidMapId\(map\) \{\s*return map in \[([^\]]*)\]/.exec(rules)?.[1] ?? '';
    assert.deepEqual([...list.matchAll(/'([a-z]+)'/g)].map((m) => m[1]).sort(), gameMaps);
  });
});
