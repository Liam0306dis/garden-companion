import { page } from './page.js';

/**
 * The game can be served from a shell page that reopens its document (`document.open`, or a
 * `document.write` after load) once the companion has started. Reopening empties the document and
 * erases every event listener on it, on its nodes and on the window. So the window and document
 * listeners added while the companion starts up are recorded and put back after a reopen, and the
 * mounts that build the companion's page furniture run again in the new document.
 */

type Entry = [EventTarget, string, EventListenerOrEventListenerObject, boolean | AddEventListenerOptions | undefined];

const entries: Entry[] = [];
const mounts: Array<() => void> = [];
let recording = false;

const doc = page.document;
const proto = (page as unknown as { EventTarget: typeof EventTarget }).EventTarget.prototype;
const originalAdd = proto.addEventListener;
const originalRemove = proto.removeEventListener;

const isPageTarget = (target: unknown) => target === page || target === doc || target === window || target === document;

function runMounts(): void {
  for (const mount of mounts) {
    try { mount(); } catch (error) { console.warn('[garden-companion] remount failed', error); }
  }
}

function afterReopen(): void {
  for (const [target, type, listener, options] of entries) originalAdd.call(target, type, listener, options);
  originalAdd.call(doc, 'DOMContentLoaded', runMounts, { once: true });
}

/** Wraps a document method that can reopen it, telling a reopen by the root element being replaced. */
function watchReopen(name: 'open' | 'write' | 'writeln'): void {
  const original = doc[name] as (...args: unknown[]) => unknown;
  (doc as unknown as Record<string, unknown>)[name] = function(this: Document, ...args: unknown[]) {
    const root = doc.documentElement;
    const result = original.apply(this, args);
    if (doc.documentElement !== root) afterReopen();
    return result;
  };
}

/** Installed before anything else starts, so the start-up listeners can be recorded. */
export function installDocumentReopenGuard(): void {
  proto.addEventListener = function(this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
    if (recording && listener && isPageTarget(this)) entries.push([this, type, listener, options]);
    return originalAdd.call(this, type, listener, options);
  };
  proto.removeEventListener = function(this: EventTarget, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    const index = entries.findIndex(([target, t, l, o]) => target === this && t === type && l === listener
      && (typeof o === 'boolean' ? o : Boolean(o?.capture)) === capture);
    if (index >= 0) entries.splice(index, 1);
    return originalRemove.call(this, type, listener, options);
  };
  for (const name of ['open', 'write', 'writeln'] as const) watchReopen(name);
}

/** Runs `start` with the window and document listeners it adds recorded for a reopen. */
export function recordingListeners(start: () => void): void {
  recording = true;
  try { start(); } finally { recording = false; }
}

/** Runs `mount` once the document is parsed, and again in each document a reopen brings. */
export function onDocumentReady(mount: () => void): void {
  mounts.push(mount);
  // Not recorded: a mount runs again after a reopen and adds its own listeners then, so putting them
  // back as well would leave two of each.
  const wasRecording = recording;
  recording = false;
  try {
    if (document.readyState !== 'loading') mount();
    else document.addEventListener('DOMContentLoaded', mount, { once: true });
  } finally { recording = wasRecording; }
}
