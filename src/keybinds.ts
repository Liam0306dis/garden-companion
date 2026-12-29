import { config, feature, saveConfig } from './config.js';
import { activeTeamIds, applyPetTeam, teams } from './features/pet-teams.js';
import { currentWeather } from './features/weather-timer.js';
import { GAME_INTERFACES, openGameInterface, type GameInterface } from './game-atoms.js';
import { page } from './page.js';
import { panelActions } from './panel-actions.js';
import { comboFromEvent, comboLabel, overviewShortcut, setOverviewShortcut } from './key-combo.js';
import { toast } from './toast.js';
import { escapeHtml } from './utils.js';

/**
 * Every keyboard shortcut: capturing them, storing them, and the tab that lists them. A combo can
 * only belong to one action, so claiming one clears it from wherever it was.
 */
export const PLANNER_KEY = { id: 'layoutPlanner', label: 'Layout planner' };
export const CROP_CLEANSER_KEY = { id: 'cropCleanserHelper', label: 'Crop Cleanser Helper' };
export const FARM_MANAGER_KEY = { id: 'farmManager', label: 'Farm Manager' };
export const WEATHER_SHOP_KEY = { id: 'weatherShop', label: 'Weather shop' };

/**
 * The weather shop is whichever one the running weather spawned, so a single keybind maps the
 * current weather to its shop. Any weather not listed here (or none running) maps to nothing and the
 * key does nothing. Keys are the game's own weather ids (Frost shows in game as Snow).
 */
const WEATHER_SHOP_MODALS: Record<string, GameInterface> = {
  Frost: 'snowShop',
  Thunderstorm: 'thunderShop',
  Dawn: 'dawnShop',
  AmberMoon: 'amberShop',
  Rain: 'rainShop',
};

export const TEAM_CYCLE_KEYS = [
  { id: 'teamCycleNext', label: 'Next pet team', step: 1 },
  { id: 'teamCyclePrevious', label: 'Previous pet team', step: -1 },
] as const;

let activeCapture: (() => void) | null = null;

const TEXT_FIELDS = 'textarea,input:not([type=checkbox],[type=radio],[type=range],[type=color],[type=file])';

/**
 * The game reads movement and hotkeys from window in the bubble phase, so typing in one of our own
 * fields is stopped at the document. Key releases still pass, or a key held on the way into a field
 * would stay down in the game.
 */
function keepTypingOutOfGame(event: Event): void {
  const target = event.target as Element | null;
  if (target?.matches?.(TEXT_FIELDS) && target.closest('[id^="gc-"]')) event.stopPropagation();
}

export function initKeybinds(): void {
  installShortcutListener();
  for (const type of ['keydown', 'keypress']) document.addEventListener(type, keepTypingOutOfGame);
}

function refreshVisibleKeybindInputs(): void {
  document.querySelectorAll<HTMLInputElement>('#gc-panel [data-team-key]').forEach(field => {
    field.value = comboLabel(config.teamKeybinds[field.dataset.teamKey!]);
  });
  document.querySelectorAll<HTMLInputElement>('#gc-panel [data-interface-key]').forEach(field => {
    field.value = comboLabel(config.interfaceKeybinds[field.dataset.interfaceKey!]);
  });
  document.querySelectorAll<HTMLInputElement>('#gc-panel [data-overview-key]').forEach(field => {
    field.value = comboLabel(overviewShortcut());
  });
}
export function claimKeybind(owner: string, combo: string): void {
  const [kind, id = ''] = owner.split(':', 2);
  if (kind === 'team') delete config.teamKeybinds[id];
  if (kind === 'interface') delete config.interfaceKeybinds[id];
  let overviewShortcutChanged: string | null = null;
  if (owner === 'overview') {
    setOverviewShortcut('');
    overviewShortcutChanged = '';
  }

  if (combo) {
    for (const key of Object.keys(config.interfaceKeybinds)) {
      if (config.interfaceKeybinds[key] === combo) delete config.interfaceKeybinds[key];
    }
    for (const key of Object.keys(config.teamKeybinds)) {
      if (config.teamKeybinds[key] === combo) delete config.teamKeybinds[key];
    }
    if (owner !== 'overview' && overviewShortcut() === combo) {
      setOverviewShortcut('');
      overviewShortcutChanged = '';
    }
    if (kind === 'team') config.teamKeybinds[id] = combo;
    if (kind === 'interface') config.interfaceKeybinds[id] = combo;
    if (owner === 'overview') {
      setOverviewShortcut(combo);
      overviewShortcutChanged = combo;
    }
  }

  saveConfig();
  refreshVisibleKeybindInputs();
  if (overviewShortcutChanged !== null) page.__gardenCompanionOverviewShortcutChanged?.(overviewShortcutChanged);
}

