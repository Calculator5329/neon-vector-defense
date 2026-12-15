import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

// Cosmetics are bought with the Salvage saved in this browser, which every tab shares.
const store = new Map<string, string>([
  ['nvd-meta-v2', JSON.stringify({ salvage: 500, salvageLifetime: 500, seeded: true, cosmetics: [], cosmeticEquipped: {} })],
]);
Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, value); },
    removeItem: (key: string) => { store.delete(key); },
  },
});

const { meta } = await import('../../src/game/meta');
const saved = () => JSON.parse(store.get('nvd-meta-v2') ?? '{}');

describe('buying a cosmetic with local Salvage', () => {
  test('spends once and records ownership in the save', () => {
    assert.equal(meta.buyCosmetic('map-theme-ember', 350), 'owned');
    assert.equal(meta.buyCosmetic('map-theme-ember', 350), 'owned', 'a second call finds it owned');
    assert.equal(meta.salvage, 150);
    assert.equal(meta.owns('map-theme-ember'), true);
    assert.deepEqual([saved().salvage, saved().cosmetics], [150, ['map-theme-ember']]);
  });

  test('counts a spend another tab saved', () => {
    store.set('nvd-meta-v2', JSON.stringify({ ...saved(), salvage: 100 }));
    assert.equal(meta.buyCosmetic('palette-void', 150), 'short', 'this tab still shows 150, the save holds 100');
    assert.equal(meta.salvage, 100);
    assert.equal(meta.owns('palette-void'), false);
  });
});
