import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CALLSIGN_ADJECTIVES,
  CALLSIGN_COUNT,
  CALLSIGN_MAX_LENGTH,
  CALLSIGN_NOUNS,
  callsignAt,
  callsignForSeed,
  isGeneratedCallsign,
  randomCallsign,
} from '../../src/game/callsign';
import { shownCallsign, shownDifficultyName, shownKnownName, shownMapName } from '../../src/game/callsignDisplay';

// Public board names come from one shared vocabulary: the client generates them and the
// score callables replace anything else with a name derived from the player ID.

test('every callsign the vocabulary makes fits the limit and passes the check', () => {
  for (let i = 0; i < CALLSIGN_COUNT; i++) {
    const name = callsignAt(i);
    assert.ok(name.length <= CALLSIGN_MAX_LENGTH, name);
    assert.ok(isGeneratedCallsign(name), name);
  }
  assert.equal(new Set(Array.from({ length: CALLSIGN_COUNT }, (_, i) => callsignAt(i))).size, CALLSIGN_COUNT);
});

test('typed and near-miss names fail the check', () => {
  for (const name of ['', 'WARDEN', 'VERIFY QA', 'cobalt warden 27', 'COBALT WARDEN 7', 'COBALT WARDEN 069', 'COBALT  WARDEN 27',
    'COBALT WARDEN 27 ', 'COBALT WARDEN 69', 'COBALT WARDEN 88', 'RUDE WARDEN 27', 'COBALT RUDE 27', 'COBALT WARDEN 27\n']) {
    assert.equal(isGeneratedCallsign(name), false, JSON.stringify(name));
  }
  assert.equal(isGeneratedCallsign(42), false);
  assert.equal(isGeneratedCallsign(null), false);
  assert.ok(isGeneratedCallsign('COBALT WARDEN 27'));
});

test('a seed always maps to the same valid callsign, and random draws stay valid', () => {
  assert.equal(callsignForSeed('playeruid0001'), callsignForSeed('playeruid0001'));
  assert.notEqual(callsignForSeed('playeruid0001'), callsignForSeed('playeruid0002'));
  assert.ok(isGeneratedCallsign(callsignForSeed('')));
  assert.equal(randomCallsign(() => 0), callsignAt(0));
  assert.equal(randomCallsign(() => 0.999999999), callsignAt(CALLSIGN_COUNT - 1));
  assert.ok(isGeneratedCallsign(randomCallsign()));
  assert.equal(callsignAt(-1), callsignAt(CALLSIGN_COUNT - 1));
});

test('every build shows a generated stand-in for a stored name outside the vocabulary', () => {
  assert.equal(shownCallsign('Real Name Here', 'uid0001'), callsignForSeed('uid0001'));
  assert.equal(shownCallsign('COBALT WARDEN 27', 'uid0001'), 'COBALT WARDEN 27');
  assert.equal(shownCallsign('', 'uid0001'), callsignForSeed('uid0001'));
  assert.equal(shownCallsign(undefined, 'uid0001'), callsignForSeed('uid0001'));
  assert.equal(shownCallsign(undefined, ''), '???');
  assert.ok(isGeneratedCallsign(shownCallsign('Real Name Here', '')));
});

test('map and difficulty names come from the game, never from the doc', () => {
  assert.equal(shownMapName('orbital'), 'Orbital Relay');
  assert.equal(shownMapName('Typed Sector'), 'Unknown sector');
  assert.equal(shownDifficultyName('easy'), 'Recruit');
  assert.equal(shownDifficultyName(undefined), 'Unknown protocol');
  assert.equal(shownKnownName('Orbital Relay', 'map'), 'Orbital Relay');
  assert.equal(shownKnownName('Typed Sector', 'map'), 'Unknown sector');
  assert.equal(shownKnownName('Recruit', 'difficulty'), 'Recruit');
  assert.equal(shownKnownName('Orbital Relay', 'difficulty'), 'Unknown protocol');
});

test('the word lists hold plain upper-case words with no repeats', () => {
  for (const list of [CALLSIGN_ADJECTIVES, CALLSIGN_NOUNS]) {
    assert.equal(new Set(list).size, list.length);
    for (const word of list) assert.match(word, /^[A-Z]{3,8}$/);
  }
});
