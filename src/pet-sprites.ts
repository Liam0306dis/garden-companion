import { page } from './page.js';
import { BasisUniversal, TranscoderTextureFormat } from '@h00w/basis-universal-transcoder';
import { BASIS_WASM_URL, RIVE_LOW_LEVEL_URL, RIVE_RUNTIME_URL } from './vendor-urls.js';
import { vendorBytes, vendorText } from './vendor-assets.js';
import { blobToDataUrl, drawFrame, frameLayout, rawKtx2Pixels, SHEET_TTL_MS, type AtlasFrame, type CropJob, type CropResult } from './sprite-crop.js';
import { TOOL_IDS } from './tool-ids.js';

interface AtlasJson {
  frames: Record<string, AtlasFrame>;
  meta: { image: string; halfSizeImage?: string; fullSizeImage?: string; size?: { w: number; h: number }; related_multi_packs?: string[] };
}

interface BasisTranscoder {
  init(bytes: Uint8Array): boolean;
  startTranscoding(): boolean;
  transcodeImageLevel(options: { format: number; level: number; layer: number; face: number }): { data: ArrayBuffer; width: number; height: number } | null;
}

interface BasisInstance {
  createKTX2Transcoder(): BasisTranscoder;
}

interface RiveRuntime {
  Rive: new (options: Record<string, unknown>) => {
    resizeDrawingSurfaceToCanvas(): void;
    play(): void;
    cleanup(): void;
  };
  /** Absent on older runtimes; the loader then falls back to handing each pet the raw bytes. */
  RiveFile?: new (options: { buffer: ArrayBuffer }) => { init(): Promise<void>; getInstance(): unknown; cleanup(): void };
  Layout: new (options: Record<string, unknown>) => unknown;
  Fit: { Contain: unknown };
  Alignment: { Center: unknown };
}

type ManifestSource = string | { src?: string; resolution?: number };

interface AssetManifest {
  bundles?: Array<{ assets?: Array<{ alias?: string[]; src?: ManifestSource[] }> }>;
}

/**
 * This loader runs in the page as a bundle of its own, so it cannot share the companion's
 * diagnostics module; it hands its warnings over through the page, where the companion listens.
 */
function warn(message: string, error?: unknown): void {
  console.warn(`[Garden Companion] ${message}`, error);
  try { (window as unknown as { __gardenCompanionNoteIssue?: (level: string, message: string, error?: unknown) => void }).__gardenCompanionNoteIssue?.('warn', message, error); } catch { /* reporting is best effort */ }
}

/**
 * A check in the diagnostics, set through the page like the warnings. Build 1973 broke every sprite
 * without a word: the asset list moved, the loader found nothing and simply stopped. The checks say
 * where the load got to and how much of what was asked for actually arrived.
 */
function spriteCheck(name: string, status: 'ok' | 'waiting' | 'failed', detail: string | null): void {
  try { (window as unknown as { __gardenCompanionSetCheck?: (name: string, status: string, detail: string | null) => void }).__gardenCompanionSetCheck?.(name, status, detail); } catch { /* reporting is best effort */ }
}

/** The last part of a url or path, which is all a report needs to say which file it was. */
function fileName(url: string): string {
  return url.split(/[?#]/)[0].split('/').pop() || url;
}

/**
 * Game build 1019 gave each atlas a 1x and a 2x variant and started listing them as objects rather
 * than bare paths, which threw inside the manifest walk and left every sprite missing.
 *
 * The variants hold the same frames at different sizes, so exactly one of them is wanted: the
 * largest. Taking the 1x pack would halve every sprite and leave it to be blown back up on display,
 * and taking both would decode a whole second copy of the atlas to throw away. A build that offers
 * only one variant, as everything before 1019 did, simply has one to choose from.
 */
function bestSource(sources: ManifestSource[]): string {
  let best = '';
  let bestResolution = -Infinity;
  for (const source of sources) {
    const path = typeof source === 'string' ? source : source?.src;
    if (typeof path !== 'string' || !path) continue;
    const resolution = typeof source === 'string' ? 1 : Number(source.resolution) || 1;
    if (resolution <= bestResolution) continue;
    best = path;
    bestResolution = resolution;
  }
  return best;
}

const DECOR_IDS = Object.keys(__DECOR_CATALOG__);

const SHOP_SPRITE_GROUPS: Record<string, string[]> = {
  decor: DECOR_IDS,
  seed: [
    'Carrot', 'Cabbage', 'Strawberry', 'Aloe', 'Beet', 'FavaBean', 'Blueberry', 'Apple', 'OrangeTulip', 'Tomato',
    'Daffodil', 'Corn', 'Watermelon', 'Pumpkin', 'Echeveria', 'Pear', 'Gentian', 'Coconut', 'Banana', 'Lily', 'Camellia',
    'Peach', 'BurrosTail', 'Mushroom', 'Cactus', 'Bamboo', 'VioletCort', 'Chrysanthemum', 'Grape', 'Pepper', 'Lemon',
    'PassionFruit', 'DragonFruit', 'Cacao', 'Lychee', 'Sunflower', 'Starweaver', 'DawnCelestial', 'MoonCelestial', 'Daisy',
    'Lavender', 'Saffron', 'Eggplant', 'Ube', 'Dawnbreaker', 'Snowdrop', 'PineTree', 'Leek', 'Squash', 'Poinsettia',
    'Cattail', 'Cardoon', 'PricklyPear', 'Milkcap', 'ThunderCelestial',
    'Clover', 'Delphinium', 'Persimmon', 'Habanero', 'Marigold', 'Emberbloom',
    'GhostPlant', 'Foxfire', 'DeadlyNightshade',
    // Every species the build's catalog knows too, so a new shop's crops have art without a list edit.
    ...Object.keys(__PLANT_CATALOG__),
  ].filter((id, index, ids) => ids.indexOf(id) === index),
  // SnowEgg and WinterEgg are both live ids for the same egg, and only WinterEgg has atlas art,
  // so both are listed and both resolve to that one frame.
  egg: [...new Set(['SnowEgg', 'WinterEgg', ...Object.keys(__EGG_CATALOG__)])],
  // Shared with the Auto Storage tab, which lists the same tools.
  tool: TOOL_IDS,
};

/**
 * Tools whose art is not named after the item. The Amber shop's shards are drawn as crystal shards
 * - HungerShard's sprite is HungerCrystalShard - while RainWardShard's matches its id, which is why
 * that one resolved and these three did not.
 */
const TOOL_SPRITE_NAMES: Record<string, string> = {
  HungerShard: 'HungerCrystalShard',
  XPShard: 'XPCrystalShard',
  StrengthShard: 'StrengthCrystalShard',
};

function shopSpriteCandidates(group: string, itemId: string): string[] {
  if (itemId === 'OrangeTulip') return ['sprite/seed/Tulip', 'sprite/plant/Tulip'];
  if (itemId === 'WoodBirdhouse') return ['sprite/decor/Birdhouse'];
  if (itemId === 'SnowEgg' || itemId === 'WinterEgg') return ['sprite/pet/WinterEgg', 'sprite/pet/SnowEgg'];
  if (group === 'seed') return [`sprite/seed/${itemId}`, `sprite/plant/${itemId}`];
  if (group === 'egg') return [`sprite/pet/${itemId}`];
  if (group === 'tool') {
    const art = TOOL_SPRITE_NAMES[itemId];
    return [...(art ? [`sprite/item/${art}`, `sprite/tool/${art}`] : []), `sprite/item/${itemId}`, `sprite/tool/${itemId}`];
  }
  const decorSprite = __DECOR_CATALOG__[itemId]?.sprite;
  return [...(decorSprite ? [`sprite/decor/${decorSprite}`] : []), `sprite/decor/${itemId}`];
}

// Mutation badge icons, the same art the game shows on a crop card.
const MUTATION_ICON_CANDIDATES = Object.fromEntries(Object.entries(__MUTATION_CATALOG__)
  .map(([id, mutation]) => [id, `sprite/ui/Mutation${mutation.sprite}`]));

/**
 * The icon the game draws for each weather in its own interface, which is the only artwork it has
 * for them - a weather grants a mutation but is not one, so the mutation icons name the wrong thing.
 */
const WEATHER_ICON_CANDIDATES: Record<string, string> = {
  Rain: 'sprite/ui/RainIcon',
  Frost: 'sprite/ui/FrostIcon',
  Thunderstorm: 'sprite/ui/ThunderstormIcon',
  Dawn: 'sprite/ui/DawnIcon',
  AmberMoon: 'sprite/ui/AmberMoonIcon',
  // Not a weather, but the Night alarm sits among them and the game's own icon for night is this one.
  Night: 'sprite/ui/MidnightIcon',
  // The Lighting tab's other buttons, keyed apart from the weathers so nothing that looks a weather up
  // by id can land on them.
  skyClear: 'sprite/ui/ClearIcon',
  skyDay: 'sprite/ui/SunnyIcon',
  skySunset: 'sprite/ui/SunsetIcon',
  skySunrise: 'sprite/ui/SunriseIcon',
};

const EMBLEM_ICON_SPRITES: Record<string, string> = {
  rainbow: 'MutationRainbow', gold: 'MutationGold', thunder: 'MutationThundercharged',
  dawn: 'MutationDawnlit', amber: 'MutationAmberlit', wet: 'MutationWet',
  chilled: 'MutationChilled', frozen: 'MutationFrozen', coin: 'Coin', egg: 'EggsRestocked', size: 'Size',
  thunderstruck: 'MutationThunderstruck', dawnbound: 'MutationDawncharged', amberbound: 'MutationAmbercharged',
  weatherRain: 'RainIcon', weatherSnow: 'FrostIcon', weatherThunderstorm: 'ThunderstormIcon',
  weatherDawn: 'DawnIcon', weatherAmberMoon: 'AmberMoonIcon',
  moneyBag: 'MoneyBag', seed: 'SeedIconColor', plant: 'PlantIconColor', crop: 'CropIconColor',
  planter: 'PlanterIconColor', decor: 'DecorIconColor', singleEgg: 'EggIconColor', pet: 'PetIconColor',
  strength: 'StrengthStar', sunny: 'SunnyIcon', sunset: 'SunsetIcon', midnight: 'MidnightIcon', sunrise: 'SunriseIcon',
  // The one emblem the game draws from its item atlas rather than its interface one.
  magicDust: 'sprite/item/MagicDust',
};

function produceSpriteCandidates(species: string): string[] {
  const cropSprite = __PLANT_CATALOG__[species]?.crop?.sprite;
  return [...(cropSprite ? [`sprite/plant/${cropSprite}`] : []), `sprite/plant/${species}`, `sprite/seed/${species}`];
}

/** The growing plant rather than its harvested crop, which for some species look nothing alike. */
function plantSpriteCandidates(species: string): string[] {
  const plantSprite = __PLANT_CATALOG__[species]?.plantSprite;
  return plantSprite ? [`sprite/plant/${plantSprite}`] : [];
}

function normaliseKey(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9/]/g, '');
}

