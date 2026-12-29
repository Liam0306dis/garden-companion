import type { CompanionConfig } from './types.js';
import { notifyStateChange } from './state.js';
import { ABILITY_CATALOG, EXCLUDED_TOOL_ALERTS, EXCLUDED_TRACKED_ABILITIES, PET_CATALOG, STORE_KEY } from './constants.js';
import { warn } from './diagnostics.js';
import { withoutRepeatedCombos } from './harvest-combos.js';

/** Features that cannot be turned off, so their toggles never appear in the panel. */
export const ALWAYS_ENABLED = new Set(['overview', 'petTeams', 'abilities', 'rooms', 'shopAlarms', 'interfaceShortcuts', 'abilitySilencer', 'lunarTimer']);

export const DEFAULTS: CompanionConfig = {
  overview: true,
  dragMove: true,
  keepPlanterPotSelected: false,
  petTeams: true,
  abilities: true,
  rooms: true,
  shopAlarms: true,
  turtleTimer: true,
  cropValues: true,
  petFood: true,
  produceLocks: false,
  petHungerAlarm: false,
  petAbilityAlarm: false,
  alarmList: false,
  instantHarvest: false,
  petSwapToss: false,
  autoStoreSeeds: false,
  autoStoreDecor: false,
  autoStoreTools: false,
  autoStoreIgnored: { Seed: [], Decor: [], Tool: [] },
  journalLogger: true,
  cropProtection: false,
  protectMaxSize: false,
  protectedMutations: [],
  protectedSpecies: {},
  harvestRules: {},
  interfaceShortcuts: true,
  backgroundMode: true,
  autoRefreshGameUpdates: true,
  lunarTimer: true,
  pumpkinImport: true,
  abilitySilencer: true,
  silencedAbilities: [],
  silenceLevelUps: false,
  trackedAbilities: [...ABILITY_CATALOG],
  shopAlerts: {},
  shopAlertsMuted: {},
  weatherAlerts: {},
  weatherAlertsMuted: {},
  sky: { weather: 'live', time: 'live', night: 100, nightColour: 100, glow: 100, nightTint: '', sunsetTint: '', sunriseTint: '', brightness: 100, contrast: 100, saturation: 100, warmth: 0, hue: 0 },
  alarmSound: { preset: 'classic', volume: 60, pitch: 0 },
  petFoodChoices: {},
  teamKeybinds: {},
  interfaceKeybinds: {},
};

/**
 * Carries a setting forward when one switch becomes two.
 *
 * Crop value and growth time used to share turtleTimer, so turning it off meant "keep the card
 * quiet". Splitting them let the new switch take its own default and put the value back on a card
 * someone had deliberately cleared, undoing a choice they had already made. Only an untouched new
 * switch is answered for; once it has been set either way it speaks for itself.
 */
function migrate(saved: Record<string, unknown>): Record<string, unknown> {
  if (saved.turtleTimer === false && saved.cropValues === undefined) return { ...saved, cropValues: false };
  return saved;
}

/**
 * A fresh copy of the defaults. A spread alone would share their arrays and maps with the live
 * config, so the first setting pushed into one of them would quietly rewrite the defaults too.
 */
function defaults(): CompanionConfig {
  return structuredClone(DEFAULTS);
}

function readConfig(): CompanionConfig {
  try {
    const saved = GM_getValue(STORE_KEY, {});
    return { ...defaults(), ...migrate((saved && typeof saved === 'object' ? saved : {}) as Record<string, unknown>) } as CompanionConfig;
  } catch {
    try { return { ...defaults(), ...migrate(JSON.parse(localStorage.getItem(STORE_KEY) || '{}')) } as CompanionConfig; }
    catch { return defaults(); }
  }
}

export const config = readConfig();
/** The settings as last read or saved here, to tell this tab's changes from another tab's. */
let synced = structuredClone(config);

const isMap = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

/** Keeps what this tab changed since `base` and takes the rest from `theirs`, setting by setting. */
function mergeChanges(mine: unknown, base: unknown, theirs: unknown): unknown {
  if (JSON.stringify(mine) === JSON.stringify(base)) return theirs;
  if (!isMap(mine) || !isMap(base) || !isMap(theirs)) return mine;
  return Object.fromEntries([...new Set([...Object.keys(theirs), ...Object.keys(mine)])]
    .map(key => [key, mergeChanges(mine[key], base[key], theirs[key])])
    .filter(([, value]) => value !== undefined));
}

