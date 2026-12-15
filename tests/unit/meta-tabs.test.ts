import assert from 'node:assert/strict';
import { beforeEach, describe, test } from 'node:test';

// The Operations wallet is one save that every tab shares. This file plays one tab; the
// other tab's writes land straight in the store, and its storage event comes after.
const KEY = 'nvd-meta-v2';
const store = new Map<string, string>();
let storageBlocked = false;
const tabs = new EventTarget();
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (storageBlocked) throw new Error('QuotaExceededError');
      store.set(key, value);
    },
    removeItem: (key: string) => { store.delete(key); },
  },
});
Object.defineProperty(globalThis, 'window', { configurable: true, value: tabs });

const seed = { salvage: 500, salvageLifetime: 500, seeded: true, xp: 900, cosmetics: [], cosmeticEquipped: {} };
store.set(KEY, JSON.stringify(seed));
const { meta, onMetaChange } = await import('../../src/game/meta');
const saved = () => JSON.parse(store.get(KEY) ?? 'null');
const otherTabSaves = (patch: object) => store.set(KEY, JSON.stringify({ ...saved(), ...patch }));
const storageEvent = (key: string | null) => tabs.dispatchEvent(Object.assign(new Event('storage'), { key }));

beforeEach(() => {
  storageBlocked = false;
  store.set(KEY, JSON.stringify(seed));
  storageEvent(KEY);
});

describe('a second tab writing the same wallet', () => {
  test("an equip here keeps the other tab's purchase and balance", () => {
    otherTabSaves({ salvage: 150, cosmetics: ['palette-void'] });
    meta.equip('map-theme', 'standard');
    assert.equal(saved().salvage, 150, 'the old balance must not be written back');
    assert.deepEqual(saved().cosmetics, ['palette-void']);
    assert.equal(saved().cosmeticEquipped['map-theme'], 'standard');
  });

  test("an equip in the other tab survives this tab's buy", () => {
    otherTabSaves({ cosmeticEquipped: { accent: 'void' } });
    assert.equal(meta.buyCosmetic('map-theme-ember', 350), 'owned');
    assert.deepEqual(saved().cosmeticEquipped, { accent: 'void' });
    assert.equal(saved().salvage, 150);
  });

  test('a claimed reward here adds to what the other tab saved', () => {
    otherTabSaves({ xp: 2000, salvage: 40 });
    meta.markComebackSeen('2026-12-15');
    assert.deepEqual([saved().xp, saved().salvage, saved().comebackSeenFor], [2000, 40, '2026-12-15']);
  });

  test('the storage event refreshes what this tab shows', () => {
    let heard = 0;
    const stop = onMetaChange(() => { heard++; });
    otherTabSaves({ salvage: 999, cosmeticEquipped: { 'map-theme': 'ember' }, cosmetics: ['map-theme-ember'] });
    storageEvent(KEY);
    stop();
    assert.equal(heard, 1);
    assert.equal(meta.salvage, 999);
    assert.equal(meta.equippedMapTheme, 'ember');
    assert.equal(meta.owns('map-theme-ember'), true);
  });

  test('an erase in the other tab is not undone here', () => {
    assert.equal(meta.xp, 900);
    store.delete(KEY);
    storageEvent(KEY);
    assert.equal(meta.salvage, 0);
    assert.equal(meta.xp, 0, 'the erased rank must not be re-derived from this tab');
    meta.equip('accent', 'standard');
    assert.deepEqual([saved().salvage, saved().xp, saved().cosmetics], [0, 0, []]);
  });
});

describe('a purchase this browser cannot save', () => {
  test('is rolled back and reported', () => {
    storageBlocked = true;
    assert.equal(meta.buyCosmetic('palette-void', 150), 'unsaved');
    assert.equal(meta.salvage, 500, 'the Salvage is back');
    assert.equal(meta.owns('palette-void'), false);
    storageBlocked = false;
    assert.equal(meta.buyCosmetic('palette-void', 150), 'owned', 'it can be bought once storage works');
    assert.equal(saved().salvage, 350);
  });
});
