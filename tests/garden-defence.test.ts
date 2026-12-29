import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBoard, PLANT_BY_ID, STARTING_SUN } from '../src/features/garden-defence-rules.js';

const board = () => createBoard({ lanes: 5, columns: 9, random: () => .5 });

test('planting costs sun and starts the recharge', () => {
  const game = board();
  const cost = PLANT_BY_ID.get('Sunflower')!.cost;
  assert.notEqual(typeof game.place('Sunflower', 0, 0), 'string');
  assert.equal(game.sun, STARTING_SUN - cost);
  assert.ok(game.seedCharge(PLANT_BY_ID.get('Sunflower')!) > 0);
  assert.equal(typeof game.place('Sunflower', 0, 0), 'string', 'a taken tile is refused');
});

test('pests still waiting when the next wave starts come with it', () => {
  const game = board();
  game.endless = true;
  game.wave = 58;
  game.startWave();
  const waiting = [...game.queued];
  assert.ok(waiting.length > 0);
  game.startWave();
  assert.ok(waiting.every(entry => game.queued.includes(entry)));
  assert.equal(game.waveSize, game.queued.length);
  assert.equal(game.queued[0].def.id, 'stormwolf', 'the wolves still lead a flag wave');
});

test('a snared pest walks at the pace its plant sets, then recovers', () => {
  const game = board();
  game.wavesHeld = true;
  const pest = game.spawn(game.pests[0]?.def ?? { id: 'worm', name: 'Worm', species: 'Worm', hp: 1e6, speed: .2, bite: 100, size: .34, weight: 1, points: 1, from: 1, detail: '' }, 0, 8);
  const pace = () => { const from = pest.x; game.step(.05); return (from - pest.x) / .05; };
  const free = pace();
  pest.slow = .25;
  pest.slowUntil = game.time + 1;
  assert.ok(Math.abs(pace() - free * .25) < 1e-9);
  pest.slowUntil = 0;
  assert.ok(Math.abs(pace() - free) < 1e-9);
});
