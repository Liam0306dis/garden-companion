import { basename } from 'node:path';
import { readSnapshot, type Snapshot } from './bundle-snapshot.js';

/** The game catalogs the build bakes into the script, scraped from a captured bundle. */

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Which part of an edge a decor fills: string lights run along it, lanterns and windchimes hang. */
export type EdgePart = 'line' | 'hanging';

/** What a journal species milestone pays: an item (by its eggId, toolId, decorId or seed species) or currency. */
export type JournalReward =
  | { kind: 'eggs' | 'tools' | 'decor' | 'seeds'; id: string; quantity: number }
  | { kind: 'coins' | 'dust'; amount: number };
export type JournalRewards = Record<'produce' | 'pets', Record<string, Record<string, JournalReward>>>;

/**
 * The milestone reward tables (2315), by species then milestone. They sit beside the step lists in
 * one chunk, written with small helpers:
 *   var R=(e,t=1)=>({kind:`eggs`,eggId:e,quantity:t}),z=..., Jl=e=>({kind:`decor`,...}), Yl=e=>({kind:`coins`,amount:e}),
 *   Zl={Carrot:{5:R(`CommonEgg`),10:R(`CommonEgg`,3)},...}, Ql={Worm:{2:z(`ReplenishPotion`,3),...},...}
 *   function $l(e,t){return(Kl(e)?Zl[e]:Ql[e])[t]}
 * The helpers and tables are read from that chunk alone, since their minified names are reused
 * elsewhere. Empty when the layout is not recognised; the build warns about that.
 */
export function journalRewardsFrom(files: Map<string, string>): JournalRewards {
  for (const text of files.values()) {
    const picker = text.match(/return\(([\w$]+)\(e\)\?([\w$]+)\[e\]:([\w$]+)\[e\]\)\[t\]/);
    if (!picker) continue;
    const kindOf = new Map<string, JournalReward['kind']>();
    for (const helper of text.matchAll(/([\w$]+)=(?:\(e,t=1\)|e)=>\(\{kind:`(eggs|tools|decor|seeds|coins|dust)`/g)) {
      kindOf.set(helper[1], helper[2] as JournalReward['kind']);
    }
    const table = (name: string): Record<string, Record<string, JournalReward>> => {
      const start = text.search(new RegExp(`[,\\s;]${escapeRegExp(name)}=\\{`));
      if (start < 0) return {};
      const open = text.indexOf('{', start);
      let depth = 0;
      let end = open;
      for (; end < text.length; end++) {
        if (text[end] === '{') depth++;
        else if (text[end] === '}' && --depth === 0) break;
      }
      const out: Record<string, Record<string, JournalReward>> = {};
      for (const [, species, steps] of text.slice(open + 1, end).matchAll(/([A-Za-z]\w*):\{([^{}]*)\}/g)) {
        for (const [, milestone, helper, args] of steps.matchAll(/(\d+):([\w$]+)\(([^()]*)\)/g)) {
          const kind = kindOf.get(helper);
          const id = args.match(/`([^`]*)`/)?.[1];
          const number = Number(args.replace(/`[^`]*`,?/, '') || 1);
          if (!kind || !Number.isFinite(number)) continue;
          (out[species] ??= {})[milestone] = kind === 'coins' || kind === 'dust' ? { kind, amount: number }
            : id ? { kind, id, quantity: number } : (undefined as never);
        }
      }
      return out;
    };
    return { produce: table(picker[2]), pets: table(picker[3]) };
  }
  return { produce: {}, pets: {} };
}

export interface BundleCatalogs {
  /** Which capture the catalogs came from. Reported on every build: a shape change in the newest
   * bundle drops silently through to an older one, and the numbers alone look perfectly healthy. */
  source: string;
  abilities: string[];
  abilityDetails: Record<string, { name: string; trigger?: string; baseProbability?: number; baseParameters?: Record<string, number> }>;
  pets: Record<string, { name: string; maxHunger: number; maxScale: number; hoursToMature: number; diet: string[]; rarity: string ; abilities: string[]; nocturnal: boolean }>;
  plants: Record<string, { crop: { name: string; baseSellPrice: number; baseWeight?: number; maxSizeMultiplier?: number; baseTileScale?: number; sprite: string }; plantLabel?: string; plantSprite?: string; slotOffset?: { x: number; y: number }; slots: number; regrows: boolean; rarity: string; slotSpecies?: string[]; component?: boolean; cropsPerSeed?: [min: number, max: number] }>;
  eggs: Record<string, { name: string; spawnWeights: Record<string, number>; pityThresholds: Record<string, number> }>;
  abilityColours: Record<string, string>;
  mutations: Record<string, { name: string; group: string; coinMultiplier: number; sprite: string }>;
  decor: Record<string, { name: string; rarity: string; rotates: boolean; sprite: string; mountable?: boolean; edge?: EdgePart }>;
  /** Tools the game caps at a number held in the inventory (maxInventoryQuantity), by tool id. */
  toolLimits: Record<string, number>;
  journalRewards: JournalRewards;
}

