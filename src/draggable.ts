import { sharedValue } from './storage.js';

interface Point { left: number; top: number }

/**
 * Makes a fixed-position panel draggable and remembers where it was left. Buttons and fields inside
 * it keep working, and the panel is kept on screen so a saved position from a larger window cannot
 * strand it out of view. With a `handle` selector, only chrome inside a matching element starts a
 * drag - for windows whose bare edges are also a resize grip.
 */
export function makeDraggable(element: HTMLElement, storageKey: string, options: { handle?: string } = {}): void {
  /** Where the player left it, before any clamping, so it returns there once there is room again. */
  let wanted: Point | null = null;

  function place(point: Point): void {
    wanted = point;
    const rect = element.getBoundingClientRect();
    const left = Math.min(Math.max(0, point.left), Math.max(0, window.innerWidth - rect.width));
    const top = Math.min(Math.max(0, point.top), Math.max(0, window.innerHeight - rect.height));
    element.style.left = `${Math.round(left)}px`;
    element.style.top = `${Math.round(top)}px`;
    element.style.right = 'auto';
    element.style.bottom = 'auto';
  }

  const store = sharedValue<Point | null>(storageKey, null);
  const saved = store.load();
  if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) place(saved);
  else if (element.style.left) wanted = { left: parseFloat(element.style.left), top: parseFloat(element.style.top) };

  let dragging = false;
  let startX = 0, startY = 0, originLeft = 0, originTop = 0;

  element.addEventListener('pointerdown', event => {
    // Anything interactive keeps its own behaviour, so only bare chrome starts a drag.
    const target = event.target as HTMLElement;
    if (target.closest('button, input, select, textarea, a, [data-no-drag]')) return;
    if (options.handle && !target.closest(options.handle)) return;
    const rect = element.getBoundingClientRect();
    dragging = true;
    startX = event.clientX;
    startY = event.clientY;
    originLeft = rect.left;
    originTop = rect.top;
    element.dataset.dragging = 'true';
    try { element.setPointerCapture(event.pointerId); } catch {}
    event.preventDefault();
  });

  element.addEventListener('pointermove', event => {
    if (!dragging) return;
    place({ left: originLeft + event.clientX - startX, top: originTop + event.clientY - startY });
  });

  function stop(event: PointerEvent): void {
    if (!dragging) return;
    dragging = false;
    delete element.dataset.dragging;
    try { element.releasePointerCapture(event.pointerId); } catch {}
    const rect = element.getBoundingClientRect();
    wanted = { left: rect.left, top: rect.top };
    store.save(wanted);
  }

  element.addEventListener('pointerup', stop);
  element.addEventListener('pointercancel', stop);

  // A hidden element measures nothing, so it is left alone and put right when it is next shown,
  // which the observer reports as a change of size.
  const keepOnScreen = () => { if (wanted && !dragging && element.getClientRects().length) place(wanted); };
  window.addEventListener('resize', keepOnScreen);
  new ResizeObserver(keepOnScreen).observe(element);
}