/**
 * Where the game's assets are, in the order worth trying.
 *
 * The page's own scripts come first, whatever host and path they were served from. That matters
 * inside the Discord activity, where the game runs on discordsays.com and everything it needs is
 * served through that origin - fetching magicgarden.gg from there is blocked, so a hardcoded host
 * fetched nothing and no sprites ever appeared. The known host stays as a fallback for a page whose
 * scripts live somewhere the assets do not.
 */
async function detectAssetBases(): Promise<string[]> {
  for (let attempt = 0; attempt < 60; attempt++) {
    const sources = [
      ...Array.from(document.scripts).map(script => script.src),
      ...Array.from(document.querySelectorAll<HTMLLinkElement>('link[href]')).map(link => link.href),
    ];
    for (const source of sources) {
      // Everything up to and including /version/<v>/, so any prefix the host puts in front of it -
      // a proxy path, for instance - is kept rather than assumed away.
      const rooted = source.match(/^(.*\/version\/([^/]+)\/)/);
      if (!rooted) continue;
      const candidates = [`${rooted[1]}assets/`, `https://magicgarden.gg/version/${rooted[2]}/assets/`];
      return [...new Set(candidates)];
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  return [];
}

/**
 * A Rive file of pets. `species` is set for a file that holds one pet, drawn from an artboard named
 * after it; a file without it holds many, each found by its artboard name.
 */
interface PetRiveFile { url: string; species: string | null }

/** `manifest` names the asset list that answered; `problem` says why none did, for the diagnostics. */
interface AssetSources { atlasPaths: string[]; petRive: PetRiveFile[]; manifest?: string; problem?: string }

/**
 * Files holding many pets, `rive/pets` first. Build 1598 put the Haunt event's pets (Moth, Snake, Toad)
 * in a file of their own, `rive/halloween-pets`, so only reading `rive/pets` left them without art.
 */
const PET_RIVE_ALIAS = /^rive\/(?:[\w-]+-)?pets(?:\.riv)?$/;

/**
 * Build 1940 split them up: one file per pet, `rive/pets/<species>`, whose single artboard is named
 * after the species id itself - the game asks for `rive/pets/${species}` with that artboard. Reading
 * only the combined file's alias found nothing at all, and every current pet went without art.
 */
const SINGLE_PET_RIVE_ALIAS = /^rive\/pets\/(\w+?)(?:\.riv)?$/;

/**
 * Build 1973 replaced `manifest.json` with one manifest per GPU texture format, each pointing at
 * sheets pre-encoded in that format. `rgba8` is plain pixels, the only set readable without a GPU
 * decoder; the old manifest stays as the fallback for a build that still has it.
 */
const MANIFEST_NAMES = ['manifest.rgba8.json', 'manifest.json'];

/**
 * Build 2151 moved the manifests out of the version folder to content-addressed files,
 * `/runtime-assets/manifest.rgba8.<hash>.json`, named only by a meta tag in the page
 * (`<meta name="magiccircle-asset-manifest-rgba8" content="...">`, which the game's own loader reads).
 * What they list moved with them: each source is an absolute `/runtime-assets/<name>.<hash>.<ext>`,
 * and the old `atlases/...json` path survives only as the alias.
 */
const MANIFEST_META = 'magiccircle-asset-manifest-rgba8';

/** The manifests to try: the one the page names first, then the old names under the asset base. */
export function manifestCandidates(assetsBase: string): Array<{ name: string; url: string }> {
  const candidates: Array<{ name: string; url: string }> = [];
  const named = document.querySelector<HTMLMetaElement>(`meta[name="${MANIFEST_META}"]`)?.content;
  if (named) candidates.push({ name: fileName(named), url: new URL(named, location.href).href });
  for (const name of MANIFEST_NAMES) candidates.push({ name, url: `${assetsBase}${name}` });
  return candidates;
}

/** An atlas's JSON: known by its source before build 2151, by its alias since. */
export function isAtlas(source: string, aliases: string[] | undefined): boolean {
  const atlasPath = (path: string) => /^atlases\/[^/]+\.json$/.test(path);
  return source.endsWith('.json') && (atlasPath(source) || !!aliases?.some(atlasPath));
}

async function assetSources(assetsBase: string): Promise<AssetSources> {
  const tried: string[] = [];
  try {
    let response: Response | null = null;
    let manifestName = '';
    for (const { name, url } of manifestCandidates(assetsBase)) {
      // A request that fails outright moves on to the next name, as a missing file does.
      response = await fetch(url).catch(error => { tried.push(`${name} failed: ${error}`); return null; });
      if (response?.ok) { manifestName = name; break; }
      if (response) tried.push(`${name} answered ${response.status}`);
    }
    if (!response?.ok) return { atlasPaths: [], petRive: [], problem: tried.join(', ') };
    const manifest = await response.json() as AssetManifest;
    // Sources resolve against the asset base, as the game's loader does with its basePath; an
    // absolute `/runtime-assets/...` source resolves to itself. Atlases are kept as full urls.
    const paths = new Set<string>();
    const petRive: PetRiveFile[] = [];
    for (const bundle of manifest.bundles ?? []) {
      for (const asset of bundle.assets ?? []) {
        const source = bestSource(asset.src ?? []);
        if (!source) continue;
        if (isAtlas(source, asset.alias)) paths.add(new URL(source, assetsBase).href);
        const single = asset.alias?.map(alias => alias.match(SINGLE_PET_RIVE_ALIAS)?.[1]).find(Boolean);
        if (single) petRive.push({ url: new URL(source, assetsBase).href, species: single });
        else if (asset.alias?.some(alias => PET_RIVE_ALIAS.test(alias))) {
          const file = { url: new URL(source, assetsBase).href, species: null };
          if (asset.alias.some(alias => alias.startsWith('rive/pets'))) petRive.unshift(file);
          else petRive.push(file);
        }
      }
    }
    return { atlasPaths: [...paths], petRive, manifest: manifestName };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { atlasPaths: [], petRive: [], problem: [...tried, `failed: ${reason}`].join(', ') };
  }
}

let riveRuntimePromise: Promise<RiveRuntime> | null = null;

function riveFrom(source: string): Promise<RiveRuntime> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = source;
    script.onload = () => {
      const runtime = (window as unknown as { rive?: RiveRuntime }).rive;
      runtime?.Rive ? resolve(runtime) : reject(new Error('Rive runtime did not initialise.'));
    };
    script.onerror = () => reject(new Error('Rive runtime could not be loaded.'));
    (document.head || document.documentElement).appendChild(script);
  });
}

