import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { catchRewards, createFight, FISH, fishingLevel, pickFish, RARITIES } from '../src/features/fishing-rules.js';

test('every weather and roll picks a real fish', () => {
  for (const weather of [null, 'Rain', 'Frost', 'Dawn']) {
    for (const roll of [0, .25, .5, .75, .999999]) assert.ok(FISH.includes(pickFish(weather, undefined, () => roll)));
  }
});

test('a fight nobody plays is lost', () => {
  const fight = createFight(FISH[0], undefined, () => .5);
  let result = null;
  for (let step = 0; step < 60 * 60 && !result; step++) result = fight.step(1 / 60, false);
  assert.ok(result === 'escaped' || result === 'timeout');
});

test('a heavier catch is never worth less, and levels never fall as xp grows', () => {
  for (const fish of FISH) {
    assert.ok(RARITIES[fish.rarity]);
    assert.ok(catchRewards(fish, fish.max).coins >= catchRewards(fish, fish.min).coins, fish.id);
  }
  let last = 0;
  for (let xp = 0; xp < 100_000; xp += 997) {
    const { level } = fishingLevel(xp);
    assert.ok(level >= last);
    last = level;
  }
});
