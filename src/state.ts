import type { GameState, GardenTile, PlantSlot, PlayerSlot, RoomState } from './types.js';
import { LOG_KEY, LOG_PER_ABILITY } from './constants.js';
import { loadLocal, saveLocalOrFail, scriptVersion } from './utils.js';
import { warn } from './diagnostics.js';

export interface AbilityLogRow {
  at: number;
  ability: string;
  pet: string;
  data: Record<string, unknown>;
}

export interface CompanionState {
  /** The running script version, so anything reading the shared state can report which build it is. */
  version: string;
  room: RoomState | null;
  game: GameState | null;
  slot: PlayerSlot | null;
  slotIndex: number | null;
  /** Our own slot index, straight from the game's myUserSlotIdxAtom. */
  userSlotIndex: number | null;
  /** The game's playerIdAtom, which starts empty and is seeded from the Welcome frame. */
  atomPlayerId: string | null;
  playerId: string | null;
  /** The raw garden object beneath the player, used to bridge the game's post-1141 tile atoms. */
  currentGardenObject: GardenTile | null;
  currentCrop: PlantSlot[] | null;
  currentEgg: GardenTile | null;
  dirtTileIndex: string | number | null;
  selectedSlotId: string | number | null;
  selectedItemId: string | null;
  /** True while the primary action is 'preserve' - i.e. holding a potted plant at the station. */
  preservationMode: boolean;
  currentAction: string | null;
  lastShopSignature: string;
  initializedShops: boolean;
  abilityLog: AbilityLogRow[];
}

/** Kept per exact ability so a chatty ability cannot crowd a rare one out of the history. */
export function trimAbilityLogs(logs: AbilityLogRow[], perAbility = LOG_PER_ABILITY): AbilityLogRow[] {
  const retained = new Map<string, number>();
  return logs.filter(log => {
    const count = retained.get(log.ability) ?? 0;
    if (count >= perAbility) return false;
    retained.set(log.ability, count + 1);
    return true;
  });
}

/** Only well-formed rows: this runs as the script loads, so a malformed save must not throw. */
function savedAbilityLog(): AbilityLogRow[] {
  const saved = loadLocal<unknown>(LOG_KEY, []);
  return Array.isArray(saved)
    ? saved.filter((row): row is AbilityLogRow => !!row && typeof row === 'object' && typeof row.ability === 'string'
      && Number.isFinite(row.at) && !!row.data && typeof row.data === 'object')
    : [];
}

/**
 * Live view of the room, our slot, and everything derived from them. Fields are replaced as the
 * game reports new state, so the object itself is stable and safe to import anywhere.
 */
export const state: CompanionState = {
  version: scriptVersion(),
  room: null,
  game: null,
  slot: null,
  slotIndex: null,
  userSlotIndex: null,
  atomPlayerId: null,
  playerId: null,
  currentCrop: null,
  currentGardenObject: null,
  currentEgg: null,
  dirtTileIndex: null,
  selectedSlotId: null,
  selectedItemId: null,
  preservationMode: false,
  currentAction: null,
  lastShopSignature: '',
  initializedShops: false,
  abilityLog: trimAbilityLogs(savedAbilityLog()),
};

/**
 * Each row carries the ability's raw payload, so a long history can outgrow the storage quota.
 * Halve the retained history until it fits rather than silently giving up on persistence.
 */
export function saveAbilityLog(): void {
  if (saveLocalOrFail(LOG_KEY, state.abilityLog)) return;
  for (let perAbility = LOG_PER_ABILITY >> 1; perAbility >= 25; perAbility >>= 1) {
    state.abilityLog = trimAbilityLogs(state.abilityLog, perAbility);
    if (saveLocalOrFail(LOG_KEY, state.abilityLog)) return;
  }
}

/**
 * The sell-price friend bonus: a tenth per other player, up to five of them. Counted the way the
 * game counts it - occupied user slots, not the room's player list, which also holds spectators and
 * so read one bonus step too high whenever someone was watching.
 */
export function friendBonusMultiplier(game: GameState | null | undefined = state.game): number {
  const players = (Array.isArray(game?.userSlots) ? game.userSlots : []).filter(slot => slot != null).length;
  return 1 + Math.min(5, Math.max(0, players - 1)) * 0.1;
}

type StateListener = (reason: string) => void;
const stateListeners = new Set<StateListener>();

/**
 * Runs whenever the game's state moves: a room patch arrives, or a mirrored atom (the tile you
 * stand on, the held item, the current action) takes a new value. Features that only need to act
 * when something changed subscribe here rather than polling on a timer.
 */
export function onStateChange(listener: StateListener): () => void {
  stateListeners.add(listener);
  return () => { stateListeners.delete(listener); };
}

const pendingReasons = new Set<string>();

/**
 * Coalesced and deferred to a microtask. Atom mirrors call this from inside the game's own atom
 * reads, which must not run our listeners (or throw out of them) mid-read, and a patch that moves
 * several mirrors at once should wake each listener once per reason rather than once per read.
 */
export function notifyStateChange(reason: string): void {
  const idle = pendingReasons.size === 0;
  pendingReasons.add(reason);
  if (!idle) return;
  queueMicrotask(() => {
    const reasons = [...pendingReasons];
    pendingReasons.clear();
    for (const listener of stateListeners) {
      for (const pending of reasons) {
        try { listener(pending); } catch (error) { warn('A state listener failed.', error); }
      }
    }
  });
}