/**
 * The main-thread Rive runtime, for pages that refuse the worker. It comes from the stored copy
 * through a blob url - the route a strict content policy allows where loading from unpkg is not -
 * and falls back to unpkg directly if blob scripts are the thing refused.
 */
function riveRuntime(): Promise<RiveRuntime> {
  const existing = (window as unknown as { rive?: RiveRuntime }).rive;
  if (existing?.Rive) return Promise.resolve(existing);
  return riveRuntimePromise ??= (async () => {
    try {
      const url = URL.createObjectURL(new Blob([await vendorText(RIVE_RUNTIME_URL)], { type: 'text/javascript' }));
      try { return await riveFrom(url); } finally { URL.revokeObjectURL(url); }
    } catch {
      return riveFrom(RIVE_RUNTIME_URL);
    }
  })().catch(error => { riveRuntimePromise = null; throw error; });
}

/**
 * Crops a rendered pet to its opaque pixels, padded and centred on a square. Read straight from the
 * render canvas, so the frame is never encoded to a PNG and decoded again just to be measured.
 * Null when nothing has been drawn yet.
 */
function trimToContent(source: HTMLCanvasElement): HTMLCanvasElement | null {
  const scan = document.createElement('canvas');
  scan.width = source.width;
  scan.height = source.height;
  const context = scan.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(source, 0, 0);
  const pixels = context.getImageData(0, 0, scan.width, scan.height).data;
  let minX = scan.width;
  let minY = scan.height;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < scan.height; y++) {
    for (let x = 0; x < scan.width; x++) {
      if (pixels[(y * scan.width + x) * 4 + 3] < 8) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < minX || maxY < minY) return null;
  const width = maxX - minX + 1;
  const height = maxY - minY + 1;
  const padding = Math.max(4, Math.ceil(Math.max(width, height) * 0.06));
  const size = Math.max(width, height) + padding * 2;
  const output = document.createElement('canvas');
  output.width = size;
  output.height = size;
  output.getContext('2d')?.drawImage(scan, minX, minY, width, height, (size - width) / 2, (size - height) / 2, width, height);
  return output;
}

/**
 * A PNG data url without blocking on the encode. `toBlob` hands the compression to the browser's own
 * encoder thread, where `toDataURL` runs it on the main thread before returning.
 */
function canvasToDataUrl(canvas: HTMLCanvasElement): Promise<string> {
  return new Promise(resolve => {
    const fallback = () => resolve(canvas.toDataURL('image/png'));
    try {
      canvas.toBlob(blob => { if (blob) blobToDataUrl(blob).then(resolve, fallback); else fallback(); }, 'image/png');
    } catch { fallback(); }
  });
}

/**
 * Pets whose artboard in a combined Rive file is not named after the species. The game kept the same
 * table - a single entry, `{RedFox: 'Red Fox'}` - so this follows it rather than guessing at a spacing
 * rule. A file of one pet names its artboard after the species id, Red Fox included.
 */
const PET_ARTBOARD_NAMES: Record<string, string> = { RedFox: 'Red Fox' };

/** The pets to draw from one Rive file, by species and the artboard each is drawn from. */
type PetArtboards = Array<[species: string, artboard: string]>;

/**
 * One Rive file to draw from. `own` marks a file that is a single pet's own, so drawing nothing from
 * it means the file failed; a combined file is asked for every pet still missing, and holding none of
 * them is an answer, not a failure.
 */
interface PetFileJob { url: string; pets: PetArtboards; own: boolean }

/** Where a pet is drawn from: the file parsed once, or the raw bytes on runtimes without RiveFile. */
type RiveSource = { riveFile: unknown } | { buffer: ArrayBuffer };

async function renderRivePet(runtime: RiveRuntime, source: RiveSource, canvas: HTMLCanvasElement, artboard: string): Promise<string | null> {
  const trimmed = await new Promise<HTMLCanvasElement | null>(resolve => {
    let settled = false;
    let instance: InstanceType<RiveRuntime['Rive']> | null = null;
    // The frame is cropped off the canvas before the instance lets go of it, which is the last
    // moment the drawing is guaranteed to still be there.
    const capture = (): HTMLCanvasElement | null => { try { return trimToContent(canvas); } catch { return null; } };
    const finish = (result: HTMLCanvasElement | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timeout);
      try { instance?.cleanup(); } catch {}
      resolve(result);
    };
    const timeout = window.setTimeout(() => finish(null), 4_000);
    try {
      instance = new runtime.Rive({
        ...('buffer' in source ? { buffer: source.buffer.slice(0) } : source),
        canvas,
        artboard,
        stateMachines: 'Pet State Machine',
        // Not played: an icon needs one still frame, and a playing pet re-renders every frame while
        // we wait for it. Paused, resizing the surface draws that frame on the spot.
        autoplay: false,
        layout: new runtime.Layout({ fit: runtime.Fit.Contain, alignment: runtime.Alignment.Center }),
        onLoad: () => {
          instance?.resizeDrawingSurfaceToCanvas();
          const still = capture();
          if (still) { finish(still); return; }
          // Nothing drawn yet: play it briefly and capture as before.
          try { instance?.play(); } catch {}
          window.setTimeout(() => finish(capture()), 100);
        },
        onLoadError: () => finish(null),
      });
    } catch {
      finish(null);
    }
  });
  return trimmed ? canvasToDataUrl(trimmed) : null;
}

