export interface Pet {
  id: string;
  name?: string;
  petSpecies: string;
  hunger: number;
  xp?: number;
  targetScale?: number;
  abilities?: string[];
  mutations?: string[];
  itemType?: string;
  /** The egg this pet hatched from. The game marks it optional, so it can be absent. */
  sourceEggId?: string;
  /** Charge left on each player-activated ability, keyed by ability id. Zero or absent is ready. */
  abilityCooldowns?: Record<string, number>;
  /** Added by the companion when listing owned pets: Active, Inventory, or the storage name. */
  location?: string;
}

export interface ProduceItem {
  id: string;
  species: string;
  itemType?: string;
  /** Integer 50-100. */
  size?: number;
  mutations?: string[];
  /** Set on a carved pumpkin: the encoded carving strokes. */
  carving?: string;
}

export interface PetTeamMember {
  petId: string;
  petSpecies: string;
  name?: string | null;
}

// A pet emblem points at one specific pet on the team by its slot id, not a species: the game
// switched from petSpecies to petId around build 1135, and draws that pet's own portrait.
export type PetTeamEmblem =
  | { type: 'number'; number: number }
  | { type: 'pet'; petId: string }
  | { type: 'icon'; icon: string }
  // Owned avatar cosmetics, added around build 1361. Shown by name; the picker does not offer them.
  | { type: 'cosmetic'; cosmetic: string };

export interface PetTeam {
  id: string;
  name: string;
  members: PetTeamMember[];
  emblem?: PetTeamEmblem | null;
}

export interface PlantSlot {
  slotId?: string | number;
  startTime?: number;
  x?: number;
  y?: number;
  rotation?: number;
  species?: string;
  endTime?: number;
  maturedAt?: number;
  mutations?: string[];
  /** An integer 50-100 the game shows directly as the crop's size. */
  size?: number;
  preserved?: boolean;
  /** Set by the game's own crop lock (SetGrowSlotLock); a locked crop cannot be harvested. */
  locked?: boolean;
}

export interface GardenTile {
  objectType?: string;
  species?: string;
  decorId?: string;
  /** Set on a Crystal tile: which one, and how long it has left to run. */
  crystalType?: string;
  remainingActiveSeconds?: number;
  rotation?: number;
  mountedCrop?: { id: string; species: string; itemType: string; scale: number; size?: number; mutations: string[] };
  slots?: PlantSlot[];
  plantedAt?: number;
  maturedAt?: number;
  endTime?: number;
}

export interface ShopItem {
  itemType?: string;
  species?: string;
  eggId?: string;
  toolId?: string;
  decorId?: string;
  initialStock?: number;
}

export interface ShopData {
  inventory?: ShopItem[];
  /** Server timestamp the current stock ends at; 0 while the shop is closed. */
  deadlineMs?: number;
  /** The current restock cycle; null while the shop has none. */
  restockId?: string | null;
  startedAtMs?: number;
}

export interface ActivityLogEntry {
  action: string;
  timestamp: number;
  parameters?: Record<string, unknown>;
}

export interface InventoryStorage {
  decorId?: string;
  items?: Pet[];
}

/** One source's Bad Luck Protection counters: misses since each outcome last landed. */
export interface PityCounterSet {
  growthMutation?: Record<string, number>;
  species?: Record<string, number>;
}

export interface PlayerData {
  playerId?: string;
  databaseUserId?: string;
  userId?: string;
  coinsCount?: number;
  petSlots?: Pet[];
  petTeams?: PetTeam[];
  activityLogs?: ActivityLogEntry[];
  /**
   * The game's own Bad Luck Protection counters (build 2078; before that they sat under `serverOnly`
   * and never reached the client). Sparse: a missing egg or key reads as 0, exactly as the game reads it.
   */
  pityCounters?: {
    /** Per crop species: Gold/Rainbow, and for a patch plant its rare crop, keyed by that crop's species. */
    growSlot?: Record<string, PityCounterSet | undefined>;
    egg?: Record<string, PityCounterSet | undefined>;
    /** Per capsule, per outcome: seeds for the Dawn Capsule, shards for the Amber Capsule. */
    capsule?: Record<string, Record<string, number> | undefined>;
  };
  /** Sparse per shop, and only rewritten on the next purchase - see purchasedCount. */
  shopPurchases?: Record<string, { restockId?: string; startedAtMs?: number; purchases?: Record<string, number> } | null>;
  /** The game logs the first sighting of each variant, with no counts. */
  journal?: {
    produce?: Record<string, { variantsLogged?: Array<{ variant?: string; createdAt?: number }> }>;
    pets?: Record<string, { variantsLogged?: Array<{ variant?: string; createdAt?: number }>; abilitiesLogged?: Array<{ ability?: string; createdAt?: number }> }>;
  };
  /** `toolRing` is the Tool Pouch (build 1884): up to five pinned `{ itemType, id }`, which take no loose slot. */
  inventory?: { items?: Pet[]; storages?: InventoryStorage[]; toolRing?: Array<{ itemType?: string; id?: string }> };
  garden?: { tileObjects?: Record<string, GardenTile>; boardwalkTileObjects?: Record<string, GardenTile> };
}

