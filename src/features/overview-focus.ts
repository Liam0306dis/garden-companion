import type { CompanionPage, PlantSlot } from '../types.js';
import { slotIsMaxSize } from '../crop-size.js';
import { createTicker } from '../ticker.js';
import { quinoaEngine } from '../quinoa-engine.js';
import type { OverviewRuntimeState } from './garden-overview.js';
import { serverNow } from '../server-clock.js';
import { freeName, sharedValue } from '../storage.js';

/**
 * Plant focus for the Garden Overview: fading the plants and crops that do not match the chosen
 * species and mutations, and the saved focus settings and presets behind it.
 */

const FOCUS_KEY = 'gardenCompanion.overviewFocus.v1';
const FOCUS_PRESETS_KEY = 'gardenCompanion.overviewFocusPresets.v1';

export interface FocusConfig {
  enabled: boolean;
  scope: string;
  mutations: string[];
  mutationRule: 'all' | 'any' | 'none';
  maxSize: boolean;
  mode: 'highlight' | 'hide';
  opacity: number;
}

export function focusDefaults(): FocusConfig {
  return { enabled: false, scope: 'tracked', mutations: [], mutationRule: 'all', maxSize: false, mode: 'highlight', opacity: .2 };
}

const focusStore = sharedValue<Record<string, any>>(FOCUS_KEY, {});

export function loadFocus(): FocusConfig {
  try {
    // `invert` was the old name for hide mode; migrate it so existing setups keep behaving the same.
    const stored = focusStore.load();
    const migrating = stored.mode === undefined && Boolean(stored.invert);
    const config = { ...focusDefaults(), ...stored, mode: stored.mode ?? (stored.invert ? 'hide' : 'highlight') } as FocusConfig & { invert?: boolean };
    // An inverted setup with nothing selected used to mean "fade the unmutated crops". Under the
    // current matcher no conditions means no filter, so carrying it straight over to hide would dim
    // the entire garden on first load. Only the migration is clamped: choosing Faded out with no
    // conditions afterwards is a deliberate way to dim one species.
    if (migrating && !config.mutations.length && !config.maxSize) config.mode = 'highlight';
    delete config.invert;
    return config;
  } catch { return focusDefaults(); }
}

export function saveFocus(config: FocusConfig): void {
  focusStore.save(config);
}

/** Everything but `enabled`: loading a preset changes what focus looks for, not whether it is on. */
export type FocusPresetConfig = Omit<FocusConfig, 'enabled'>;
export interface FocusPreset { name: string; config: FocusPresetConfig }

export const PRESET_NAME_LIMIT = 28;
export const PRESET_LIMIT = 24;

export function presetConfigOf(config: FocusConfig): FocusPresetConfig {
  const { enabled, ...rest } = config;
  void enabled;
  return { ...rest, mutations: [...rest.mutations] };
}

/** A stored preset's name as the loader reads it, or '' for an entry that has none. */
function presetName(entry: unknown): string {
  const name = (entry as { name?: unknown } | null)?.name;
  return typeof name === 'string' ? name.trim().slice(0, PRESET_NAME_LIMIT) : '';
}

/**
 * Presets made on two sites are all kept. One whose name is already taken by a different setup is
 * kept under a numbered name rather than dropped; the same setup under the same name is kept once.
 */
function mergePresets(saved: unknown[], incoming: unknown[]): unknown[] {
  if (!Array.isArray(saved)) return incoming;
  if (!Array.isArray(incoming)) return saved;
  const merged = [...saved];
  const named = (name: string) => merged.find(entry => presetName(entry) === name);
  for (const entry of incoming) {
    const name = presetName(entry);
    if (!name) continue;
    const existing = named(name);
    if (!existing) merged.push(entry);
    else if (JSON.stringify((existing as { config?: unknown }).config) !== JSON.stringify((entry as { config?: unknown }).config)) {
      merged.push({ ...(entry as object), name: freeName(name, candidate => Boolean(named(candidate)), PRESET_NAME_LIMIT) });
    }
  }
  return merged;
}