async function riveBytes(url: string): Promise<ArrayBuffer> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url} answered ${response.status}.`);
  return response.arrayBuffer();
}

/**
 * The pet files, a few at a time. This runs while the game is still downloading its own assets, and
 * a file per pet is a few dozen requests to put in front of those all at once.
 */
async function fetchRiveFiles(urls: string[], limit = 6): Promise<Array<ArrayBuffer | null>> {
  const results: Array<ArrayBuffer | null> = new Array(urls.length).fill(null);
  let next = 0;
  let failed = 0;
  let firstError: unknown;
  const lane = async () => {
    while (next < urls.length) {
      const index = next++;
      try { results[index] = await riveBytes(urls[index]); }
      catch (error) { failed++; firstError ??= error; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, urls.length) }, lane));
  if (failed) warn(`${failed} pet animation file${failed === 1 ? '' : 's'} could not be downloaded.`, firstError);
  return results;
}

/**
 * Current pets, drawn in the sprite worker where it will run - none of Rive's work then touches the
 * game's thread - and on the main thread otherwise.
 *
 * Every file is handed to the worker in one request. Since build 1940 that is a file per pet, and one
 * request per file would have sent the worker Rive's runtime source each time. A file the worker
 * could not parse is drawn here instead, as the whole request used to be. `complete` is false when
 * any file failed outright, so a load with pets missing is not cached.
 */
async function petFrames(files: PetFileJob[]): Promise<{ frames: Map<string, string>; complete: boolean }> {
  const frames = new Map<string, string>();
  const fetched = await fetchRiveFiles(files.map(file => file.url));
  let complete = fetched.every(Boolean);
  let loaded = fetched.flatMap((bytes, index) => (bytes ? [{ bytes, pets: files[index].pets, own: files[index].own }] : []));
  if (!loaded.length) return { frames, complete };
  const worker = await spriteWorker();
  if (worker) {
    try {
      // Copies go over, so the bytes are still here for the fallback if the worker fails.
      const drawn = await worker.rive(await vendorText(RIVE_LOW_LEVEL_URL), loaded.map(({ bytes, pets }) => ({ file: bytes.slice(0), pets })));
      if (drawn) {
        for (const [name, image] of drawn.pets) frames.set(normaliseKey(`sprite/pet/${name}`), image);
        loaded = loaded.filter((_, index) => drawn.failed.includes(index));
      }
    } catch (error) {
      warn('Pets could not be drawn in the worker; drawing them here instead.', error);
    }
  }
  for (const { bytes, pets, own } of loaded) {
    try {
      const drawn = await loadRivePetFrames(bytes, pets);
      // Rive reports an unreadable file one pet at a time, as pets that never load, so a pet's own
      // file that gave nothing is the file failing - not a load worth caching.
      if (own && !drawn.size) throw new Error('No pet could be drawn from a pet animation file.');
      for (const [key, image] of drawn) frames.set(key, image);
    } catch (error) {
      complete = false;
      warn('Current pet animations could not be rendered.', error);
    }
  }
  return { frames, complete };
}

/**
 * The pets in one Rive file, drawn on the main thread - the fallback for a page that refuses the
 * worker, or a file the worker could not parse. The file is parsed once and shared by its pets:
 * handing each pet the raw bytes made Rive parse the whole file, images and all, once per pet, which
 * mattered when one file held every pet and still saves a parse per pet in a combined file. One
 * hidden canvas serves every pet, and the thread is handed back between pets so the game gets a frame
 * in between each one.
 */
async function loadRivePetFrames(buffer: ArrayBuffer, pets: PetArtboards): Promise<Map<string, string>> {
  const runtime = await riveRuntime();
  let riveFile: { init(): Promise<void>; getInstance(): unknown; cleanup(): void } | null = null;
  if (runtime.RiveFile) {
    try {
      riveFile = new runtime.RiveFile({ buffer });
      await riveFile.init();
      // The file is reference counted, and each pet's cleanup gives its reference back. Without one
      // of our own the count hit zero after the first pet and the file was freed under the rest.
      if (!riveFile.getInstance()) throw new Error('Pet animation file did not parse.');
    } catch {
      riveFile = null;
    }
  }
  const source: RiveSource = riveFile ? { riveFile } : { buffer };
  const canvas = document.createElement('canvas');
  canvas.width = 360;
  canvas.height = 510;
  canvas.style.cssText = 'position:fixed;left:-10000px;top:0;width:180px;height:255px;opacity:0;pointer-events:none';
  (document.body || document.documentElement).appendChild(canvas);
  const frames = new Map<string, string>();
  try {
    for (const [name, artboard] of pets) {
      const image = await renderRivePet(runtime, source, canvas, artboard);
      if (image) frames.set(normaliseKey(`sprite/pet/${name}`), image);
      await yieldToBrowser();
    }
  } finally {
    canvas.remove();
    try { riveFile?.cleanup(); } catch {}
  }
  return frames;
}

/**
 * Decoded sprites are cached in IndexedDB against the game's asset version. Decoding a few hundred
 * PNGs costs a noticeable chunk of the main thread, and it produces the same bytes every time, so
 * paying it once per game release rather than once per page load is the whole point. A new asset
 * version simply misses the cache and rebuilds.
 *
 * localStorage would be the obvious home and the wrong one: a few hundred PNG data URLs run to many
 * megabytes and would blow its quota.
 */
const CACHE_DB = 'gardenCompanionSprites';
const CACHE_STORE = 'maps';

type SpriteMap = Record<string, string>;
type SpriteBundle = Record<string, SpriteMap>;
/** A decoded stage, whether every atlas it needed loaded (which gates caching it), and whether the worker cut it. */
interface StageResult { bundle: SpriteBundle; complete: boolean; usedWorker: boolean }

let cacheConnection: Promise<IDBDatabase | null> | null = null;

/** One connection for the whole load, rather than a fresh open for every read and write. */
function openCache(): Promise<IDBDatabase | null> {
  return cacheConnection ??= new Promise(resolve => {
    try {
      const request = indexedDB.open(CACHE_DB, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(CACHE_STORE)) request.result.createObjectStore(CACHE_STORE);
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

async function readCache(key: string): Promise<SpriteBundle | null> {
  const db = await openCache();
  if (!db) return null;
  return new Promise(resolve => {
    try {
      const request = db.transaction(CACHE_STORE, 'readonly').objectStore(CACHE_STORE).get(key);
      request.onsuccess = () => resolve((request.result as SpriteBundle) ?? null);
      request.onerror = () => resolve(null);
    } catch { resolve(null); }
  });
}

/**
 * The atlas fingerprint says whether the game's artwork changed. It cannot say whether *we* changed
 * which sprites we ask for - and when the winter egg was added to the egg list, every cache holding
 * a bundle without it kept serving that bundle until the game happened to reship its atlases. So
 * the request set is hashed into the key too, and adding a sprite invalidates the cache by itself.
 */
function requestSignature(wanted: Set<string>, trimmedWanted: Set<string>): string {
  return hashText(`${[...wanted].sort().join('|')}#${[...trimmedWanted].sort().join('|')}`);
}

/**
 * Writes this fingerprint's bundle and drops every other one's, so the cache cannot grow forever.
 *
 * Eviction only happens when the atlases were actually identified. A load that fell back to the
 * asset version does not know what the artwork is, and letting it sweep would mean one slow request
 * deleted a good bundle and forced a rebuild on the next load as well as its own.
 */
async function writeCache(key: string, value: SpriteBundle, fingerprint: string, evict: boolean): Promise<void> {
  const db = await openCache();
  if (!db) return;
  try {
    const store = db.transaction(CACHE_STORE, 'readwrite').objectStore(CACHE_STORE);
    store.put(value, key);
    if (!evict) return;
    // Other fingerprints are stale artwork; the same stage under a different signature is a stale
    // request set. Both are dead weight the moment this key is written.
    const stalePrefix = key.slice(0, key.lastIndexOf(':') + 1);
    const keys = store.getAllKeys();
    keys.onsuccess = () => {
      for (const existing of keys.result) {
        if (typeof existing !== 'string' || existing === key) continue;
        if (!existing.startsWith(`${fingerprint}:`) || existing.startsWith(stalePrefix)) store.delete(existing);
      }
    };
  } catch {}
}

