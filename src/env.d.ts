declare const __ABILITY_CATALOG__: string[];
declare const __ABILITY_DETAILS__: Record<string, { name: string; trigger?: string; baseProbability?: number; baseParameters?: Record<string, number> }>;
declare const __PET_CATALOG__: Record<string, { name: string; maxHunger: number; maxScale: number; hoursToMature: number; diet?: string[]; rarity?: string ; abilities?: string[]; nocturnal?: boolean }>;
declare const __PLANT_CATALOG__: Record<string, { crop: { name?: string; baseSellPrice: number; baseWeight?: number; maxSizeMultiplier?: number; baseTileScale?: number; sprite?: string }; plantLabel?: string; plantSprite?: string; slotOffset?: { x: number; y: number }; slots?: number; regrows?: boolean; rarity?: string; slotSpecies?: string[]; component?: boolean; cropsPerSeed?: [number, number] }>;
declare const __ABILITY_COLOURS__: Record<string, string>;
declare const __MUTATION_CATALOG__: Record<string, { name: string; group: string; coinMultiplier: number; sprite: string }>;
/** Which part of an edge a decor fills: string lights run along it, lanterns and windchimes hang. */
type EdgePart = 'line' | 'hanging';
declare const __DECOR_CATALOG__: Record<string, { name: string; rarity: string; rotates: boolean; sprite: string; mountable?: boolean; edge?: EdgePart }>;
declare const __TOOL_LIMITS__: Record<string, number>;
/** Journal milestone rewards by journal, species, then milestone (see scripts/bundle-catalogs.ts). */
declare const __JOURNAL_REWARDS__: Record<'produce' | 'pets', Record<string, Record<string, { kind: 'eggs' | 'tools' | 'decor' | 'seeds'; id: string; quantity: number } | { kind: 'coins' | 'dust'; amount: number }>>>;
declare const __EGG_CATALOG__: Record<string, { name: string; spawnWeights: Record<string, number>; pityThresholds?: Record<string, number> }>;
declare const __BASIS_WASM_SHA256__: string;
declare const __PET_SPRITE_LOADER__: string;
declare const __SPRITE_WORKER__: string;
declare const __CARVING_WORKER__: string;
declare const __GARDEN_COMPANION_CSS__: string;
declare const __CHANGELOG__: Array<{ version: string; notes: string[] }>;