export function isTyping() {
  const element = document.activeElement;
  return Boolean(element && (element.matches(`${TEXT_FIELDS},select`) || (element as HTMLElement).isContentEditable));
}

function installShortcutListener(): void {
  window.addEventListener('keydown', event => {
    if (isTyping() || event.repeat) return;
    const combo = comboFromEvent(event);
    if (config.interfaceKeybinds.companionPanel === combo) {
      event.preventDefault(); event.stopPropagation();
      panelActions.togglePanel();
      return;
    }
    if (config.interfaceKeybinds[CROP_CLEANSER_KEY.id] === combo) {
      event.preventDefault(); event.stopPropagation();
      page.__gardenCompanionToggleCropCleanser?.();
      return;
    }
    if (config.interfaceKeybinds[FARM_MANAGER_KEY.id] === combo) {
      event.preventDefault(); event.stopPropagation();
      page.__gardenCompanionToggleFarmManager?.();
      return;
    }
    const gameInterface = feature('interfaceShortcuts')
      ? GAME_INTERFACES.find(item => config.interfaceKeybinds[item.id] === combo)
      : undefined;
    if (gameInterface) {
      event.preventDefault(); event.stopPropagation();
      openGameInterface(gameInterface.id);
      return;
    }
    if (feature('interfaceShortcuts') && config.interfaceKeybinds[WEATHER_SHOP_KEY.id] === combo) {
      event.preventDefault(); event.stopPropagation();
      const shop = WEATHER_SHOP_MODALS[currentWeather()];
      if (shop) openGameInterface(shop);
      return;
    }
    if (config.interfaceKeybinds[PLANNER_KEY.id] === combo) {
      event.preventDefault(); event.stopPropagation();
      page.__gardenCompanionTogglePlanner?.();
      return;
    }
    const cycle = TEAM_CYCLE_KEYS.find(item => config.interfaceKeybinds[item.id] === combo);
    if (cycle) {
      event.preventDefault(); event.stopPropagation();
      cyclePetTeam(cycle.step);
      return;
    }
    const team = teams().find(item => config.teamKeybinds[item.id] === combo);
    if (!team) return;
    event.preventDefault(); event.stopPropagation();
    // Said first, so a send that fails straight away replaces it with the reason.
    toast(`Switching to ${team.name}.`, 'success');
    applyPetTeam(team.id);
  }, true);
}

let lastCycledTeamId: string | null = null;

/**
 * Teams are identified by which pets are out, so cycling cannot rely on that alone. Two teams with
 * the same pets are indistinguishable, and immediately after a swap the server has yet to apply,
 * the pets still describe the previous team. The team we last moved to therefore wins whenever it
 * is still a valid reading of the pets out, and stands in when they match no team at all.
 */
export function cyclePetTeam(step: number): void {
  const list = teams();
  if (!list.length) {
    toast('No saved pet teams to cycle.', 'error');
    return;
  }
  const active = activeTeamIds();
  const from = lastCycledTeamId && (active.includes(lastCycledTeamId) || !active.length)
    ? lastCycledTeamId
    : active[0] ?? lastCycledTeamId;
  const current = from ? list.findIndex(team => team.id === from) : -1;
  const next = list[(((current < 0 ? -step : current + step) % list.length) + list.length) % list.length];
  if (!next) return;
  lastCycledTeamId = next.id;
  toast(`Switching to ${next.name}.`, 'success');
  applyPetTeam(next.id);
}