/**
 * What the cache is really keyed on. The game ships an update most days, but its sprite atlases
 * change far less often, and their filenames are stable rather than content-hashed - so the asset
 * version says nothing about whether the pixels moved. The server does: a HEAD on each atlas gives
 * an ETag or a last-modified date, and hashing those together identifies the artwork itself. An
 * update that only changes code then reuses every decoded sprite.
 *
 * Falls back to the asset version when the headers are unavailable, which is the old behaviour.
 */
async function atlasFingerprint(assetsBase: string, atlasPaths: string[], version: string): Promise<string> {
  if (!atlasPaths.length) return version;
  // Only the atlas JSON is HEADed: the manifest guarantees that path exists, where the image name
  // lives inside the file. A repack changes both, so the JSON is a faithful stand-in for the sheet.
  const stamp = async (path: string): Promise<string> => {
    const response = await fetch(new URL(path, assetsBase).href, { method: 'HEAD' });
    if (!response.ok) return '';
    const etag = response.headers.get('etag') ?? '';
    const modified = response.headers.get('last-modified') ?? '';
    const length = response.headers.get('content-length') ?? '';
    return etag || modified ? `${path}|${etag}|${modified}|${length}` : '';
  };
  try {
    const stamps = await Promise.all([...atlasPaths].sort().map(path => stamp(path).catch(() => '')));
    if (stamps.some(value => !value)) return version;
    return `a${hashText(stamps.join('\n'))}`;
  } catch {
    return version;
  }
}

/**
 * The fingerprint only decides which cache key to look under, so it must never be what keeps
 * sprites off the screen. A slow or hanging request falls back to the asset version and carries on.
 */
function withTimeout(work: Promise<string>, fallback: string, ms: number): Promise<string> {
  let timer = 0;
  return Promise.race([
    work.catch(() => fallback),
    new Promise<string>(resolve => { timer = window.setTimeout(() => resolve(fallback), ms); }),
  ]).finally(() => window.clearTimeout(timer));
}

/** FNV-1a. The fingerprint only has to change when the inputs do, not resist anything. */
function hashText(value: string): string {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) hash = Math.imul(hash ^ value.charCodeAt(index), 16777619);
  return (hash >>> 0).toString(36);
}

/** The transcoder's wasm, downloaded the first time a sheet needs decoding and stored after that. */
function wasmBytes(): Promise<ArrayBuffer> {
  return vendorBytes(BASIS_WASM_URL, __BASIS_WASM_SHA256__);
}

interface SpriteWorker {
  /** The sheet's sprites, or null when the sheet itself could not be fetched or decoded. */
  decode(sheetUrl: string, jobs: CropJob[]): Promise<CropResult[] | null>;
  /**
   * Each pet drawn from the Rive files, and the index of every file that could not be parsed; null
   * when the runtime itself failed.
   */
  rive(source: string, files: Array<{ file: ArrayBuffer; pets: PetArtboards }>): Promise<{ pets: Array<[string, string]>; failed: number[] } | null>;
}

const RGBA8_SHEET = /\.rgba8(?:\.[a-f0-9]+)?\.ktx2(?:\?|$)/;

let workerStart: Promise<SpriteWorker | null> | null = null;

/** The sprite worker, started on first use; null where the page will not run one. */
function spriteWorker(): Promise<SpriteWorker | null> {
  return workerStart ??= startSpriteWorker();
}

async function startSpriteWorker(): Promise<SpriteWorker | null> {
  if (typeof Worker !== 'function' || typeof OffscreenCanvas !== 'function') return null;
  let worker: Worker;
  const url = URL.createObjectURL(new Blob([__SPRITE_WORKER__], { type: 'text/javascript' }));
  try { worker = new Worker(url); } catch { URL.revokeObjectURL(url); return null; }
  const pending = new Map<number, (message: { results?: CropResult[] | null; pets?: Array<[string, string]> | null; failed?: number[] }) => void>();
  let nextId = 0;
  // A strict content policy can refuse the worker without throwing, which surfaces only as an error
  // event - or as nothing at all - so readiness is a reply from the worker, with a deadline.
  const ready = await new Promise<boolean>(resolve => {
    const timer = window.setTimeout(() => resolve(false), 10_000);
    worker.onmessage = event => {
      const message = event.data as { type?: string; id?: number; results?: CropResult[] | null; pets?: Array<[string, string]> | null; failed?: number[] };
      if (message.type === 'ready' || message.type === 'unsupported') { window.clearTimeout(timer); resolve(message.type === 'ready'); return; }
      if (typeof message.id !== 'number') return;
      pending.get(message.id)?.(message);
      pending.delete(message.id);
    };
    worker.onerror = () => { window.clearTimeout(timer); resolve(false); };
    worker.postMessage({ type: 'init' });
  });
  URL.revokeObjectURL(url);
  if (!ready) { worker.terminate(); return null; }
  // A worker that dies mid-load settles what it owed as failures, and later sheets use the fallback.
  worker.onerror = () => {
    workerStart = Promise.resolve(null);
    for (const settle of pending.values()) settle({});
    pending.clear();
    worker.terminate();
  };
  const request = (message: Record<string, unknown>, transfer: Transferable[] = []) =>
    new Promise<{ results?: CropResult[] | null; pets?: Array<[string, string]> | null; failed?: number[] }>(resolve => {
      const id = ++nextId;
      pending.set(id, resolve);
      worker.postMessage({ ...message, id }, transfer);
    });
  // The transcoder is handed over with the first sheet rather than at start-up, so a load that
  // only needs pets never downloads it.
  let basisSent: Promise<boolean> | null = null;
  const sendBasis = () => basisSent ??= wasmBytes().then(wasm => {
    const copy = wasm.slice(0);
    worker.postMessage({ type: 'basis', wasm: copy }, [copy]);
    return true;
  }, () => { basisSent = null; return false; });
  return {
    decode: async (sheetUrl, jobs) => {
      // An rgba8 sheet is read as it is; only a Basis sheet needs the transcoder.
      if (!RGBA8_SHEET.test(sheetUrl) && !await sendBasis()) return null;
      return (await request({ type: 'decode', sheetUrl, jobs })).results ?? null;
    },
    rive: async (source, files) => {
      const reply = await request({ type: 'rive', source, files }, files.map(({ file }) => file));
      return reply.pets ? { pets: reply.pets, failed: reply.failed ?? [] } : null;
    },
  };
}

let decoder: Promise<{ transcoder: BasisTranscoder; rgbaFormat: number }> | null = null;

/** The main-thread fallback's transcoder, built once: the wasm is half a megabyte to compile. */
function basisDecoder(): Promise<{ transcoder: BasisTranscoder; rgbaFormat: number }> {
  // A failure is not cached, so a stage that is retried gets a fresh attempt.
  return decoder ??= createBasisDecoder().catch(error => { decoder = null; throw error; });
}

async function createBasisDecoder(): Promise<{ transcoder: BasisTranscoder; rgbaFormat: number }> {
  // Pinned to the version whose JS glue is bundled here: the two are only compatible as a pair.
  const bytes = await wasmBytes();
  const basis = await BasisUniversal.getInstance(imports => WebAssembly.instantiate(bytes.slice(0), imports as WebAssembly.Imports)) as unknown as BasisInstance;
  // One transcoder reused for every sheet, as the library recommends, rather than one per sheet.
  return { transcoder: basis.createKTX2Transcoder(), rgbaFormat: TranscoderTextureFormat.cTFRGBA32 };
}

async function decodeSheet(url: string): Promise<HTMLCanvasElement | null> {
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const bytes = await response.arrayBuffer();
    const raw = rawKtx2Pixels(bytes);
    if (raw) {
      const canvas = document.createElement('canvas');
      canvas.width = raw.width;
      canvas.height = raw.height;
      canvas.getContext('2d')?.putImageData(raw, 0, 0);
      return canvas;
    }
    const { transcoder, rgbaFormat } = await basisDecoder();
    if (!transcoder.init(new Uint8Array(bytes)) || !transcoder.startTranscoding()) return null;
    const decoded = transcoder.transcodeImageLevel({ format: rgbaFormat, level: 0, layer: 0, face: 0 });
    if (!decoded) return null;
    const canvas = document.createElement('canvas');
    canvas.width = decoded.width;
    canvas.height = decoded.height;
    canvas.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(decoded.data), decoded.width, decoded.height), 0, 0);
    return canvas;
  } catch {
    return null;
  }
}