/**
 * Reads the catalogs out of the newest snapshot whose shape still matches, falling back through
 * older ones. The game moves its catalogs between chunks (and, since build 1324, splits them across
 * several) between releases, so each snapshot is searched as one joined string rather than assuming
 * a filename.
 */
export async function catalogsFromSnapshots(dirs: string[]): Promise<BundleCatalogs> {
  for (const dir of dirs) {
    const snapshot = await readSnapshot(dir);
    const directory = basename(dir);
    // Build 1324 split the catalogs across chunks - abilities, pets and eggs stayed in the chunk
    // with innateAbilityWeights, while plants, mutations, decor and tools moved to another. So the
    // whole snapshot is searched as one string rather than a single file: every regex here is
    // anchored on its own `id:{...}` entry, so joining the chunks cannot make an entry match across
    // a boundary, and object keys collapse any entry that happens to appear in two chunks.
    {
      const bundle = [...snapshot.files.values()].join('\n');
      if (!bundle.includes('innateAbilityWeights')) continue;
      // Plant abilities (binders, Thunderbloom) have no `trigger` since build 2353, only baseParameters.
      const matches = [...bundle.matchAll(/([A-Za-z][A-Za-z0-9_]+):\{name:`([^`]+)`,(?=trigger:|baseParameters:)(?:trigger:`([^`]+)`)?(?:,?baseProbability:([0-9.e+-]+))?(?:,?baseParameters:\{([^}]*)\})?/g)];
      if (matches.length > 0) {
        const abilityDetails = Object.fromEntries(matches.map(match => {
          const baseParameters = Object.fromEntries(
            [...(match[5] || '').matchAll(/([A-Za-z][A-Za-z0-9_]*):([0-9.e+-]+)/g)]
              .map(parameter => [parameter[1], Number(parameter[2])]),
          );
          return [match[1], {
            name: match[2],
            ...(match[3] ? { trigger: match[3] } : {}),
            ...(match[4] ? { baseProbability: Number(match[4]) } : {}),
            ...(Object.keys(baseParameters).length ? { baseParameters } : {}),
          }];
        }));
        // The leading sprite field comes and goes between releases and nothing here reads it, so a
        // pet entry is matched with or without it. Boolean flags (`isRideable:!0`) can
        // sit before the hunger cost or before maxScale, so those are skipped too.
        const petMatches = [...bundle.matchAll(/([A-Za-z][A-Za-z0-9_]+):\{(?:sprite:[A-Za-z_$]+\.Pet\.([A-Za-z][A-Za-z0-9_]+),)?name:`([^`]+)`,(?:[A-Za-z]+:![01],)*coinsToFullyReplenishHunger:([0-9.e+-]+),innateAbilityWeights:\{[^}]*\},(?:[A-Za-z]+:![01],)*maxScale:([0-9.e+-]+),.*?hoursToMature:([0-9.e+-]+),rarity:[A-Za-z_$]+\.([A-Za-z]+).{0,300}?diet:\[([^\]]*)\]/g)];
        if (!petMatches.length) continue;
        // Which abilities each species can roll at hatch. Captured separately rather than by adding
        // a group to the pet pattern above, which would renumber every field that follows it.
        const petAbilityWeights = new Map([...bundle.matchAll(
          /([A-Za-z][A-Za-z0-9_]+):\{(?:sprite:[A-Za-z_$]+\.Pet\.[A-Za-z][A-Za-z0-9_]+,)?name:`[^`]+`,(?:[A-Za-z]+:![01],)*coinsToFullyReplenishHunger:[0-9.e+-]+,innateAbilityWeights:\{([^}]*)\}/g)]
          .map(match => [match[1], [...match[2].matchAll(/([A-Za-z][A-Za-z0-9_]*):/g)].map(entry => entry[1])]));
        // Nocturnal pets (`isNocturnal:!0`, build 1847) gain strength at night. Captured on its own, like
        // the weights: the flag sits between the weights and the end of the entry, which holds no braces.
        const nocturnalPets = new Set([...bundle.matchAll(
          /([A-Za-z][A-Za-z0-9_]+):\{(?:sprite:[A-Za-z_$]+\.Pet\.[A-Za-z][A-Za-z0-9_]+,)?name:`[^`]+`,(?:[A-Za-z]+:![01],)*coinsToFullyReplenishHunger:[0-9.e+-]+,innateAbilityWeights:\{[^}]*\}[^{}]*?isNocturnal:!0/g)]
          .map(match => match[1]));
        // Build 1291 put a `name` field ahead of `seed`, so it is matched optionally.
        // A crop's `maxSizeMultiplier` is optionally preceded by `baseTileScale`. Some crops (Clover,
        // Milkcap, the seasonals) carry maxSizeMultiplier with no baseTileScale, so that field is
        // optional or those crops drop out of the catalog entirely. match[8] is the optional
        // baseTileScale, match[9] the maxSizeMultiplier. Build 1804 dropped `baseWeight` from every
        // crop, so match[7] is optional and the weight readouts hide themselves without it.
        const plantMatches = [...bundle.matchAll(/([A-Za-z][A-Za-z0-9_]+):\{(?:name:`[^`]*`,)?seed:\{(.*?)\},plant:\{(.*?)\},crop:\{sprite:[A-Za-z_$]+\.[A-Za-z]+\.([A-Za-z][A-Za-z0-9_]*),name:`([^`]+)`,baseSellPrice:([0-9.e+-]+)(?:,baseWeight:([0-9.e+-]+))?.*?(?:baseTileScale:([0-9.e+-]+),)?maxSizeMultiplier:([0-9.e+-]+)/g)];
        if (!plantMatches.length) continue;
        // The pity block follows the weights closely, and is captured with a tight bound rather
        // than a lazy run so a missing one cannot reach forward into the next egg's. Optional: an
        // egg without one must still be caught, or the whole bundle would fall to the fallback.
        const eggMatches = [...bundle.matchAll(/([A-Za-z][A-Za-z0-9_]+):\{sprite:[A-Za-z_$]+\.Pet\.[A-Za-z0-9_]+,name:`([^`]+)`,.*?faunaSpawnWeights:\{([^}]*)\}(?:.{0,120}?speciesPityThresholdPulls:\{([^}]*)\})?/g)];
        if (!eggMatches.length) continue;
        const pets = Object.fromEntries(petMatches.map(match => [match[1], {
          name: match[3],
          maxHunger: Number(match[4]),
          maxScale: Number(match[5]),
          hoursToMature: Number(match[6]),
          rarity: match[7],
          diet: [...match[8].matchAll(/`([^`]+)`/g)].map(entry => entry[1]),
          abilities: petAbilityWeights.get(match[1]) ?? [],
          nocturnal: nocturnalPets.has(match[1]),
        }]));
        // Build 1778 moved where each crop hangs on a plant out of the plant catalog into a layout
        // table of its own (`Apple:{randomRotation:!0,slots:[{x,y,rotation},...]}`), keyed by species.
        const slotLayouts = new Map([...bundle.matchAll(
          /([A-Za-z][A-Za-z0-9_]*):\{randomRotation:![01],slots:\[\{x:(-?[0-9.e+-]+),y:(-?[0-9.e+-]+)/g)]
          .map(match => [match[1], { x: Number(match[2]), y: Number(match[3]) }]));
        const plantRows = plantMatches.map(match => {
          const plantBlock = match[3];
          // Patch plants (clover, snowdrop, daisies, cattail) hold slotCapacity plants on one tile.
          const capacity = Number(plantBlock.match(/slotCapacity:([0-9]+)/)?.[1] || 0);
          // Since build 1778 a plant's slots are built by a helper, `growSlots:P(7)`, or a spread of
          // them when some slots differ (`[...P(4,{speciesOverride:...}),...P(12)]`), in place of a
          // literal list of offsets. Each call is expanded in order so slot ids still line up.
          const growSlots = [...(plantBlock.match(/growSlots:(\[[^\]]*\]|[A-Za-z_$][\w$]*\([^)]*\))/)?.[1] || '')
            .matchAll(/[A-Za-z_$][\w$]*\(([0-9]+)(?:,\{([^{}]*)\})?\)/g)]
            .flatMap(call => Array<string>(Number(call[1])).fill(call[2]?.match(/speciesOverride:`([A-Za-z0-9_]+)`/)?.[1] || ''));
          // Before 1778 the offsets were listed literally, one `{x:...}` per slot.
          const offsetSlots = [...plantBlock.matchAll(/\{x:[^{}]*?\}/g)]
            .map(offset => offset[0].match(/speciesOverride:`([A-Za-z0-9_]+)`/)?.[1] || '');
          const slotList = growSlots.length ? growSlots : offsetSlots;
          return {
            species: match[1],
            seedSprite: match[2].match(/sprite:[A-Za-z_$]+\.Seed\.([A-Za-z0-9_]+)/)?.[1] || '',
            capacity,
            // A slot can override its species (Thunderspire grows stormcaps in four of its slots).
            slotSpecies: slotList,
            entry: {
              // The crop's own display name, which is often not its species id: DawnCelestial is
              // a Dawnbinder Bulb and ThunderCelestialShroomPlant is a Stormcap.
              crop: {
                name: match[5], baseSellPrice: Number(match[6]), sprite: match[4],
                ...(match[7] ? { baseWeight: Number(match[7]) } : {}),
                ...(match[8] ? { baseTileScale: Number(match[8]) } : {}),
                maxSizeMultiplier: Number(match[9]),
              },
              // What the game calls the plant rather than its crop, which is the only name a patch
              // has: a daisy patch grows daisies and purple daisies, and neither crop names the tile.
              plantLabel: plantBlock.match(/name:`([^`]+)`/)?.[1] || '',
              // The growing plant is a different atlas frame from its harvested crop, and some
              // callers want the plant: a Starweaver crop looks nothing like a Starweaver.
              plantSprite: plantBlock.match(/sprite:[A-Za-z_$]+\.Plant\.([A-Za-z0-9_]+)/)?.[1] || '',
              // Where the game hangs the first crop on the plant, as a fraction of a 256 tile from
              // its centre. Anything drawing a plant with its fruit needs the real mount point.
              slotOffset: (() => {
                const first = plantBlock.match(/slotOffsets:\[\{x:(-?[0-9.e+-]+),y:(-?[0-9.e+-]+)/);
                return first ? { x: Number(first[1]), y: Number(first[2]) } : slotLayouts.get(match[1]);
              })(),
              slots: Math.max(1, capacity || slotList.length),
              // How many crops one seed adds to a patch (a Foxfire Spore plants 5 to 7), which is not
              // the patch's capacity: food planning counts seeds by this.
              ...(capacity ? { cropsPerSeed: [
                Number(plantBlock.match(/slotCountMin:([0-9]+)/)?.[1] || 1),
                Number(plantBlock.match(/slotCountMax:([0-9]+)/)?.[1] || 1),
              ] as [number, number] } : {}),
              regrows: /harvestType:[A-Za-z_$]+\.Multiple/.test(plantBlock),
              rarity: match[2].match(/rarity:[A-Za-z_$]+\.([A-Za-z]+)/)?.[1] || 'Common',
            } as BundleCatalogs['plants'][string],
          };
        });
        // Rare patch variants (four-leaf clover, purple daisy) grow inside their parent patch and
        // carry no capacity of their own, so they inherit it from the plant sharing their seed.
        const capacityBySeed = new Map(plantRows.filter(row => row.capacity).map(row => [row.seedSprite, row.capacity]));
        for (const row of plantRows) {
          if (!row.capacity && row.seedSprite && capacityBySeed.has(row.seedSprite)) {
            row.entry.slots = capacityBySeed.get(row.seedSprite)!;
          }
        }
        // The seed is not always shared: Witchfire grows in a foxfire patch from a Mushroom spore. The
        // game lists each patch with the rare crop that grows in it, so that list settles the rest.
        const capacityBySpecies = new Map(plantRows.filter(row => row.capacity).map(row => [row.species, row.capacity]));
        for (const pair of bundle.matchAll(/\{patchSpeciesId:`([A-Za-z0-9_]+)`,rareCropSpeciesId:`([A-Za-z0-9_]+)`\}/g)) {
          const rare = plantRows.find(row => row.species === pair[2]);
          const capacity = capacityBySpecies.get(pair[1]);
          if (rare && !rare.capacity && capacity) rare.entry.slots = capacity;
        }
        // Species that only exist inside another plant's slots are not separately plantable.
        const componentSpecies = new Set(plantRows.flatMap(row => row.slotSpecies.filter(Boolean)));
        for (const row of plantRows) {
          if (row.slotSpecies.some(Boolean)) row.entry.slotSpecies = row.slotSpecies;
          if (componentSpecies.has(row.species)) row.entry.component = true;
        }
        const plants = Object.fromEntries(plantRows.map(row => [row.species, row.entry]));
        // How many pulls without a species before the game guarantees it. Usually one species per
        // egg, but the Amber Egg has two at different thresholds - so this is read rather than
        // inferred from the spawn weights, which would name the rarer one and the wrong number.
        // Thresholds are written as a shared minified constant (`var L=40`) as often as a literal,
        // so an identifier is resolved against the bundle rather than dropped. Minified names are
        // reused across the concatenated files (another chunk declares `E=4294967295`), so the
        // declaration nearest before the egg table is the one in scope, not the first in the bundle.
        const pityValue = (raw: string, at: number): number => {
          const literal = Number(raw);
          if (Number.isFinite(literal)) return literal;
          const declarations = [...bundle.slice(0, at).matchAll(new RegExp(`(?:^|[^A-Za-z0-9_$.])${escapeRegExp(raw)}=([0-9]+)(?![0-9.])`, 'g'))];
          return declarations.length ? Number(declarations[declarations.length - 1][1]) : 0;
        };
        const eggs = Object.fromEntries(eggMatches.map(match => [match[1], {
          name: match[2],
          spawnWeights: Object.fromEntries([...match[3].matchAll(/([A-Za-z][A-Za-z0-9_]*):([0-9.e+-]+)/g)].map(entry => [entry[1], Number(entry[2])])),
          pityThresholds: Object.fromEntries([...(match[4] || '').matchAll(/([A-Za-z][A-Za-z0-9_]*):([A-Za-z0-9_$.]+)/g)]
            .map(entry => [entry[1], pityValue(entry[2], match.index ?? bundle.length)])
            .filter(([, threshold]) => Number(threshold) > 0)),
        }]));
        // Mutations carry a display name that differs from their id (Dawncharged shows as Dawnbound)
        // and a group; only one mutation from each group can be on a crop at a time.
        const mutations = Object.fromEntries([...bundle.matchAll(
          /([A-Za-z][A-Za-z0-9_]*):\{name:`([^`]+)`,baseChance:[0-9.e+-]+,coinMultiplier:([0-9.]+),group:`([A-Za-z]+)`(?:,sprite:[A-Za-z_$]+\.Mutation\.([A-Za-z0-9_]+))?/g)]
          .map(match => [match[1], { name: match[2], group: match[4], coinMultiplier: Number(match[3]), sprite: match[5] || match[1] }]));
        if (Object.keys(mutations).length < 8) continue;
        // Build 1019 renamed decor's sprite field to art, which matched nothing and quietly sent the
        // whole bundle to the fallback below - so both spellings are accepted. The same build gave
        // animated decor a Rive artboard in place of an atlas reference, so the field is captured
        // whole and the id picked out of whichever shape arrived.
        // canDisplayCrop marks decor that can show a harvested crop on top (pedestals, stools).
        // edgePlacement marks decor that goes on the edge between two tiles. It takes the place of
        // rotationVariants, such decor can only go on an edge, and its part says which half of the
        // edge it fills: string lights are a `line`, lanterns and windchimes are `hanging`, and an
        // edge holds one of each.
        const decor = Object.fromEntries([...bundle.matchAll(
          /([A-Za-z][A-Za-z0-9_]*):\{(?:sprite|art):([A-Za-z_$]+\.Decor\.[A-Za-z0-9_]+|\{artboardName:`[A-Za-z0-9_]+`\}),((?:rotationVariants:\{.*?\},)?)((?:edgePlacement:\{[^{}]*\},)?)name:`([^`]+)`([^{}]*?)rarity:[A-Za-z_$]+\.([A-Za-z]+)([^{}]*)/g)]
          .map(match => [match[1], {
            name: match[5],
            rarity: match[7],
            rotates: Boolean(match[3]),
            sprite: decorSpriteId(match[2]),
            ...(/canDisplayCrop:!0/.test(match[6] + match[8]) ? { mountable: true } : {}),
            ...(match[4] ? { edge: (/part:`line`/.test(match[4]) ? 'line' : 'hanging') as EdgePart } : {}),
          }]));
        if (Object.keys(decor).length < 10) continue;
        const abilityColours = abilityColoursFromSnapshot(snapshot);
        // Only tools carry a cap - the game's own max-quantity check returns nothing for any other
        // item type. Matched within one catalog entry, so a cap is never pinned on its neighbour.
        const toolLimits = Object.fromEntries([...bundle.matchAll(
          /([A-Za-z][A-Za-z0-9_]*):\{sprite:[A-Za-z_$]+\.Item\.[A-Za-z0-9_]+,[^{}]*?maxInventoryQuantity:(\d+)/g)]
          .map(match => [match[1], Number(match[2])]));
        return { source: directory, abilities: Object.keys(abilityDetails).sort(), abilityDetails, pets, plants, eggs, abilityColours, mutations, decor, toolLimits, journalRewards: journalRewardsFrom(snapshot.files) };
      }
    }
  }
  throw new Error('No ability catalog was found in the captured game bundles. Run `npm run check-bundle` to capture a fresh one.');
}


function formatPercent(offset: number): string {
  return `${Number((offset * 100).toFixed(2))}%`;
}

/**
 * The game builds its gradient line the same way CSS does - clockwise from "to top", through the
 * centre, length |w sin0| + |h cos0| - so an angle carries straight over. It first mirrors any angle
 * whose sine and cosine share a sign, which is what collapses the rainbow granter's declared 45
 * degrees onto the same top-left to bottom-right diagonal as everything else.
 */
function gradientAngle(angleDegrees: number): number {
  const radians = angleDegrees * Math.PI / 180;
  return Math.sin(radians) * Math.cos(radians) > 1e-6 ? 180 - angleDegrees : angleDegrees;
}

/**
 * The art id from either shape a decor entry uses: an atlas reference like `NS.Decor.SmallRock`, or
 * the Rive artboard that animated decor carries instead. Both name the same sprite in the end.
 */
function decorSpriteId(descriptor: string): string {
  return descriptor.match(/artboardName:`([A-Za-z0-9_]+)`/)?.[1] ?? descriptor.split('.').pop() ?? '';
}

/**
 * The game colours each ability chip through a switch in its store chunk. Read it from the captured
 * bundle so our chips match the game exactly.
 */
function abilityColoursFromSnapshot(snapshot: Snapshot): Record<string, string> {
  for (const chunk of snapshot.files.values()) {
    const colours: Record<string, string> = {};
    // The gradient abilities (the Rainbow and Gold granters) hold their stops in a hoisted constant
    // that the switch returns by name, so those are collected first and resolved below.
    const gradients: Record<string, string> = {};
    for (const match of chunk.matchAll(/([A-Za-z_$][A-Za-z0-9_$]*)=\{solid:`#[0-9A-Fa-f]{6}`,gradient:\{angleDegrees:([0-9.]+),colorStops:\[([^\]]*)\]\}\}/g)) {
      const stops = [...match[3].matchAll(/color:`(#[0-9A-Fa-f]{6})`,offset:([0-9.]+)(?:\/([0-9.]+))?/g)]
        .map(stop => `${stop[1]} ${formatPercent(Number(stop[2]) / (stop[3] ? Number(stop[3]) : 1))}`);
      if (stops.length) gradients[match[1]] = `linear-gradient(${gradientAngle(Number(match[2]))}deg, ${stops.join(', ')})`;
    }
    // A colour is either an object with a hex `solid`, one of those gradient constants, or - on
    // older bundles - a bare string carrying the stops with no angle or offsets of its own.
    for (const match of chunk.matchAll(/((?:case`[A-Za-z0-9_]+`:)+)return\s*(?:\{solid:`(#[0-9A-Fa-f]{6})`\}|`(#[0-9A-Fa-f]{6}|linear-gradient\([^`]+\))`|([A-Za-z_$][A-Za-z0-9_$]*))/g)) {
      const literal = match[2] ?? match[3];
      const stops = literal
        ? literal.startsWith('linear-gradient')
          ? `linear-gradient(135deg, ${(literal.match(/#[0-9A-Fa-f]{6}/g) || []).join(', ')})`
          : literal
        : gradients[match[4]];
      if (!stops) continue;
      for (const name of match[1].matchAll(/case`([A-Za-z0-9_]+)`/g)) colours[name[1]] = stops;
    }
    if (Object.keys(colours).length >= 40) return colours;
  }
  // Loudly, because the switch has changed shape before and shipping colourless chips looks like a
  // styling bug rather than a build that quietly found nothing.
  throw new Error('No ability colours were found in the captured game bundles.');
}
