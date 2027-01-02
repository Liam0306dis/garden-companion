import { readFileSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { relative, resolve } from 'node:path';
import { catalogsFromSnapshots } from './bundle-catalogs.js';
import { argValue, DEFAULT_ORIGIN, liveVersion, pullSnapshot, readSnapshot, ROOT, snapshotDirs, snapshotVersion, type Snapshot } from './bundle-snapshot.js';

/**
 * Game-bundle drift check for what garden-companion depends on.
 *
 * Pulls the live bundle into `bundles/` only when the game version has no complete capture there yet
 * (or reads one with `--dir <snapshot>`), then checks:
 *   - every command the companion sends inside the QuinoaCommand envelope is still wrapped by the
 *     game, and every one it sends bare is still sent bare - read from the companion's own source,
 *     so the list cannot fall behind it;
 *   - the envelope still carries exactly the fields the sequencer stamps;
 *   - the weather forecast fields and weather ids the timer and alarms read;
 *   - the day/night cycle the Night alarm and the planner's Time row copy, when the game has one;
 *   - the connection and map markers the socket hooks and scenes read;
 *   - that the build can still scrape its catalogs out of this bundle.
 *
 * Exit code: 0 = no drift, 1 = drift, 2 = error. Usage:
 *   npm run check-bundle                                    # pull live if the version is new, then check
 *   npm run check-bundle -- --force                         # pull even if this version is already captured
 *   npm run check-bundle -- --dir bundles/bundle-1260-20260924   # check a capture offline
 */

/** Fields the envelope literal holds. Since 2222 that includes `scopePath`, which the send call merged in before. */
const EXPECTED_ENVELOPE_FIELDS = ['command', 'commandSequence', 'requestId', 'scopePath', 'type'];

/** Weather ids the timer, alarms and weather-shop keybind are keyed by. */
const WEATHER_IDS = ['Rain', 'Frost', 'Thunderstorm', 'Dawn', 'AmberMoon'];

/** Names the socket hooks, sequencer and world scenes read straight off the game. */
const SCHEMA_MARKERS = [
  'selfPlayerId',
  'executedCommandSequence',
  'roomPublicationAtom',
  // Since 2345 an atom's label is set at runtime from its registry key, so the key is the marker.
  'client/src/store/store.ts/stateAtom`',
  'MagicCircle_RoomConnection',
  'currentWebSocket',
  'userSlotIdxAndDirtTileIdxToGlobalTileIdx',
  'userSlotIdxAndBoardwalkTileIdxToGlobalTileIdx',
  'activityLogs',
  'deadlineMs',
  'shopPurchases',
];

/**
 * The `name` of each world system plant-drag-move.ts and overview-focus.ts capture. Build 1446
 * renamed tileObject to gardenObject without any other marker changing, which quietly cut the
 * planner, drag-move and overview focus off from the farm.
 */
const SYSTEM_NAMES = ['tapToMove', 'gardenObject', 'pet', 'worldTapRouter', 'gardenInfoCard', 'inventory', 'rightSideRail', 'sunsetPrompt', 'dayNight', 'lighting'];

/**
 * Property names and string literals the Lighting tab, the planner's frame hook and the atom watchers
 * read off the game. The game's minifier renames variables but keeps property names and strings, so
 * these survive a normal update and only go missing when the game really changes them. Each feature
 * is guarded and turns itself off rather than crash when one disappears, so this is the only warning.
 */
const HOOK_MARKERS: ReadonlyArray<[marker: string, usedBy: string]> = [
  ['__jotaiStore=', 'the Lighting night settings (shortcuts and atom watchers fall back to the older hooks)'],
  ['dayNightPhase01', 'the planner and Lighting time lock'],
  ['weatherId', 'the planner and Lighting weather lock'],
  ['publishStage(', 'the real day stage kept for the weather tooltip'],
  ['childView', 'overview focus (tile plants)'],
  ['getCropVisuals(', 'overview focus (crops)'],
  ['groundAnchors', 'Fishing and Garden Defence (hiding plant shadows)'],
  ['backAnchor', 'Fishing and Garden Defence (hiding the back crops of patch plants)'],
  ['edgeViewsBySlot', 'the planner, Fishing and Garden Defence (edge decor)'],
  ['groundPoolHandoffs', "Glow (the lighting system's lights)"],
  ['drawnByDay', "Glow (a light's glow sprites)"],
  ['mcro/pets/', 'pet icons'],
  ['lateDraw(', 'night lights under a previewed or locked time of day'],
  ['drawGroundPool(', 'Glow (ground illumination)'],
  ['coloredPools', 'Glow (coloured ground pools)'],
  ['faceGlow', 'Glow (lit faces)'],
  ['colorOpacity:', 'Lighting night tint strength'],
  ['sunsetColor:', 'Lighting sunset tint'],
  ['sunriseColor:', 'Lighting sunrise tint'],
  ['rareCropSpeciesId:`', "the build's patch rare-crop slots (Witchfire in Foxfire)"],
];

async function walkTs(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = resolve(dir, entry.name);
    if (entry.isDirectory()) out.push(...await walkTs(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

export interface SentCommands { wrapped: Map<string, Set<string>>; bare: Map<string, Set<string>> }

/** Every command type the companion puts on the wire, split by how it is sent. */
export async function companionCommands(srcDir = resolve(ROOT, 'src')): Promise<SentCommands> {
  const wrapped = new Map<string, Set<string>>();
  const bare = new Map<string, Set<string>>();
  const note = (target: Map<string, Set<string>>, type: string, file: string) => {
    if (!target.has(type)) target.set(type, new Set());
    target.get(type)!.add(file);
  };
  for (const file of await walkTs(srcDir)) {
    const text = await readFile(file, 'utf8');
    const rel = relative(ROOT, file).replace(/\\/g, '/');
    for (const match of text.matchAll(/(?:try)?[sS]endQuinoaCommand\(\{\s*type:\s*'([A-Z]\w+)'/g)) note(wrapped, match[1], rel);
    for (const match of text.matchAll(/type:\s*'QuinoaCommand',[\s\S]{0,120}?command:\s*\{\s*type:\s*'([A-Z]\w+)'/g)) note(wrapped, match[1], rel);
    for (const match of text.matchAll(/sendBareCommand\(\{\s*type:\s*'([A-Z]\w+)'/g)) note(bare, match[1], rel);
    for (const match of text.matchAll(/scopePath:\s*\['Room',\s*'Quinoa'\],\s*type:\s*'([A-Z]\w+)'/g)) {
      if (match[1] !== 'QuinoaCommand') note(bare, match[1], rel);
    }
  }
  return { wrapped, bare };
}

/** Top-level keys of the envelope literal the game's wrapper builds. */
export function envelopeFields(source: string): Set<string> {
  const out = new Set<string>();
  const at = source.indexOf('`QuinoaCommand`,requestId');
  if (at < 0) return out;
  const open = source.lastIndexOf('{', at);
  let depth = 0;
  let key = '';
  for (let index = open; index < source.length; index++) {
    const char = source[index];
    if ('{[('.includes(char)) { depth++; key = ''; continue; }
    if ('}])'.includes(char)) { depth--; key = ''; if (depth === 0) break; continue; }
    if (depth !== 1) continue;
    if (char === ',') { key = ''; continue; }
    if (char === ':') { if (/^[A-Za-z_$][\w$]*$/.test(key)) out.add(key); key = ''; continue; }
    key += char;
  }
  return out;
}

/** Commands the game dispatches through a sender: type-first literals handed to a function. */
export function dispatchedByGame(source: string): Set<string> {
  return new Set([...source.matchAll(/[(=]\{type:`([A-Z][A-Za-z0-9_]*)`/g)].map(match => match[1]));
}

/**
 * Commands the game sends bare, outside the envelope.
 *
 * The bare sender is one small function - `sendMessage({scopePath:[`Room`,`Quinoa`],...e})`, or
 * `trySendMessageNow(` since 2222 - but
 * every chunk reaches it under its own minified alias, so a type-first literal alone cannot say
 * which sender it went to. Each file's exports and imports are followed to learn every local name
 * the bare sender goes by, and only calls through one of those count.
 */
export function bareByGame(files: Map<string, string>): Set<string> {
  const bareLocal = new Map<string, Set<string>>();
  const exported = new Map<string, Map<string, string>>();
  for (const [file, text] of files) {
    const local = new Set<string>();
    for (const match of text.matchAll(/function\s*([A-Za-z_$][\w$]*)\(([A-Za-z_$][\w$]*)\)\{[^{}]*?(?:sendMessage|trySendMessageNow)\(\{scopePath:\[`Room`,`Quinoa`\],\.\.\.\2\}\)/g)) local.add(match[1]);
    bareLocal.set(file, local);
    const names = new Map<string, string>();
    for (const block of text.matchAll(/export\{([^}]*)\}/g)) {
      for (const part of block[1].split(',')) {
        const [from, to] = part.trim().split(/\s+as\s+/);
        if (from) names.set(to ?? from, from);
      }
    }
    exported.set(file, names);
  }
  const bare = new Set<string>();
  for (const [file, text] of files) {
    const aliases = new Set(bareLocal.get(file));
    for (const block of text.matchAll(/import\{([^}]*)\}from\s*["'`]\.\/([^"'`]+)["'`]/g)) {
      const source = block[2];
      for (const part of block[1].split(',')) {
        const [name, alias] = part.trim().split(/\s+as\s+/);
        const local = exported.get(source)?.get(name);
        if (local && bareLocal.get(source)?.has(local)) aliases.add(alias ?? name);
      }
    }
    const compact = text.replace(/\s+/g, '');
    for (const alias of aliases) {
      const call = new RegExp(`(?<![\\w$])${alias.replace(/\$/g, '\\$')}\\(\\{type:\`([A-Z][A-Za-z0-9_]*)\``, 'g');
      for (const match of compact.matchAll(call)) bare.add(match[1]);
    }
    for (const match of compact.matchAll(/(?:sendMessage|trySendMessageNow)\(\{scopePath:\[`Room`,`Quinoa`\],type:`([A-Z][A-Za-z0-9_]*)`/g)) bare.add(match[1]);
  }
  return bare;
}

export function typeLiteralPresent(source: string, type: string): boolean {
  return new RegExp(`type:\`${type}\``).test(source);
}

export interface CheckResult { drift: string[]; warnings: string[]; ok: string[] }

/** The file that copies the game's day/night cycle as `DAY_CYCLE` (minutes per stage). */
const DAY_CYCLE_FILE = 'src/day-stage.ts';

/**
 * The game's day/night cycle, `X={day:N,sunset:N,midnight:N,sunrise:N},Y=Object.values(X)...` (the
 * object the client sums into its cycle length), or null when the bundle has none. Other objects with
 * the same keys exist (colour tables, transition timings), hence the Object.values anchor. Older
 * builds called sunset `dusk`, so either is read, as `sunset`.
 */
export function bundleDayCycle(source: string): Record<string, number> | null {
  const match = /=\{day:(\d+),(?:dusk|sunset):(\d+),midnight:(\d+),sunrise:(\d+)\},[\w$]+=Object\.values\(/.exec(source);
  return match ? { day: +match[1], sunset: +match[2], midnight: +match[3], sunrise: +match[4] } : null;
}

/** `DAY_CYCLE` as a file declares it: `[['sunrise', 10], ['day', 570], ...]`. */
export function sourceDayCycle(text: string): Record<string, number> | null {
  const block = /DAY_CYCLE[^=]*=\s*\[([^;]*?)\];/.exec(text)?.[1];
  if (!block) return null;
  const out: Record<string, number> = {};
  for (const match of block.matchAll(/\['(\w+)',\s*(\d+)\]/g)) out[match[1]] = Number(match[2]);
  return Object.keys(out).length ? out : null;
}

function checkDayCycle(source: string, result: CheckResult): void {
  const live = bundleDayCycle(source);
  const show = (cycle: Record<string, number>) => ['sunrise', 'day', 'sunset', 'midnight'].map(stage => `${stage} ${cycle[stage]}`).join(', ');
  if (!live) {
    result.ok.push('no day/night cycle in this bundle (the Night alarm and planner Time row stay hidden)');
    return;
  }
  let text = '';
  try { text = readFileSync(resolve(ROOT, DAY_CYCLE_FILE), 'utf8'); } catch { /* reported below */ }
  const ours = sourceDayCycle(text);
  if (!ours) { result.warnings.push(`could not read DAY_CYCLE from ${DAY_CYCLE_FILE}`); return; }
  const differs = Object.keys(live).some(stage => ours[stage] !== live[stage]);
  if (differs) result.drift.push(`day/night cycle is ${show(live)} minutes, ${DAY_CYCLE_FILE} DAY_CYCLE has ${show(ours)} - update it`);
  else result.ok.push(`day/night cycle (${show(live)}) matches ${DAY_CYCLE_FILE}`);
}

export async function checkSnapshot(snapshot: Snapshot, sent: SentCommands): Promise<CheckResult> {
  const result: CheckResult = { drift: [], warnings: [], ok: [] };
  const source = [...snapshot.files.values()].join('\n').replace(/\s+/g, '');
  if (snapshot.failed.length) {
    result.warnings.push(`${snapshot.failed.length} chunk(s) failed to download - anything reported missing may just be missing from this capture.`);
  }

  const bare = bareByGame(snapshot.files);
  const dispatched = dispatchedByGame(source);
  if (!bare.size) result.drift.push('could not find the game\'s bare sender (minified layout changed) - wrapped and bare commands cannot be told apart');
  for (const [type, files] of [...sent.wrapped].sort()) {
    if (!typeLiteralPresent(source, type)) result.drift.push(`${type} (sent by ${[...files].join(', ')}) no longer exists in the bundle`);
    else if (bare.has(type) || !dispatched.has(type)) result.drift.push(`${type} is sent wrapped by ${[...files].join(', ')}, but the game now sends it bare`);
    else result.ok.push(`wrapped ${type}`);
  }
  for (const [type, files] of [...sent.bare].sort()) {
    if (!typeLiteralPresent(source, type)) result.drift.push(`${type} (sent bare by ${[...files].join(', ')}) no longer exists in the bundle`);
    else if (!bare.has(type) && dispatched.has(type)) result.drift.push(`${type} is sent bare by ${[...files].join(', ')}, but the game now wraps it in the QuinoaCommand envelope`);
    else result.ok.push(`bare ${type}`);
  }

  const fields = [...envelopeFields(source)].sort();
  if (!fields.length) result.drift.push('could not read the QuinoaCommand envelope literal (minified layout changed)');
  else {
    const added = fields.filter(field => !EXPECTED_ENVELOPE_FIELDS.includes(field));
    const gone = EXPECTED_ENVELOPE_FIELDS.filter(field => !fields.includes(field));
    for (const field of added) result.drift.push(`new envelope field ${field} - game-connection.ts must set it`);
    for (const field of gone) result.drift.push(`envelope field ${field} is gone - stop sending it`);
    if (!added.length && !gone.length) result.ok.push(`envelope fields ${fields.join(', ')}`);
  }

  const forecastFields: Array<[string, RegExp]> = [
    ['weather', /[,{]weather:null[,}]/],
    ['weatherWindow', /[,{]weatherWindow:null[,}]/],
    ['weatherForecast', /[,{]weatherForecast:\[\]/],
  ];
  for (const [field, pattern] of forecastFields) {
    if (pattern.test(source)) result.ok.push(`room state field ${field}`);
    else result.drift.push(`room state field ${field} not found - the weather timer and alarms read it`);
  }
  for (const id of WEATHER_IDS) {
    if (new RegExp(`\\.${id}\\]:\\{groupId:`).test(source)) result.ok.push(`weather ${id}`);
    else result.drift.push(`weather ${id} is no longer defined - weather-timer.ts and keybinds.ts key on it`);
  }
  if (/groupId:[\w$.]*\.Lunar[,}]/.test(source)) result.ok.push('weather group Lunar');
  else result.warnings.push('weather group Lunar not found - weather-forecast.ts matches groupId "Lunar"');

  checkDayCycle(source, result);

  for (const marker of SCHEMA_MARKERS) {
    if (source.includes(marker)) result.ok.push(`marker ${marker}`);
    else result.warnings.push(`marker ${marker} not found in the bundle`);
  }

  for (const name of SYSTEM_NAMES) {
    if (source.includes(`name=\`${name}\``)) result.ok.push(`system ${name}`);
    else result.warnings.push(`system ${name} not found - a world system the script captures by name was renamed or removed`);
  }

  for (const [marker, usedBy] of HOOK_MARKERS) {
    if (source.includes(marker)) result.ok.push(`hook ${marker}`);
    else result.warnings.push(`hook ${marker} not found - ${usedBy} will quietly stop working`);
  }

  try {
    const catalogs = await catalogsFromSnapshots([snapshot.dir]);
    result.ok.push(`catalogs (${catalogs.abilities.length} abilities, ${Object.keys(catalogs.pets).length} pets, ${Object.keys(catalogs.plants).length} plants)`);
    // Build 1778 moved slots out of the plant catalog and every tree quietly scraped as one slot with
    // no mount point, which the catalog check above still passed. A regrowing plant always has both.
    const regrowing = Object.entries(catalogs.plants).filter(([, plant]) => plant.regrows);
    const unplaced = regrowing.filter(([, plant]) => !plant.slotOffset).map(([species]) => species);
    if (!regrowing.some(([, plant]) => plant.slots > 1)) result.drift.push('no regrowing plant scraped with more than one slot - the planner will place every plant with one crop');
    if (unplaced.length) result.drift.push(`regrowing plants scraped without a crop mount point: ${unplaced.join(', ')}`);
  } catch (error) {
    result.drift.push(`the build cannot scrape its catalogs from this bundle: ${(error as Error).message}`);
  }
  return result;
}

/**
 * A complete capture of this game version already in `bundles/`, newest date first, or null. One
 * with failed chunks does not count, so a bad pull is retried on the next run.
 */
async function existingSnapshot(version: string): Promise<Snapshot | null> {
  for (const dir of await snapshotDirs()) {
    if (snapshotVersion(dir) !== Number(version)) continue;
    const snapshot = await readSnapshot(dir);
    if (!snapshot.failed.length) return snapshot;
  }
  return null;
}

async function main(): Promise<void> {
  const dir = argValue('--dir');
  let snapshot: Snapshot;
  if (dir) snapshot = await readSnapshot(resolve(dir));
  else {
    // Only downloaded when the game version moved (or --force): an unchanged version is checked
    // against the capture already on disk.
    const origin = argValue('--origin') ?? DEFAULT_ORIGIN;
    const live = await liveVersion(origin);
    const have = process.argv.includes('--force') ? null : await existingSnapshot(live);
    if (have) {
      console.log(`game version ${live} already captured - using ${relative(ROOT, have.dir)} (--force to pull anyway)`);
      snapshot = have;
    } else {
      console.log(`pulling live game bundle (version ${live})...`);
      snapshot = await pullSnapshot(origin, text => process.stdout.write(text));
      process.stdout.write('\n');
    }
  }
  console.log(`bundle drift check: ${relative(ROOT, snapshot.dir)}${snapshot.version ? ` (game version ${snapshot.version})` : ''}, ${snapshot.files.size} files\n`);
  const result = await checkSnapshot(snapshot, await companionCommands());
  for (const line of result.ok) console.log(`  OK     ${line}`);
  for (const line of result.warnings) console.log(`  WARN   ${line}`);
  for (const line of result.drift) console.log(`  DRIFT  ${line}`);
  if (!result.drift.length) {
    console.log(`\nNo drift${result.warnings.length ? ` with ${result.warnings.length} warning(s)` : ''}.`);
    process.exit(0);
  }
  console.log(`\n${result.drift.length} drift difference(s).`);
  process.exit(1);
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  main().catch(error => { console.error('check failed:', (error as Error).message); process.exit(2); });
}