const presetsStore = sharedValue<unknown[]>(FOCUS_PRESETS_KEY, [], { merge: mergePresets });

/**
 * Rebuilt field by field rather than trusted wholesale: these come back from storage, where a half
 * written entry or an older shape would otherwise flow straight into the matcher.
 *
 * Not cut to PRESET_LIMIT: that is enforced when one is saved, and presets merged in from two sites
 * can pass it, which should stop new ones being added rather than lose some of these.
 */
export function loadFocusPresets(): FocusPreset[] {
  try {
    const stored = presetsStore.load();
    if (!Array.isArray(stored)) return [];
    const seen = new Set<string>();
    return stored.flatMap((entry: unknown) => {
      const row = entry as { name?: unknown; config?: Partial<FocusConfig> } | null;
      const name = typeof row?.name === 'string' ? row.name.trim().slice(0, PRESET_NAME_LIMIT) : '';
      if (!name || seen.has(name)) return [];
      seen.add(name);
      return [{ name, config: presetConfigOf({ ...focusDefaults(), ...(row?.config ?? {}) }) }];
    });
  } catch { return []; }
}

export function saveFocusPresets(presets: readonly FocusPreset[]): void {
  presetsStore.save([...presets]);
}

export function installPlantFocus(
  page: CompanionPage,
  runtime: () => OverviewRuntimeState & { slotIndex?: number | null },
  selectedSpecies: () => Set<string> | null,
  focusConfig: () => FocusConfig,
  ignorePreserved: () => boolean,
): () => void {
  let tileSystem: any = null;
  // Build 1446 renamed the tile system from tileObject to gardenObject; either is taken.
  const TILE_SYSTEM_NAMES = new Set(['tileObject', 'gardenObject']);
  const originalAlpha = new WeakMap<object, number>();
  const desiredAlpha = new WeakMap<object, number>();
  const managed = new Set<any>();
  /** Plant containers faded as a whole, with the opacity they were faded to. */
  const wholeFaded = new WeakMap<object, number>();

  function restore(display: any): void {
    if (!display || !originalAlpha.has(display)) return;
    if (!display.destroyed) display.alpha = originalAlpha.get(display);
    originalAlpha.delete(display);
    desiredAlpha.delete(display);
    managed.delete(display);
    wholeFaded.delete(display);
  }

  function restoreAll(): void {
    [...managed].forEach(restore);
  }

  function fade(display: any, opacity: number, seen?: Set<any>): void {
    if (!display) return;
    if (!originalAlpha.has(display)) originalAlpha.set(display, Number.isFinite(display.alpha) ? display.alpha : 1);
    managed.add(display);
    const alpha = (originalAlpha.get(display) ?? 1) * opacity;
    desiredAlpha.set(display, alpha);
    display.alpha = alpha;
    seen?.add(display);
  }

  function enforce(display: any): void {
    if (!display || !managed.has(display)) return;
    if (display.destroyed) {
      originalAlpha.delete(display);
      desiredAlpha.delete(display);
      managed.delete(display);
      return;
    }
    const alpha = desiredAlpha.get(display);
    if (Number.isFinite(alpha) && display.alpha !== alpha) display.alpha = alpha;
  }

  function cropContainer(crop: any): any {
    return crop?.cropVisual?.container || crop?.container || null;
  }

  function within(node: any, ancestor: any): boolean {
    for (let parent = node?.parent; parent; parent = parent.parent) if (parent === ancestor) return true;
    return false;
  }

  /** A crop's mark on the ground, which the game usually mounts on the plant's ground layer rather than the crop. */
  function cropDecal(crop: any): any {
    return crop?.cropVisual?.groundDecalContainer || null;
  }

  /** The plant's pieces drawn flat on the ground (marks, coverage, crop decals), kept apart from its body. */
  function groundParts(plantVisual: any): any[] {
    return Object.values(plantVisual?.groundParts ?? {}).filter(Boolean);
  }

  /** Every display that belongs to a plant, for following draws that may have moved one of them. */
  function plantDisplays(plantVisual: any): any[] {
    const crops = plantVisual?.getCropVisuals?.() || [];
    return [plantVisual?.container, ...groundParts(plantVisual), ...crops.flatMap((crop: any) => [cropContainer(crop), cropDecal(crop)])];
  }

  /**
   * Fades a whole plant. Pieces inside a faded container take its alpha already, so fading them too
   * would square it; anything the game keeps elsewhere is faded on its own. That covers the plant's
   * ground layer and, on patch plants (clover and the like), the back row of crops, which the game
   * moves into a layer behind the plant while the player is off the tile - both stayed fully bright
   * on a faded plant.
   */
  function fadeWholePlant(plantVisual: any, opacity: number, seen?: Set<any>): void {
    const roots = [plantVisual?.container, ...groundParts(plantVisual)].filter(Boolean);
    const insideRoot = (display: any) => roots.some(root => root !== display && within(display, root));
    roots.forEach(root => {
      if (insideRoot(root)) restore(root);
      else fade(root, opacity, seen);
    });
    if (plantVisual?.container) wholeFaded.set(plantVisual.container, opacity);
    const crops = plantVisual?.getCropVisuals?.() || [];
    crops.forEach((crop: any) => {
      const container = cropContainer(crop);
      const decal = cropDecal(crop);
      if (container) {
        if (insideRoot(container)) restore(container);
        else fade(container, opacity, seen);
      }
      // A decal the crop carries follows the crop, whichever way the crop itself went.
      if (decal) {
        if (within(decal, container) || insideRoot(decal)) restore(decal);
        else fade(decal, opacity, seen);
      }
    });
  }

  /** Fades one crop of a plant left at full strength, with its ground mark unless the crop carries it. */
  function fadeCrop(crop: any, opacity: number, seen: Set<any>): void {
    const container = cropContainer(crop);
    const decal = cropDecal(crop);
    fade(container, opacity, seen);
    if (decal && !within(decal, container)) fade(decal, opacity, seen);
    else restore(decal);
  }

  function restoreCrop(crop: any): void {
    restore(cropContainer(crop));
    restore(cropDecal(crop));
  }

  function armView(view: any): void {
    if (!view || typeof view.draw !== 'function' || view.__gardenCompanionFocusDrawWrapped) return;
    const originalDraw = view.draw;
    view.__gardenCompanionFocusDrawWrapped = true;
    view.draw = function(...args: any[]) {
      const result = originalDraw.apply(this, args);
      // The wrap stays on after focus is turned off; with nothing faded there is nothing to hold.
      if (!managed.size) return result;
      const plantVisual = view.childView?.plantVisual;
      const plantContainer = plantVisual?.container;
      // A draw can move back crops in or out of the plant's container, so a whole-faded plant has
      // its pieces placed again rather than held at alphas chosen for where they used to be.
      const opacity = plantContainer && managed.has(plantContainer) && !plantContainer.destroyed ? wholeFaded.get(plantContainer) : undefined;
      if (opacity !== undefined) fadeWholePlant(plantVisual, opacity);
      else plantDisplays(plantVisual).forEach(enforce);
      return result;
    };
  }

  function matches(tile: any, slot: PlantSlot, config: FocusConfig): boolean {
    if (ignorePreserved() && slot.preserved) return false;
    const selected = selectedSpecies();
    // Rare variants live on the slot, so a Purple Daisy inside a Daisy patch is matched by its own
    // name rather than the patch it grew in.
    const slotSpecies = slot.species ?? tile.species;
    const scopeMatches = config.scope === 'all' || config.scope === 'tracked' && (!selected || selected.has(slotSpecies)) || config.scope === slotSpecies;
    const mutations = slot.mutations || [];
    const conditions = config.mutations.map(name => mutations.includes(name));
    if (config.maxSize) conditions.push(slotIsMaxSize(slot));
    // No conditions picked means the scope is the only filter — not "unmutated crops only".
    const ruleMatches = !conditions.length
      || (config.mutationRule === 'none' ? conditions.every(match => !match)
        : config.mutationRule === 'any' ? conditions.some(Boolean)
          : conditions.every(Boolean));
    const result = scopeMatches && ruleMatches;
    return config.mode === 'hide' ? !result : result;
  }

  function capture(system: any): void {
    if (!system?.tileViews || !system?.map?.globalTileIdxToDirtTile || system === tileSystem) return;
    restoreAll();
    tileSystem = system;
    if (typeof system.destroy === 'function' && !system.__gardenCompanionFocusDestroyWrapped) {
      const originalDestroy = system.destroy;
      system.__gardenCompanionFocusDestroyWrapped = true;
      system.destroy = function(...args: any[]) {
        if (tileSystem === system) {
          restoreAll();
          tileSystem = null;
        }
        return originalDestroy.apply(this, args);
      };
    }
    setTimeout(apply, 0);
  }

  const PageMap = page.Map as MapConstructor;

  /**
   * The tile system is the one plant drag move already catches as the game builds it (and catches
   * again after a reconnect). This used to keep its own net out - wraps on Map.prototype.set and
   * Object.defineProperty and a trap on Object.prototype - that stayed on for good, so every Map
   * write and property definition in the page, the game's and other mods' alike, paid for it.
   *
   * Plant drag move's hooks stand down after a minute in case a system never comes, so a garden
   * built later than that is asked of the game's engine by name instead.
   */
  function followTileSystem(): void {
    const engine = quinoaEngine();
    const system = (page.__gardenCompanionFarmSystems?.tileSystem
      ?? [...TILE_SYSTEM_NAMES].map(name => engine?.getSystem?.(name)).find(Boolean)) as any;
    if (system && system !== tileSystem && !system.destroyed) capture(system);
  }

  /**
   * Growing plants cross into maturity on their own and the game redraws tiles whenever it likes,
   * so while focus is on it is reapplied on a tick. With focus off there is nothing to keep up, and
   * the tick stops once everything has been put back.
   */
  const focusTicker = createTicker(() => apply(), 600);

  function apply(): void {
    const config = focusConfig();
    focusTicker.sync(config.enabled);
    followTileSystem();
    const slotIndex = runtime().slotIndex;
    const views = tileSystem?.tileViews;
    const dirtMap = tileSystem?.map?.globalTileIdxToDirtTile;
    if (!config.enabled || slotIndex == null || !(views instanceof PageMap) || !dirtMap) {
      restoreAll();
      return;
    }
    const seen = new Set<any>();
    const now = serverNow();
    views.forEach((view: any, globalIndex: number) => {
      const dirt = typeof dirtMap.get === 'function' ? dirtMap.get(globalIndex) : dirtMap[globalIndex];
      const tile = view?.tileObject;
      if (!dirt || dirt.userSlotIdx !== slotIndex || tile?.objectType !== 'plant') return;
      const slots: PlantSlot[] = tile.slots || [];
      const plantVisual = view.childView?.plantVisual;
      const crops = plantVisual?.getCropVisuals?.() || [];
      armView(view);
      if (Number(tile.maturedAt ?? 0) > now) {
        fadeWholePlant(plantVisual, config.opacity, seen);
        return;
      }
      const visible = new Map(slots.map(slot => [slot.slotId, matches(tile, slot, config)]));
      if (![...visible.values()].some(Boolean)) {
        fadeWholePlant(plantVisual, config.opacity, seen);
      } else {
        restore(plantVisual?.container);
        groundParts(plantVisual).forEach(restore);
        crops.forEach((crop: any) => visible.get(crop?.slotId) === false ? fadeCrop(crop, config.opacity, seen) : restoreCrop(crop));
      }
    });
    [...managed].forEach(display => { if (!seen.has(display)) restore(display); });
  }

  apply();
  return apply;
}
