import './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { makeDraggable } from '../src/draggable.js';
import { sharedValue } from '../src/storage.js';

test('a closed window keeps its place through a resize and is put back on screen when shown', () => {
  let onSize = () => {};
  globalThis.ResizeObserver = class { constructor(listener: () => void) { onSize = listener; } observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  const element = document.createElement('div');
  let shown = false;
  element.getBoundingClientRect = () => ({ left: 0, top: 0, width: shown ? 400 : 0, height: shown ? 300 : 0 }) as DOMRect;
  element.getClientRects = () => (shown ? [{}] : []) as unknown as DOMRectList;
  sharedValue('dragTest', null as { left: number; top: number } | null).save({ left: 1100, top: 200 });
  makeDraggable(element, 'dragTest');
  window.dispatchEvent(new Event('resize'));
  assert.equal(element.style.left, '1100px');
  shown = true;
  onSize();
  assert.equal(element.style.left, `${window.innerWidth - 400}px`);
  assert.equal(element.style.top, '200px');
});
