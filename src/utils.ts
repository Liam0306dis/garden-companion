/** Small formatting and storage helpers shared across the panel and its features. */

/**
 * The installed script version, straight from the userscript manager. Everything that reports a
 * version reads it from here, so the panel header, the update check and the shared state cannot
 * disagree about which build is running.
 */
export function scriptVersion(): string {
  try { return GM_info.script.version || '0.0.0'; } catch { return '0.0.0'; }
}

const HTML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' };

export function escapeHtml(value: unknown): string {
  return String(value ?? '').replace(/[&<>'"]/g, char => HTML_ESCAPES[char] ?? char);
}

/**
 * Ids whose split-on-capitals name is not what the thing is actually called. Kept here because
 * every display path funnels through humanize, so an override applies everywhere at once.
 *
 * Plant names now come from the catalog first, so these are the fallback for before it loads, plus
 * the two the game words for its own card: it calls them Dawnbinder Bulb and Moonbinder Bulb, which
 * is a mouthful in a list of plants.
 */
export const NAME_OVERRIDES: Record<string, string> = {
  ThunderCelestialShroomPlant: 'Stormcap',
  ThunderCelestial: 'Thunderpeel',
  MoonCelestial: 'Moonbinder',
  DawnCelestial: 'Dawnbinder',
  ReplenishPotion: 'Hunger Potion',
};

export function humanize(value: unknown): string {
  const id = String(value || '');
  return NAME_OVERRIDES[id]
    // Splitting on case already separates a tier numeral (BoostII is Boost II); a second pass for
    // numerals split the numeral itself, which is how Boost II came out as Boost I I.
    ?? id.replace(/_NEW$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2');
}

/**
 * Number grouping is pinned rather than left to the browser: a player on an Indian locale sees
 * 13,200,193 written 1,32,00,193, which reads as a corrupted value next to every screenshot and
 * wiki page. Every number the companion prints goes through here.
 */
export const NUMBER_LOCALE = 'en-US';

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  return hours ? `${hours}h ${String(minutes).padStart(2, '0')}m` : `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}

export function loadLocal<T>(key: string, fallback: T): T {
  try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback; }
  catch { return fallback; }
}

export function saveLocal(key: string, value: unknown): void {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

/** Reports whether the write landed, so callers can shed data and retry when the quota is full. */
export function saveLocalOrFail(key: string, value: unknown): boolean {
  try { localStorage.setItem(key, JSON.stringify(value)); return true; }
  catch { return false; }
}

/**
 * Polls until the condition gives something truthy, or the time runs out. Resolves with that value,
 * or null on a timeout; a throw counts as not yet.
 */
export function waitFor<T>(condition: () => T, timeoutMs: number, intervalMs = 100): Promise<T | null> {
  const started = performance.now();
  return new Promise(resolve => {
    const poll = setInterval(() => {
      let value: T | null = null;
      try { value = condition(); } catch { value = null; }
      if (value || performance.now() - started >= timeoutMs) {
        clearInterval(poll);
        resolve(value || null);
      }
    }, intervalMs);
  });
}

const isPressKey = (event: KeyboardEvent): boolean => event.key === 'Enter' || event.key === ' ';

/** Lets Enter and Space click the `role="button"` rows inside an element, as they would a real button. */
export function clickRowsByKey(root: HTMLElement): void {
  root.addEventListener('keydown', event => {
    const row = event.target as HTMLElement;
    if (!isPressKey(event) || row.getAttribute('role') !== 'button') return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) row.click();
  });
}

/** Holding Enter or Space on a press-and-hold button, for `start` and `cancel` bound to a pointer. */
export function holdByKey(button: HTMLElement, start: () => void, cancel: () => void): void {
  button.addEventListener('keydown', event => {
    if (!isPressKey(event)) return;
    event.preventDefault();
    event.stopPropagation();
    if (!event.repeat) start();
  });
  button.addEventListener('keyup', cancel);
  button.addEventListener('blur', cancel);
}