export interface PlayerSlot {
  /** Superseded by userId, which now carries the same value. Kept for older game builds. */
  playerId?: string;
  userId?: string;
  data?: PlayerData;
}

export interface RoomPlayer {
  id?: string;
  databaseUserId?: string;
  name?: string;
  /** Avatar is four layer filenames, ordered bottom, mid, top, expression. */
  cosmetic?: { avatar?: string[]; color?: string };
}

export interface RoomState {
  roomId?: string | null;
  selfPlayerId?: string;
  players?: RoomPlayer[];
}

export interface GameState {
  selfPlayerId?: string;
  userSlots?: PlayerSlot[];
  shops?: Record<string, ShopData>;
  weather?: string;
  // Server-authoritative weather since bundle 1141: the active spell's window and
  // the list of upcoming events. Read by weather-forecast.ts (replaces the old
  // client-side prediction model).
  weatherWindow?: { weatherId?: string; startsAtMs?: number; endsAtMs?: number } | null;
  weatherForecast?: Array<{ weatherId?: string; startsAtMs?: number; endsAtMs?: number }>;
}

export interface FullState {
  selfPlayerId?: string;
  data?: RoomState;
  child?: { data?: GameState };
  /** The January 2027 game API's names for the two above. Read both through roomOf / gameOf. */
  room?: RoomState;
  quinoa?: GameState;
}

export interface RoomConnection {
  currentWebSocket?: WebSocket;
  /** The one way to send on the January 2027 game API: false when not connected. */
  send?(message: Record<string, unknown>): boolean;
  /** How the game sends its commands from build 1195 until `send`: false when nothing was sent. */
  trySendMessageNow?(message: Record<string, unknown>): boolean;
  /** The socket is open and the server's Welcome has let it in. */
  isConnected?(): boolean;
  subscribeToPatches?(callback: (patches: unknown[], state: FullState) => void): void | (() => void);
}

export interface CompanionPage extends Window {
  MagicCircle_RoomConnection?: RoomConnection;
  jotaiAtomCache?: { cache?: Map<unknown, JotaiAtom>; get?: (key: unknown, initial: JotaiAtom) => JotaiAtom } | Map<unknown, JotaiAtom>;
  __gardenCompanionFeature?: (name: string) => boolean;
  __gardenCompanionConfig?: () => CompanionConfig;
  __gardenCompanionForecastTrace?: () => Record<string, unknown>;
  __gardenCompanionSequencer?: () => Record<string, unknown>;
  __gardenCompanionPlantPrice?: (species?: string) => number | undefined;
  __gardenCompanionPetSprites?: Record<string, string>;
  __gardenCompanionShopSprites?: Record<string, string>;
  __gardenCompanionProduceSprites?: Record<string, string>;
  __gardenCompanionPlantSprites?: Record<string, string>;
  __gardenCompanionEmblemSprites?: Record<string, string>;
  __gardenCompanionMutationSprites?: Record<string, string>;
  __gardenCompanionWeatherSprites?: Record<string, string>;
  __gardenCompanionFarmSystems?: FarmSystems;
  __gardenCompanionTogglePlanner?: () => void;
  __gardenCompanionToggleOverview?: () => void;
  __gardenCompanionToggleFishing?: () => void;
  __gardenCompanionToggleGardenDefence?: () => void;
  __gardenCompanionGardenDefenceOpen?: () => boolean;
  __gardenCompanionGardenDefenceDev?: (enabled?: boolean) => boolean;
  __gardenCompanionToggleCropCleanser?: () => void;
  __gardenCompanionToggleFarmManager?: () => void;
  __gardenCompanionTossStyle?: (style?: string) => string;
  __gardenCompanionFishingBench?: () => void;
  __gardenCompanionFishingOpen?: () => boolean;
  __gardenCompanionSetCinematic?: (enabled: boolean, owner?: string) => boolean;
  __gardenCompanionCinematicFromGame?: () => boolean;
  __gardenCompanionOnCinematicChange?: (listener: () => void) => void;
  __gardenCompanionPlannerOpen?: () => boolean;
  __gardenCompanionPetSpritesReady?: () => void;
  __gardenCompanionVendorSource?: (url: string, done: (source: string | null) => void) => void;
  /** How the sprite loader, a bundle of its own in the page, reports a warning to the diagnostics. */
  __gardenCompanionNoteIssue?: (level: 'warn' | 'error', message: string, error?: unknown) => void;
  /** How the sprite loader sets its checks in the diagnostics. */
  __gardenCompanionSetCheck?: (name: string, status: 'ok' | 'waiting' | 'failed', detail?: string | null) => void;
  __gardenCompanionLoadSprites?: () => void;
  __gardenCompanionLoadSpriteGroup?: (group?: string) => void;
  __gardenCompanionDisableSprites?: (disabled?: boolean) => boolean;
  __gardenCompanionClaimKeybind?: (owner: string, combo: string) => void;
  __gardenCompanionOverviewShortcutChanged?: (shortcut: string) => void;
  __gardenCompanionArmAlarm?: () => AudioContext | null;
  __gardenCompanionStopAlarm?: (owner?: string) => void;
  __gardenCompanionShowAlarm?: (options: CompanionAlarmOptions) => void;
  __gardenCompanionState?: unknown;
  __GARDEN_COMPANION_PIXI__?: { app: unknown; renderer: unknown; screenStage?: unknown };
  [key: string]: unknown;
}

