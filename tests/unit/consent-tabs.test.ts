import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// Two tabs share one localStorage. This file plays the second tab: another tab's
// writes land straight in the store, sometimes before its storage event arrives.
const store = new Map<string, string>();
const tabs = new EventTarget();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: tabs });

const KEY = 'nvd-consent-v1';
const consent = await import('../../src/game/consent');
const stored = () => JSON.parse(store.get(KEY) ?? 'null');
/** Another tab writes, and its storage event has not reached this tab yet. */
const otherTabWrites = (value: object | null) => {
  if (value === null) store.delete(KEY);
  else store.set(KEY, JSON.stringify({ birthYear: 1990, birthMonth: 1, sell: 'unset', gpc: false, ts: 2, ...value }));
};
const storageEvent = (key: string | null) => tabs.dispatchEvent(Object.assign(new Event('storage'), { key }));

describe('consent follows the answer stored by any tab', () => {
  test('an under-13 answer from another tab closes every gate here before its event arrives', () => {
    consent.setAgeFromBirthDate(1990, 1);
    assert.equal(consent.canSubmitScore(), true);
    otherTabWrites({ ageBand: 'under13' });
    assert.equal(consent.canSubmitScore(), false, 'no sign-in or post on a stale adult answer');
    assert.equal(consent.canWriteAnalytics(), false);
    assert.equal(consent.ageBand(), 'under13');
  });

  test('an opt-out from another tab turns analytics off here', () => {
    otherTabWrites({ ageBand: 'adult', sell: 'ok' });
    assert.equal(consent.canWriteAnalytics(), true);
    otherTabWrites({ ageBand: 'adult', sell: 'optout' });
    assert.equal(consent.canWriteAnalytics(), false);
    assert.equal(consent.consentTier(), 'restricted');
  });

  test('an erase in another tab, which removes the key, leaves this tab unanswered', () => {
    otherTabWrites({ ageBand: 'adult', sell: 'ok' });
    assert.equal(consent.canSubmitScore(), true);
    otherTabWrites(null);
    assert.equal(consent.needsAgeGate(), true);
    assert.equal(consent.canSubmitScore(), false);
  });

  test('a save in a stale tab keeps the stricter answer another tab wrote', () => {
    otherTabWrites({ ageBand: 'adult', sell: 'ok' });
    assert.equal(consent.canSubmitScore(), true);
    otherTabWrites({ ageBand: 'under13', sell: 'ok' });
    consent.setSell('optout');
    assert.equal(stored().ageBand, 'under13', 'the opt-out must not write the stale adult answer back');
    assert.equal(stored().sell, 'optout');
    otherTabWrites({ ageBand: 'under13' });
    assert.equal(consent.setAgeFromBirthDate(1990, 1), 'under13', 'a stale age question cannot lift an under-13 answer');
    assert.equal(stored().ageBand, 'under13');
  });

  test('listeners hear a change made in another tab', async () => {
    otherTabWrites({ ageBand: 'adult', sell: 'ok' });
    consent.ageBand();
    await Promise.resolve();
    const heard: string[] = [];
    const stop = consent.onConsentChange((state) => heard.push(state.ageBand));
    otherTabWrites({ ageBand: 'under13' });
    storageEvent(KEY);
    assert.deepEqual(heard, ['under13']);
    otherTabWrites(null);
    storageEvent(null);
    assert.deepEqual(heard, ['under13', 'unknown'], 'a cleared store is a change too');
    // a gate that reads the new answer before the event arrives tells listeners once
    otherTabWrites({ ageBand: 'adult' });
    assert.equal(consent.canSubmitScore(), true);
    storageEvent(KEY);
    await Promise.resolve();
    assert.deepEqual(heard, ['under13', 'unknown', 'adult']);
    stop();
  });
});
