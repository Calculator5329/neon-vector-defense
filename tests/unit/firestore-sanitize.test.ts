import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { Timestamp, serverTimestamp } from 'firebase/firestore';
import { sanitizeFirestoreData } from '../../src/game/firestoreSanitize';

describe('sanitizeFirestoreData', () => {
  test('keeps Firestore value types intact while dropping undefined fields', () => {
    const expiresAt = Timestamp.fromMillis(4_102_444_800_000);
    const sentinel = serverTimestamp();
    const clean = sanitizeFirestoreData({ expiresAt, createdAt: sentinel, nested: { at: expiresAt, gone: undefined } });
    assert.ok(clean.expiresAt instanceof Timestamp, 'a Timestamp must stay a Timestamp');
    assert.equal(clean.expiresAt.toMillis(), 4_102_444_800_000);
    assert.equal(clean.createdAt, sentinel, 'a field-value sentinel must pass through unchanged');
    assert.ok(clean.nested.at instanceof Timestamp);
    assert.equal('gone' in clean.nested, false);
  });
});
