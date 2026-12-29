import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { abilityEffectText } from '../src/ability-effect.js';
import { ABILITY_DETAILS, plantName } from '../src/constants.js';
import { humanize } from '../src/utils.js';

test('every ability says what it does rather than when it triggers', () => {
  for (const [id, details] of Object.entries(ABILITY_DETAILS)) {
    const text = abilityEffectText(id, 100, details.trigger, details.baseParameters);
    assert.notEqual(text, humanize(details.trigger || 'Effect details unavailable'), id);
  }
  assert.equal(abilityEffectText('DustBoost', 50, 'sellPet', ABILITY_DETAILS.DustBoost.baseParameters), 'Magic Dust bonus: +10% per proc');
  assert.ok(abilityEffectText('Thunderbloom', 100, undefined, undefined).includes(plantName('ThunderCelestialShroomPlant')));
});