export interface FarmSystems {
  tapToMove: Record<string, any> | null;
  tileSystem: Record<string, any> | null;
  petSystem: Record<string, any> | null;
  worldTapRouter: Record<string, any> | null;
  ownUserSlotIdx: number | null;
  [key: string]: unknown;
}

export interface CompanionAlarmOptions {
  owner?: string;
  label: string;
  title: string;
  detail?: string;
  actionLabel?: string;
  onAction?: (button: HTMLButtonElement) => void | Promise<void>;
  /** Show the banner without the tone, for an alert the player has muted the sound on. */
  silent?: boolean;
  /** Sprite URL of what the alarm is about, shown in place of the `!` badge. Empty falls back to it. */
  icon?: string;
}

export interface JotaiAtom {
  debugLabel?: string;
  read?: (get: unknown, ...args: unknown[]) => unknown;
  write?: (get: unknown, set: (atom: JotaiAtom, value: unknown) => unknown, ...args: unknown[]) => unknown;
  [key: string]: unknown;
}

/** One way a crop counts as ready: at least `minSize` (50-100), carrying every mutation listed. */
export interface HarvestCombo { minSize: number; mutations: string[] }

/** Lets a protected species through once it meets any one of its combos. */
export interface HarvestRule { combos: HarvestCombo[] }

export interface CompanionConfig {
  overview: boolean;
  dragMove: boolean;
  keepPlanterPotSelected: boolean;
  petTeams: boolean;
  abilities: boolean;
  rooms: boolean;
  shopAlarms: boolean;
  turtleTimer: boolean;
  cropValues: boolean;
  petFood: boolean;
  /** Produce sprites docked beside the open inventory; right-click locks or unlocks a species. */
  produceLocks: boolean;
  petHungerAlarm: boolean;
  petAbilityAlarm: boolean;
  /** Alarms as a column of cards rather than one banner with the rest queued behind it. */
  alarmList: boolean;
  instantHarvest: boolean;
  petSwapToss: boolean;
  autoStoreSeeds: boolean;
  autoStoreDecor: boolean;
  autoStoreTools: boolean;
  /** Per item kind (Seed, Decor, Tool): ids auto-store leaves in the inventory even when on. */
  autoStoreIgnored: Record<string, string[]>;
  /** A card listing crops and pets with something new for the journal, each logged with a click. */
  journalLogger: boolean;
  cropProtection: boolean;
  protectMaxSize: boolean;
  protectedMutations: string[];
  protectedSpecies: Record<string, boolean>;
  /** Per protected species: when it is ready, and so let through. */
  harvestRules: Record<string, HarvestRule>;
  interfaceShortcuts: boolean;
  backgroundMode: boolean;
  autoRefreshGameUpdates: boolean;
  lunarTimer: boolean;
  pumpkinImport: boolean;
  abilitySilencer: boolean;
  silencedAbilities: string[];
  silenceLevelUps: boolean;
  trackedAbilities: string[];
  shopAlerts: Record<string, boolean>;
  /** Shop alerts whose sound is muted: the banner still appears, but no tone plays. */
  shopAlertsMuted: Record<string, boolean>;
  weatherAlerts: Record<string, boolean>;
  /** Weather alerts whose sound is muted. */
  weatherAlertsMuted: Record<string, boolean>;
  alarmSound: AlarmSoundSettings;
  petFoodChoices: Record<string, string>;
  teamKeybinds: Record<string, string>;
  interfaceKeybinds: Record<string, string>;
  sky: SkySettings;
  [key: string]: boolean | string[] | Record<string, boolean> | Record<string, string> | Record<string, string[]> | AlarmSoundSettings | SkySettings | Record<string, HarvestRule>;
}

/** Lighting tab: a locked weather and time of day, and how the game is drawn (percentages). */
export interface SkySettings {
  /** 'live', 'clear' or a weather id. */
  weather: string;
  /** 'live' or a stage of the day cycle. */
  time: string;
  /** Percent of the game's own night darkening. */
  night: number;
  /** Percent of the game's own night tint opacity. */
  nightColour: number;
  /** Percent of the game's own night glow, for decor lights and crops. */
  glow: number;
  /** '#rrggbb', or empty for the game's own colour. */
  nightTint: string;
  sunsetTint: string;
  sunriseTint: string;
  brightness: number;
  contrast: number;
  saturation: number;
  /** 0-100, as a sepia filter. */
  warmth: number;
  /** Degrees. */
  hue: number;
}

/** How every alarm sounds: a built-in preset or the player's own file, with volume and pitch on top. */
export interface AlarmSoundSettings {
  preset: string;
  /** 0-100. */
  volume: number;
  /** Semitones either side of the preset's own pitch, -12 to 12. */
  pitch: number;
}
