import { gmStore } from './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';

const STORE_KEY = 'gardenCompanion.config.v1';

// Seeded before the config module loads, since it reads the saved settings once at import.
gmStore.set(STORE_KEY, {
  turtleTimer: false,
  silencedAbilities: ['CoinFinderI', 'HungerBoost'],
  shopAlerts: { 'seed:Carrot': true, 'seed:Beet': false, 'tool:Shovel': true, 'tool:WateringCan': true },
  petFoodChoices: { Worm: 'NotInItsDiet', Snail: 'ReplenishPotion', BrandNewPet: 'Anything' },
  protectedSpecies: { Carrot: true, Beet: false },
  harvestRules: {
    Carrot: { combos: [{ minSize: 90, mutations: ['Rainbow', 'Frozen'] }, { minSize: 90, mutations: ['Frozen', 'Rainbow'] }, { minSize: 80, mutations: ['Rainbow', 'Frozen'] }] },
    Beet: { combos: [] },
  },
});
const { config, DEFAULTS, feature, pruneStaleConfig, saveConfig } = await import('../src/config.js');

test('a saved turtleTimer=false carries forward to the split crop value switch', () => {
  assert.equal(config.turtleTimer, false);
  assert.equal(config.cropValues, false);
});

test('pruning drops what no longer applies and keeps what might', () => {
  pruneStaleConfig();
  assert.deepEqual(config.silencedAbilities, ['CoinFinderI'], 'untracked abilities are dropped');
  assert.deepEqual(Object.keys(config.shopAlerts).sort(), ['seed:Carrot', 'tool:WateringCan'], 'unticked alerts and unsellable tools are dropped');
  assert.deepEqual(config.petFoodChoices, { Snail: 'ReplenishPotion', BrandNewPet: 'Anything' }, 'potions and species newer than the build are kept');
  assert.deepEqual(config.protectedSpecies, { Carrot: true });
  assert.deepEqual(Object.keys(config.harvestRules), ['Carrot'], 'a rule with no combos is dropped');
  assert.deepEqual(config.harvestRules.Carrot.combos.map(combo => combo.minSize), [90, 80], 'a repeated combo is dropped, in any order');
  assert.deepEqual((gmStore.get(STORE_KEY) as typeof config).shopAlerts, config.shopAlerts, 'the pruned config is saved');
});

test('the live config never shares its lists with the defaults', () => {
  config.protectedMutations.push('Gold');
  config.teamKeybinds.someTeam = 'K';
  assert.deepEqual(DEFAULTS.protectedMutations, []);
  assert.deepEqual(DEFAULTS.teamKeybinds, {});
});

test('always-on features cannot be switched off', () => {
  config.overview = false;
  config.dragMove = false;
  assert.equal(feature('overview'), true);
  assert.equal(feature('dragMove'), false);
  saveConfig();
  assert.equal((gmStore.get(STORE_KEY) as typeof config).dragMove, false);
});

test('saving keeps what another tab changed since, setting by setting', () => {
  config.shopAlerts = { 'seed:Carrot': true, 'seed:Beet': true };
  config.petFood = true;
  saveConfig();
  // The other tab turned one alert off, another on, and a toggle off.
  gmStore.set(STORE_KEY, { ...structuredClone(gmStore.get(STORE_KEY) as object), petFood: false, shopAlerts: { 'seed:Beet': true, 'egg:DawnEgg': true } });
  config.shopAlerts['tool:WateringCan'] = true;
  config.turtleTimer = true;
  saveConfig();
  const saved = gmStore.get(STORE_KEY) as typeof config;
  assert.deepEqual(saved.shopAlerts, { 'seed:Beet': true, 'egg:DawnEgg': true, 'tool:WateringCan': true });
  assert.equal(saved.petFood, false);
  assert.equal(saved.turtleTimer, true);
  assert.equal(config.petFood, false, 'and this tab follows');
});

test('settings survive the stored copy being lost', () => {
  config.shopAlerts = { 'seed:Carrot': true };
  saveConfig();
  gmStore.delete(STORE_KEY);
  saveConfig();
  assert.deepEqual((gmStore.get(STORE_KEY) as typeof config).shopAlerts, { 'seed:Carrot': true });
});