export function renderKeybinds() {
  const shortcutRow = (label: string, attribute: string, value: string) => `<label class="gc-shortcut-row"><b>${escapeHtml(label)}</b><input readonly ${attribute} value="${escapeHtml(comboLabel(value))}" placeholder="Click, then press keys"></label>`;
  const interfaces = [
    shortcutRow('Garden Companion', 'data-interface-key="companionPanel"', config.interfaceKeybinds.companionPanel || ''),
    shortcutRow('Garden Overview', 'data-overview-key', overviewShortcut()),
    ...GAME_INTERFACES.flatMap(item => {
      const row = shortcutRow(item.label, `data-interface-key="${item.id}"`, config.interfaceKeybinds[item.id] || '');
      // The weather shop sits directly under the seed shop, one key for whichever weather is running.
      return item.id === 'seedShop'
        ? [row, shortcutRow(WEATHER_SHOP_KEY.label, `data-interface-key="${WEATHER_SHOP_KEY.id}"`, config.interfaceKeybinds[WEATHER_SHOP_KEY.id] || '')]
        : [row];
    }),
  ].join('');
  const teamCycling = TEAM_CYCLE_KEYS.map(item => shortcutRow(item.label, `data-interface-key="${item.id}"`, config.interfaceKeybinds[item.id] || '')).join('');
  const planner = shortcutRow(PLANNER_KEY.label, `data-interface-key="${PLANNER_KEY.id}"`, config.interfaceKeybinds[PLANNER_KEY.id] || '');
  const cropCleanser = shortcutRow(CROP_CLEANSER_KEY.label, `data-interface-key="${CROP_CLEANSER_KEY.id}"`, config.interfaceKeybinds[CROP_CLEANSER_KEY.id] || '');
  const farmManager = shortcutRow(FARM_MANAGER_KEY.label, `data-interface-key="${FARM_MANAGER_KEY.id}"`, config.interfaceKeybinds[FARM_MANAGER_KEY.id] || '');
  const teamRows = teams().map(team => shortcutRow(team.name, `data-team-key="${escapeHtml(team.id)}"`, config.teamKeybinds[team.id] || '')).join('');
  return `<p class="gc-note">Click a field, then press the keys you want. Press Escape while recording to clear it. A combination can only belong to one action, so reusing one releases it from the other.</p>
<section class="gc-card gc-shortcuts"><h3>Interfaces</h3><p>Open these from anywhere in a loaded room.</p><div class="gc-shortcut-grid">${interfaces}${planner}${cropCleanser}${farmManager}</div></section>
<section class="gc-card gc-shortcuts"><h3>Pet team cycling</h3><p>Step through your saved teams in order, wrapping at both ends.</p><div class="gc-shortcut-grid">${teamCycling}</div></section>
<section class="gc-card gc-shortcuts"><h3>Pet teams</h3><p>Activate a saved team directly.</p>${teamRows ? `<div class="gc-shortcut-grid">${teamRows}</div>` : '<p class="gc-empty">No saved teams yet.</p>'}</section>`;
}

export function beginKeybindCapture(input: HTMLInputElement, owner: string, prompt: string): void {
  activeCapture?.();
  input.value = prompt;
  const capture = (event: KeyboardEvent) => {
    if (['Control', 'Alt', 'Shift', 'Meta'].includes(event.key)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    cancel();
    claimKeybind(owner, event.key === 'Escape' ? '' : comboFromEvent(event));
    input.blur();
  };
  const cancel = () => {
    window.removeEventListener('keydown', capture, true);
    input.removeEventListener('blur', cancel);
    if (activeCapture === cancel) activeCapture = null;
    // Put the prompt text back to the stored combo, otherwise clicking a second box to start a new
    // capture leaves the first one stuck showing "Press keys...".
    refreshVisibleKeybindInputs();
  };
  activeCapture = cancel;
  window.addEventListener('keydown', capture, true);
  input.addEventListener('blur', cancel, { once: true });
}

/** Drops any in-progress capture, so a redraw cannot leave a listener attached to a dead input. */
export function cancelKeybindCapture(): void {
  activeCapture?.();
}

export function bindKeybindEvents(main: HTMLElement): void {
  main.querySelectorAll<HTMLInputElement>('[data-team-key]').forEach(input => {
    input.onclick = () => beginKeybindCapture(input, `team:${input.dataset.teamKey}`, 'Press keys... Esc clears');
  });
  main.querySelectorAll<HTMLInputElement>('[data-interface-key]').forEach(input => {
    input.onclick = () => beginKeybindCapture(input, `interface:${input.dataset.interfaceKey}`, 'Press keys... Esc clears');
  });
  main.querySelectorAll<HTMLInputElement>('[data-overview-key]').forEach(input => {
    input.onclick = () => beginKeybindCapture(input, 'overview', 'Press keys... Esc clears');
  });
}