const fallbackSheets = new Map<string, { sheet: Promise<HTMLCanvasElement | null>; timer: number }>();

/** The fallback's own short-lived sheet cache, the same one the worker keeps on its side. */
function fallbackSheet(url: string): Promise<HTMLCanvasElement | null> {
  let entry = fallbackSheets.get(url);
  if (!entry) {
    entry = { sheet: decodeSheet(url), timer: 0 };
    fallbackSheets.set(url, entry);
  }
  window.clearTimeout(entry.timer);
  entry.timer = window.setTimeout(() => fallbackSheets.delete(url), SHEET_TTL_MS);
  void entry.sheet.then(sheet => { if (!sheet) fallbackSheets.delete(url); });
  return entry.sheet;
}

/**
 * How long a single slice of sprite decoding may hold the main thread. One frame at 60fps is 16ms,
 * so half of that leaves room for the game to keep drawing while sprites are built.
 */
const SLICE_BUDGET_MS = 8;

/**
 * Hands the thread back between slices. `scheduler.postTask` at background priority is the right
 * tool where it exists: it lets anything the player can see go first.
 */
function yieldToBrowser(): Promise<void> {
  return new Promise(resolve => {
    const scheduler = (window as unknown as { scheduler?: { postTask?: (callback: () => void, options?: { priority: string }) => unknown } }).scheduler;
    if (typeof scheduler?.postTask === 'function') scheduler.postTask(() => resolve(), { priority: 'background' });
    else setTimeout(resolve, 0);
  });
}

/**
 * The fallback for pages that refuse the worker: every sprite is cut from the atlas on the main
 * thread, in slices so no single burst holds a frame. The PNG encode itself goes through toBlob,
 * which keeps the compression off the main thread even here.
 */
async function cropFrames(sheet: HTMLCanvasElement, jobs: CropJob[]): Promise<CropResult[]> {
  const results: CropResult[] = [];
  let sliceStarted = performance.now();
  for (const job of jobs) {
    const { width, height, placement } = frameLayout(job.frame, job.trimmed);
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d');
    if (!context) continue;
    drawFrame(context, sheet, job.frame, placement, job.atlasWidth);
    results.push([job.key, job.trimmed, await canvasToDataUrl(canvas)]);
    if (performance.now() - sliceStarted >= SLICE_BUDGET_MS) {
      await yieldToBrowser();
      sliceStarted = performance.now();
    }
  }
  return results;
}

/** The frames in this atlas that are wanted and not already cut from an earlier one. */
function atlasJobs(atlas: AtlasJson, wanted: Set<string>, done: Map<string, string>, trimmed: boolean): CropJob[] {
  const jobs: CropJob[] = [];
  const queued = new Set<string>();
  for (const [name, frame] of Object.entries(atlas.frames ?? {})) {
    const key = normaliseKey(name);
    if (!wanted.has(key) || done.has(key) || queued.has(key)) continue;
    queued.add(key);
    jobs.push({ key, frame, trimmed });
  }
  return jobs;
}

async function loadPetFrames(assetsBase: string, initialPaths: string[], wanted: Set<string>, trimmedWanted: Set<string>): Promise<{ frames: Map<string, string>; trimmed: Map<string, string>; complete: boolean; usedWorker: boolean }> {
  const output = new Map<string, string>();
  const trimmedOutput = new Map<string, string>();
  const pending = new Set(initialPaths);
  const seen = new Set<string>();
  // A transient fetch or decode failure leaves some frames missing. That partial result is fine to
  // show this session, but must never be cached: the cache key does not change when a later load
  // would succeed, so a cached hole is served for good. `complete` gates the write.
  let complete = true;
  let usedWorker = false;
  while (pending.size && (output.size < wanted.size || trimmedOutput.size < trimmedWanted.size)) {
    const jsonPath = pending.values().next().value as string;
    pending.delete(jsonPath);
    if (seen.has(jsonPath)) continue;
    seen.add(jsonPath);
    try {
      const jsonUrl = new URL(jsonPath, assetsBase).href;
      const response = await fetch(jsonUrl);
      if (!response.ok) { complete = false; warn(`Sprite atlas ${fileName(jsonPath)} answered ${response.status}.`); continue; }
      const atlas = await response.json() as AtlasJson;
      // Its related packs are followed whether or not this sheet is needed: what we want may be
      // in one of them.
      for (const related of atlas.meta?.related_multi_packs ?? []) {
        const relatedPath = jsonPath.replace(/[^/]+$/, '') + related.replace(/\.json$/, '') + '.json';
        if (!seen.has(relatedPath)) pending.add(relatedPath);
      }
      // The frame list is in the JSON, so a sheet holding nothing we want is skipped before its
      // image is fetched or transcoded at all.
      const atlasWidth = atlas.meta?.size?.w;
      const jobs = [...atlasJobs(atlas, wanted, output, false), ...atlasJobs(atlas, trimmedWanted, trimmedOutput, true)]
        .map(job => ({ ...job, atlasWidth }));
      if (!jobs.length) continue;
      // The frame coordinates are in full-size atlas space (meta.size). By build 1333 `image` is a
      // half-resolution sheet and the matching full-size one is `fullSizeImage`, so cropping
      // full-size coordinates out of `image` read past the sheet and left every frame in the lower
      // half - all the plants - blank. Prefer the full-size sheet the coordinates belong to.
      // Build 1973 ships no full-size sheet for most packs: the half-size one is the largest, and
      // the smallest pack has only `image`. The crop reads whichever it gets at its own scale.
      const sheetSource = atlas.meta?.fullSizeImage ?? atlas.meta?.halfSizeImage ?? atlas.meta?.image;
      const imageUrl = sheetSource ? new URL(sheetSource, jsonUrl).href : jsonUrl.replace(/\.json$/, '.ktx2');
      const worker = await spriteWorker();
      let results: CropResult[] | null;
      if (worker) {
        usedWorker = true;
        results = await worker.decode(imageUrl, jobs);
      } else {
        const sheet = await fallbackSheet(imageUrl);
        results = sheet ? await cropFrames(sheet, jobs) : null;
      }
      if (!results) {
        complete = false;
        // Either the download failed or the sheet is in a format neither reader knows - the second
        // is what a change like build 1973's looks like. The message names only the sheet, so the
        // same sheet failing in both stages counts up on one entry rather than adding a second.
        warn(`Sprite sheet ${fileName(imageUrl)} could not be downloaded or read; its sprites are missing.`);
        continue;
      }
      for (const [key, trimmed, dataUrl] of results) (trimmed ? trimmedOutput : output).set(key, dataUrl);
    } catch (error) {
      complete = false;
      warn(`Sprite atlas ${fileName(jsonPath)} could not be loaded.`, error);
    }
  }
  return { frames: output, trimmed: trimmedOutput, complete, usedWorker };
}