/** Each tab holds its own copy, so what another tab saved since is taken in before writing over it. */
function takeOtherTabsChanges(): void {
  let saved: unknown;
  try { saved = GM_getValue(STORE_KEY, null); } catch { return; }
  // Nothing stored means storage was lost, not that every setting was cleared.
  if (!isMap(saved) || !Object.keys(saved).length) return;
  Object.assign(config, mergeChanges(config, synced, readConfig()));
}

export function saveConfig(): void {
  takeOtherTabsChanges();
  synced = structuredClone(config);
  // Anything that runs only while a setting is on hears it change here, rather than polling for it.
  notifyStateChange('config');
  try { GM_setValue(STORE_KEY, config); }
  catch {
    try { localStorage.setItem(STORE_KEY, JSON.stringify(config)); }
    catch (error) { warn('Settings could not be saved.', error); }
  }
}

export function feature(name: string): boolean {
  return ALWAYS_ENABLED.has(name) || config[name] !== false;
}

/**
 * Saved settings outlive the game: abilities stop being tracked, tools stop being sellable, and pet
 * diets change. Drop anything that no longer applies once, at load, so the rest of the panel can
 * trust what it reads.
 */
export function pruneStaleConfig(): void {
  const savedSilencedAbilities = Array.isArray(config.silencedAbilities) ? config.silencedAbilities : [];
  config.silencedAbilities = savedSilencedAbilities.filter(ability => !EXCLUDED_TRACKED_ABILITIES.has(ability));
  const savedShopAlerts = config.shopAlerts && typeof config.shopAlerts === 'object' ? config.shopAlerts : {};
  // Only armed alerts are kept: an unticked one reads the same as an absent one, and keeping them
  // grew the saved config by a row for every item ever toggled off.
  config.shopAlerts = Object.fromEntries(Object.entries(savedShopAlerts).filter(([key, on]) => {
    const [shop, itemId] = key.split(':');
    return on === true && (shop !== 'tool' || !EXCLUDED_TOOL_ALERTS.has(itemId));
  }));
  const savedFoodChoices = config.petFoodChoices && typeof config.petFoodChoices === 'object' ? config.petFoodChoices : {};
  // A pet the baked catalog has never heard of is passed over rather than dropped: this runs before
  // the game's own catalog is captured, so judging a species newer than our last build would clear
  // a choice the player had made on every load.
  //
  // The Hunger Potion is not a crop and belongs to no diet, so measuring it against one dropped it
  // from every pet on every load - the choice saved, and was gone by the time the panel next drew.
  // Named here rather than imported: the constant lives with the pet food panel, which reads this
  // module, and reaching back for it would close the loop.
  config.petFoodChoices = Object.fromEntries(Object.entries(savedFoodChoices)
    .filter(([species, crop]) => crop === 'ReplenishPotion'
      || !PET_CATALOG[species] || PET_CATALOG[species].diet?.includes(crop)));
  const savedProtectedSpecies = config.protectedSpecies && typeof config.protectedSpecies === 'object' ? config.protectedSpecies : {};
  // Only the protected ones are worth keeping: an unticked species reads the same as an absent one.
  // Membership of the catalog is deliberately not checked - this runs before the game's own catalog
  // has been captured, so a species newer than our last build would be unticked on every load, and
  // a species the game has dropped can never match a crop anyway.
  config.protectedSpecies = Object.fromEntries(Object.entries(savedProtectedSpecies).filter(([, on]) => on === true));
  const savedHarvestRules = config.harvestRules && typeof config.harvestRules === 'object' ? config.harvestRules : {};
  // A rule with no combos reads the same as no rule. Rules for unticked species are kept, so ticking
  // one again brings its combos back.
  // Repeats of a combo add nothing, and older versions let them be saved.
  let harvestRulesChanged = false;
  config.harvestRules = Object.fromEntries(Object.entries(savedHarvestRules)
    .filter(([, rule]) => Array.isArray(rule?.combos) && rule.combos.length > 0)
    .map(([species, rule]) => {
      const combos = withoutRepeatedCombos(rule.combos);
      if (combos.length === rule.combos.length) return [species, rule];
      harvestRulesChanged = true;
      return [species, { ...rule, combos }];
    }));
  if (config.silencedAbilities.length !== savedSilencedAbilities.length
    || Object.keys(config.shopAlerts).length !== Object.keys(savedShopAlerts).length
    || Object.keys(config.petFoodChoices).length !== Object.keys(savedFoodChoices).length
    || Object.keys(config.protectedSpecies).length !== Object.keys(savedProtectedSpecies).length
    || Object.keys(config.harvestRules).length !== Object.keys(savedHarvestRules).length
    || harvestRulesChanged) saveConfig();
}
