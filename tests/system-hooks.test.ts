import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareSystem, setSystemMethod, systemMethod } from '../src/system-hooks.js';

test('a method replaced after the engine has taken it is still the one that runs', () => {
  const calls: string[] = [];
  const system: Record<string, any> = { name: 'pet', draw(this: unknown) { calls.push(this === system ? 'game' : 'wrong this'); } };
  prepareSystem(system);
  const taken = system.draw;
  prepareSystem(system);

  const original = systemMethod(system, 'draw')!;
  setSystemMethod(system, 'draw', function(this: unknown) { calls.push('ours'); original.call(this); });
  taken.call(system);
  assert.deepEqual(calls, ['ours', 'game']);

  setSystemMethod(system, 'draw', original);
  taken.call(system);
  assert.deepEqual(calls, ['ours', 'game', 'game']);
  assert.equal(systemMethod(system, 'update'), undefined);
});