export async function initPetSprites(): Promise<void> {
  // The first base whose manifest actually answers wins, so a wrong guess costs one failed fetch
  // rather than every sprite on the page.
  spriteCheck('Sprites', 'waiting', 'looking for the game\'s assets');
  const bases = await detectAssetBases();
  if (!bases.length) {
    const detail = 'could not tell where the game\'s assets are served from - no page script has /version/<build>/ in its address';
    spriteCheck('Sprites', 'failed', detail);
    warn(`No sprites: ${detail}.`);
    return;
  }
  let assetsBase: string | null = null;
  let sources: AssetSources | null = null;
  const problems: string[] = [];
  for (const base of bases) {
    const found = await assetSources(base);
    if (found.atlasPaths.length || found.petRive.length) { assetsBase = base; sources = found; break; }
    problems.push(`${base}: ${found.problem ?? `${found.manifest} lists no sprite atlases or pet files`}`);
  }
  if (!assetsBase || !sources) {
    const detail = `no asset list found (${problems.join('; ')})`;
    spriteCheck('Sprites', 'failed', detail);
    warn(`No sprites: ${detail}.`);
    return;
  }
  const version = assetsBase.match(/\/version\/([^/]+)\//)?.[1] ?? 'unknown';
  spriteCheck('Sprites', sources.atlasPaths.length ? 'ok' : 'failed',
    `build ${version}, ${sources.manifest}: ${sources.atlasPaths.length} atlas${sources.atlasPaths.length === 1 ? '' : 'es'}, ${sources.petRive.length} pet file${sources.petRive.length === 1 ? '' : 's'}`);
  if (!sources.atlasPaths.length) warn(`${sources.manifest} lists no sprite atlases; only pets can be drawn.`);
  const species = Object.keys(__PET_CATALOG__);
  const shopCandidates = Object.fromEntries(Object.entries(SHOP_SPRITE_GROUPS).flatMap(([group, itemIds]) =>
    itemIds.map(itemId => [itemId, shopSpriteCandidates(group, itemId)]),
  ));
  const produceCandidates = Object.fromEntries(Object.keys(__PLANT_CATALOG__).map(name => [name, produceSpriteCandidates(name)]));
  const plantCandidates = Object.fromEntries(Object.keys(__PLANT_CATALOG__).map(name => [name, plantSpriteCandidates(name)]));
  const emblemCandidates = Object.fromEntries(Object.entries(EMBLEM_ICON_SPRITES).map(([icon, name]) => [icon, name.includes('/') ? name : `sprite/ui/${name}`]));
  // Tools are shop items, but the pet food panel puts them on screen without any panel being opened,
  // so their frames are wanted by the first pass as well as the deferred one.
  const toolIds = new Set(SHOP_SPRITE_GROUPS.tool);
  const toolCandidates = Object.fromEntries(Object.entries(shopCandidates).filter(([itemId]) => toolIds.has(itemId)));
  const decorIds = new Set(SHOP_SPRITE_GROUPS.decor);

  function pick(candidates: string[], source: Map<string, string>): string | undefined {
    return candidates.map(normaliseKey).map(key => source.get(key)).find(Boolean);
  }

  function mapFrom<T extends string>(entries: Record<T, string[]>, source: Map<string, string>): SpriteMap {
    return Object.fromEntries(Object.entries<string[]>(entries).flatMap(([name, candidates]) => {
      const image = pick(candidates, source);
      return image ? [[name, image]] : [];
    }));
  }

  /** Assigning rather than replacing, so a later stage cannot wipe an earlier one's sprites. */
  function publish(bundle: SpriteBundle): void {
    if (bundle.pet) page.__gardenCompanionPetSprites = { ...page.__gardenCompanionPetSprites, ...bundle.pet };
    if (bundle.produce) page.__gardenCompanionProduceSprites = { ...page.__gardenCompanionProduceSprites, ...bundle.produce };
    if (bundle.shop) page.__gardenCompanionShopSprites = { ...page.__gardenCompanionShopSprites, ...bundle.shop };
    if (bundle.plant) page.__gardenCompanionPlantSprites = { ...page.__gardenCompanionPlantSprites, ...bundle.plant };
    if (bundle.emblem) page.__gardenCompanionEmblemSprites = { ...page.__gardenCompanionEmblemSprites, ...bundle.emblem };
    if (bundle.mutation) page.__gardenCompanionMutationSprites = { ...page.__gardenCompanionMutationSprites, ...bundle.mutation };
    if (bundle.weather) page.__gardenCompanionWeatherSprites = { ...page.__gardenCompanionWeatherSprites, ...bundle.weather };
    page.__gardenCompanionPetSpritesReady?.();
  }

  async function loadSources(): Promise<AssetSources> {
    return sources ??= await assetSources(assetsBase!);
  }

  /**
   * Both stages share one fingerprint, so the HEAD requests are made once per page load. `identified`
   * is false when we fell back to the asset version, which is what keeps a degraded load from
   * evicting a bundle it cannot prove is stale.
   */
  let fingerprint: Promise<{ key: string; identified: boolean }> | null = null;
  function loadFingerprint(): Promise<{ key: string; identified: boolean }> {
    return fingerprint ??= (async () => {
      const { atlasPaths, petRive } = await loadSources();
      const atlases = await withTimeout(atlasFingerprint(assetsBase!, atlasPaths, version), version, 2_000);
      // The pet files' names carry a hash of their contents, so new pet art - or pets moving between
      // files, which is what left every pet missing on build 1940 - is a new key without a request.
      const pets = petRive.length ? `-r${hashText(petRive.map(file => file.url).sort().join('\n'))}` : '';
      return { key: `${atlases}${pets}`, identified: atlases !== version };
    })();
  }

  /**
   * Only the player's own pets and the crops they grow are wanted while the game is starting. Shop
   * icons, decor, growing plants and the panel's own iconography are not on screen until a panel is
   * opened, so they are a second stage that nothing pays for unless it is asked for.
   */
  function essentialRequest(): { wanted: Set<string>; trimmedWanted: Set<string> } {
    return {
      wanted: new Set([
        ...species.map(name => normaliseKey(`sprite/pet/${name}`)),
        // The pet food panel offers a Hunger Potion beside every crop, and it opens over the pets
        // rather than from the panel the deferred stage waits on - so left there the potion was the
        // one option in the row with no icon.
        ...Object.values(toolCandidates).flat().map(normaliseKey),
      ]),
      trimmedWanted: new Set([
        ...Object.values(produceCandidates).flat().map(normaliseKey),
        // Five icons, decoded with the first pass rather than the deferred one. The weather timer
        // shows them without any panel being opened, and the deferred stage waits for one - so left
        // there they were missing for anyone who never opens the panel at all.
        ...Object.values(WEATHER_ICON_CANDIDATES).map(normaliseKey),
      ]),
    };
  }

  async function decodeEssential(): Promise<StageResult> {
    const { atlasPaths, petRive } = await loadSources();
    const { wanted, trimmedWanted } = essentialRequest();
    const { frames, trimmed, complete: atlasComplete, usedWorker } = atlasPaths.length
      ? await loadPetFrames(assetsBase!, atlasPaths, wanted, trimmedWanted)
      : { frames: new Map<string, string>(), trimmed: new Map<string, string>(), complete: false, usedWorker: false };
    // The sheets this pass just decoded are still held, so the panel's sprites are cut from them now
    // rather than transcoding every sheet again when a panel first opens. Only worth it when the
    // worker is doing the cutting; on the main thread it would put that work back on startup.
    if (usedWorker) void runStage('deferred');
    let riveComplete = true;
    const missing = () => species.filter(name => !frames.has(normaliseKey(`sprite/pet/${name}`)));
    const draw = async (files: PetFileJob[]) => {
      if (!files.length) return;
      const drawn = await petFrames(files);
      for (const [key, image] of drawn.frames) frames.set(key, image);
      // A file that failed outright, not one pet timing out, leaves its pets missing - not a bundle
      // worth persisting.
      if (!drawn.complete) riveComplete = false;
    };
    // A file of one pet is only fetched for a pet the atlas did not already have.
    const atlasLess = new Set(missing());
    await draw(petRive.flatMap(file => (file.species && atlasLess.has(file.species) ? [{ url: file.url, pets: [[file.species, file.species]] as PetArtboards, own: true }] : [])));
    // Each combined file is only asked for the pets nothing before it drew.
    for (const file of petRive) {
      if (file.species) continue;
      const left = missing();
      if (!left.length) break;
      await draw([{ url: file.url, pets: left.map(name => [name, PET_ARTBOARD_NAMES[name] ?? name]), own: false }]);
    }
    return {
      complete: atlasComplete && riveComplete,
      usedWorker,
      bundle: {
        pet: Object.fromEntries(species.flatMap(name => {
          const image = frames.get(normaliseKey(`sprite/pet/${name}`));
          return image ? [[name, image]] : [];
        })),
        produce: mapFrom(produceCandidates, trimmed),
        // Into the shop map, which is where everything reads a tool icon from.
        shop: mapFrom(toolCandidates, frames),
        weather: mapFrom(Object.fromEntries(Object.entries(WEATHER_ICON_CANDIDATES).map(([id, candidate]) => [id, [candidate]])), trimmed),
      },
    };
  }

  function deferredRequest(): { wanted: Set<string>; trimmedWanted: Set<string> } {
    return {
      wanted: new Set(Object.entries(shopCandidates)
        .filter(([itemId]) => !decorIds.has(itemId)).flatMap(([, candidates]) => candidates).map(normaliseKey)),
      trimmedWanted: new Set([
        ...Object.values(plantCandidates).flat().map(normaliseKey),
        ...Object.values(emblemCandidates).map(normaliseKey),
        ...Object.values(MUTATION_ICON_CANDIDATES).map(normaliseKey),
        ...Object.entries(shopCandidates).filter(([itemId]) => decorIds.has(itemId)).flatMap(([, candidates]) => candidates).map(normaliseKey),
      ]),
    };
  }

  async function decodeDeferred(): Promise<StageResult> {
    const { atlasPaths } = await loadSources();
    const { wanted, trimmedWanted } = deferredRequest();
    const { frames, trimmed, complete, usedWorker } = atlasPaths.length
      ? await loadPetFrames(assetsBase!, atlasPaths, wanted, trimmedWanted)
      : { frames: new Map<string, string>(), trimmed: new Map<string, string>(), complete: false };
    return {
      complete,
      usedWorker: usedWorker === true,
      bundle: {
        shop: Object.fromEntries(Object.entries(shopCandidates).flatMap(([itemId, candidates]) => {
          const image = pick(candidates, decorIds.has(itemId) ? trimmed : frames);
          return image ? [[itemId, image]] : [];
        })),
        plant: mapFrom(plantCandidates, trimmed),
        emblem: mapFrom(Object.fromEntries(Object.entries(emblemCandidates).map(([icon, candidate]) => [icon, [candidate]])), trimmed),
        mutation: mapFrom(Object.fromEntries(Object.entries(MUTATION_ICON_CANDIDATES).map(([id, candidate]) => [id, [candidate]])), trimmed),
      },
    };
  }

  /** What each stage is asked for, by the map it publishes into and the names in it. */
  const stageWants: Record<string, Record<string, string[]>> = {
    essential: {
      pet: species,
      produce: Object.keys(produceCandidates),
      shop: Object.keys(toolCandidates),
      weather: Object.keys(WEATHER_ICON_CANDIDATES),
    },
    deferred: {
      shop: Object.keys(shopCandidates),
      // A species with no growing-plant art of its own is not asked for.
      plant: Object.entries(plantCandidates).flatMap(([name, candidates]) => (candidates.length ? [name] : [])),
      emblem: Object.keys(emblemCandidates),
      mutation: Object.keys(MUTATION_ICON_CANDIDATES),
    },
  };
  const STAGE_CHECK_NAMES: Record<string, string> = { essential: 'Sprites (startup)', deferred: 'Sprites (panels)' };

  /**
   * How much of a stage arrived, as a check. A few gaps are normal - items listed ahead of a release
   * have no art yet - so the check only fails when a whole group came back empty, which is what a
   * broken load looks like (every pet on build 1940, everything on 1973).
   */
  function reportStage(stage: string, bundle: SpriteBundle, source: string): void {
    let found = 0;
    let wantedTotal = 0;
    const missing: string[] = [];
    const emptyGroups: string[] = [];
    for (const [group, names] of Object.entries(stageWants[stage] ?? {})) {
      const have = bundle[group] ?? {};
      const absent = names.filter(name => !have[name]);
      wantedTotal += names.length;
      found += names.length - absent.length;
      if (names.length && absent.length === names.length) emptyGroups.push(group);
      missing.push(...absent.map(name => `${group} ${name}`));
    }
    const shown = missing.slice(0, 6).join(', ');
    const more = missing.length > 6 ? ` +${missing.length - 6} more` : '';
    const detail = `${found}/${wantedTotal} from ${source}${emptyGroups.length ? `; none for ${emptyGroups.join(', ')}` : ''}${missing.length ? `; missing ${shown}${more}` : ''}`;
    spriteCheck(STAGE_CHECK_NAMES[stage] ?? `Sprites (${stage})`, emptyGroups.length ? 'failed' : 'ok', detail);
    if (emptyGroups.length) warn(`${stage} sprites: none loaded for ${emptyGroups.join(', ')}.`);
  }

  const stages: Record<string, () => Promise<StageResult>> = { essential: decodeEssential, deferred: decodeDeferred };
  const requests: Record<string, () => { wanted: Set<string>; trimmedWanted: Set<string> }> = { essential: essentialRequest, deferred: deferredRequest };
  const running = new Map<string, Promise<void>>();

  function runStage(stage: string): Promise<void> {
    const existing = running.get(stage);
    if (existing) return existing;
    const task = (async () => {
      const started = performance.now();
      const done = (source: string) => console.log(`[Garden Companion] ${stage} sprites loaded from ${source} in ${Math.round(performance.now() - started)}ms.`);
      try {
        const { key: rawFingerprint, identified } = await loadFingerprint();
        // Bumped when a caching bug means old entries may be wrong: `s2` retires every bundle written
        // before partial decodes stopped being cached, which had left some users with a permanently
        // missing pet sprite. `s3` retires bundles cropped from the half-size sheet, which decoded
        // cleanly and so were cached with every lower-half frame (the plants) blank. `s4` retires bundles
        // from before the Halloween pets' Rive file was read, cached complete with those pets missing.
        // `s5` retires bundles from build 1940 on, cached complete with every current pet missing after
        // the pets moved to a file each. The tag rides on the fingerprint so eviction still matches by
        // prefix.
        const fingerprintKey = `s5-${rawFingerprint}`;
        const request = requests[stage]();
        const key = `${fingerprintKey}:${stage}:${requestSignature(request.wanted, request.trimmedWanted)}`;
        // A cache hit skips the atlas fetch, the transcode and every PNG encode outright.
        const cached = await readCache(key);
        if (cached) { publish(cached); done('the cache'); reportStage(stage, cached, 'the cache'); return; }
        spriteCheck(STAGE_CHECK_NAMES[stage] ?? `Sprites (${stage})`, 'waiting', 'decoding');
        const result = await stages[stage]();
        const { bundle, complete } = result;
        publish(bundle);
        done(result.usedWorker ? 'the worker' : 'the main thread');
        reportStage(stage, bundle, result.usedWorker ? 'the worker' : 'the main thread');
        // Only a clean decode is persisted. A partial one still shows this session, but leaving it
        // out of the cache means the next load retries rather than serving the hole for good.
        if (complete) void writeCache(key, bundle, fingerprintKey, identified);
      } catch (error) {
        running.delete(stage);
        warn(`${stage} sprites could not be loaded.`, error);
        spriteCheck(STAGE_CHECK_NAMES[stage] ?? `Sprites (${stage})`, 'failed', `could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
      }
    })();
    running.set(stage, task);
    return task;
  }

  page.__gardenCompanionLoadSpriteGroup = (group?: string) => void runStage(group === 'essential' ? 'essential' : 'deferred');
  await runStage('essential');
}
