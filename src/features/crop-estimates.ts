import type { Pet, PlantSlot } from '../types.js';
import { feature } from '../config.js';
import { ABILITY_DETAILS, PLANT_CATALOG } from '../constants.js';
import { slotScale } from '../crop-size.js';
import { protectionReason } from './crop-protection.js';
import { bonusedValue, catalogMutationMultiplier } from '../mutation-value.js';
import { page } from '../page.js';
import { abilityActiveInWeather, abilityStrength, crystalStrengthBonus } from '../pets.js';
import { findPixiCard } from '../pixi.js';
import { onQuinoaEngine, quinoaEngine } from '../quinoa-engine.js';
import { friendBonusMultiplier, onStateChange, state } from '../state.js';
import { createTicker } from '../ticker.js';
import { formatDuration, NUMBER_LOCALE } from '../utils.js';
import { warn } from '../diagnostics.js';
import { serverNow } from '../server-clock.js';

/**
 * Crop and egg estimates on the game's own info card: what the selected crop is worth and how long
 * it has left. The card is a PIXI view, so its setState is wrapped and the extra rows are injected
 * into the state it renders; the DOM overlay is only a fallback for when that hook is unavailable.
 */

/**
 * The shared figure, rather than a third copy of the same arithmetic.
 *
 * This used to repeat the formula with its own per-species constants - a turtle's 12000 and 2.5 are
 * just floor(3600 * hoursToMature / 30) and maxScale read out of the catalog by hand - which meant a
 * Strength Crystal's ten had to be remembered in three places, and the turtle timer was the one that
 * got missed. abilityStrength carries that and the night bonus, so nothing here has to know about either.
 */
function petStrength(pet: Pet): number {
  return abilityStrength(pet, 87 + crystalStrengthBonus());
}

/**
 * Seconds per second that pets' growth procs take off a timer. Read from each ability's own figures
 * in the bundle (chance and minutes per proc), for any pet and any tier: this used to count only
 * Turtles with Plant Growth Boost II, and only Chickens, Turkeys and Turtles for eggs, so a Moth's
 * Plant Growth Boost III and a Toad's Egg Growth Boost counted for nothing. A weather-gated boost
 * counts only while its weather runs.
 */
function reductionRate(pets: Pet[], parameter: string, legacy: Record<string, [minutes: number, chance: number]> = {}): number {
  let total = 0;
  for (const pet of pets) {
    if (pet.hunger <= 0) continue;
    const strength = petStrength(pet);
    for (const ability of pet.abilities || []) {
      const details = ABILITY_DETAILS[ability];
      const minutes = Number(details?.baseParameters?.[parameter] ?? legacy[ability]?.[0] ?? 0);
      const chance = details?.baseProbability != null ? details.baseProbability / 100 : legacy[ability]?.[1] ?? 0;
      if (!minutes || !chance || !abilityActiveInWeather(ability)) continue;
      total += (strength / 100 * minutes) * 60 * (1 - Math.pow(1 - chance * strength / 100, 1 / 60));
    }
  }
  return total;
}

function growthRate(pets: Pet[]): number {
  return reductionRate(pets, 'plantGrowthReductionMinutes');
}

/** Ids older saves can still carry, which the current bundle no longer describes. */
const LEGACY_EGG_ABILITIES: Record<string, [minutes: number, chance: number]> = { EggGrowthBoostI: [9, .24], EggGrowthBoostII_NEW: [9, .24] };
function eggRate(pets: Pet[]): number {
  return reductionRate(pets, 'eggGrowthTimeReductionMinutes', LEGACY_EGG_ABILITIES);
}

const VALUE_PREFIX = '🪙 ';
const GROWTH_PREFIX = '🐢 ';
const LOCK = '🔒';
/** The game's colour for a crop's size when it is not at max size. */
const GAME_ATTRIBUTE_COLOR = 0xb5b5b5;

/**
 * Which crop the game's own card is showing. It resolves the selected id the same way, and the
 * fallback is the point: harvesting leaves gaps in the slot ids, so an id that is no longer present
 * resolves to the next one above it rather than to whichever crop happens to be first in the array.
 * Picking the first element instead put our estimate on a different crop to the one on screen.
 */
function selectedCrop(crops: PlantSlot[]): PlantSlot | null {
  if (!crops.length) return null;
  const selected = Number(state.selectedSlotId) || 0;
  // A slot with no id of its own is numbered by its place on the tile, as the harvest guard reads it.
  const exact = crops.find((slot, index) => Number(slot?.slotId ?? index) === selected);
  if (exact) return exact;
  const bySlotId = [...crops].sort((left, right) => Number(left?.slotId) - Number(right?.slotId));
  return bySlotId.find(slot => Number(slot?.slotId) >= selected) ?? bySlotId[0] ?? null;
}

/**
 * The two estimate rows, each behind its own switch. They answer different questions - what this is
 * worth, and how long it has left - and someone who wants one on the card rarely wants both, so
 * neither is allowed to drag the other onto it.
 */
function estimateLines(): string[] {
  const pets = state.slot?.data?.petSlots || [];
  const crops = Array.isArray(state.currentCrop) ? state.currentCrop : [];
  const crop = selectedCrop(crops);
  const egg = state.currentEgg || (crop?.species?.endsWith('Egg') ? crop : null);
  if (egg) {
    // An egg is never worth coins on the card, so it has only the one row to offer.
    if (!feature('turtleTimer')) return [];
    const end = Number(egg.maturedAt || egg.endTime || 0);
    const rate = eggRate(pets);
    // Both ends are server timestamps, so they are read against the server's clock, not this PC's.
    const now = serverNow();
    return end > now && rate > 0 ? [`${GROWTH_PREFIX}${formatDuration((end - now) / (rate + 1))}`] : [];
  }
  if (!crop) return [];
  const lines = [];
  if (feature('cropValues')) {
    const base = Number(page.__gardenCompanionPlantPrice?.(crop.species) || 0);
    if (base) lines.push(`${VALUE_PREFIX}${bonusedValue(base * slotScale(PLANT_CATALOG[crop.species ?? '']?.crop, crop) * catalogMutationMultiplier(crop.mutations || []), friendBonusMultiplier()).toLocaleString(NUMBER_LOCALE)}`);
  }
  if (feature('turtleTimer')) {
    const end = Number(crop.endTime || 0), rate = growthRate(pets), now = serverNow();
    if (end > now && rate > 0) lines.push(`${GROWTH_PREFIX}${formatDuration((end - now) / (rate + 1))}`);
  }
  return lines;
}

interface GardenCardState {
  card?: { attributes?: Array<Record<string, unknown>>; [key: string]: unknown } | null;
  [key: string]: unknown;
}

interface NativeGardenCardHook {
  view: Record<string, any>;
  originalSetState: (state: GardenCardState) => unknown;
  sourceState: GardenCardState | null;
  signature: string;
}

let nativeGardenCardHook: NativeGardenCardHook | null = null;

function cleanGardenCardState(nextState: GardenCardState): GardenCardState {
  if (!nextState.card || !Array.isArray(nextState.card.attributes)) return nextState;
  let changed = false;
  const attributes = nextState.card.attributes.flatMap(attribute => {
    if (attribute.gardenCompanionEstimate !== true) return [attribute];
    changed = true;
    if (!('gardenCompanionOriginalText' in attribute)) return [];
    const restored: Record<string, unknown> = { ...attribute, text: attribute.gardenCompanionOriginalText };
    delete restored.gardenCompanionEstimate;
    delete restored.gardenCompanionOriginalText;
    return [restored];
  });
  return !changed ? nextState : {
    ...nextState,
    card: { ...nextState.card, attributes },
  };
}

/**
 * A padlock on the card whenever the crop under you is protected, so the rule shows where the
 * harvest would happen rather than only in the panel. It rides the same card hook as the estimates
 * but is independent of them: protection has nothing to do with the turtle timer being on.
 */
function protectionLines(): string[] {
  const crops = Array.isArray(state.currentCrop) ? state.currentCrop : [];
  const crop = selectedCrop(crops);
  if (!crop) return [];
  // Just the padlock. Which rule caught it belongs in the panel, not on a card you walk past. The
  // species falls back to the tile's, as the harvest guard does, so the two never disagree.
  return protectionReason(crop, crop.species || state.currentGardenObject?.species || '') ? [LOCK] : [];
}

function cardLines(): string[] {
  // A pet card is never a crop, so nothing of ours belongs on it.
  if (cardShowsPet) return [];
  return [...protectionLines(), ...estimateLines()];
}

function nativeEstimateSignature(): string {
  return cardLines().join('\n');
}

function decorateGardenCardState(nextState: GardenCardState, signature = nativeEstimateSignature()): GardenCardState {
  const clean = cleanGardenCardState(nextState);
  if (!clean.card || !signature) return clean;
  const lines = signature.split('\n');
  const attributes = [...(clean.card.attributes || [])];
  const estimateAttributes = lines.map(text => ({
    key: 'time',
    text,
    // The same grey the game gives a crop's size, so our lines read as part of its card.
    color: text.startsWith(LOCK) ? 0xfca5a5 : GAME_ATTRIBUTE_COLOR,
    gardenCompanionEstimate: true,
  }));
  return {
    ...clean,
    card: { ...clean.card, attributes: [...attributes, ...estimateAttributes] },
  };
}

type PixiNode = Record<string, any>;

/**
 * The card view's sections in stacking order. Bundle 1940 split the old `sections` array into
 * context / orient / subject groups behind `allSections()`; older builds still expose `sections`.
 * Missing this left the card's stored height stale, so it grew down behind the Harvest button.
 */
function cardSections(view: PixiNode): PixiNode[] {
  if (typeof view.allSections === 'function') return view.allSections() || [];
  return Array.isArray(view.sections) ? view.sections : [];
}

/** The card the game pops on a page turn: `pageTurnPopTarget` now, `cropPopTarget` in older builds. */
function cardPopTarget(view: PixiNode): PixiNode | null {
  return view.pageTurnPopTarget ?? view.cropPopTarget ?? null;
}

function nativeEstimateChip(node: PixiNode): PixiNode | null {
  let chip = node;
  while (chip.parent && !['GardenInfoAttributeRow', 'GardenInfoAttributeBand'].includes(chip.parent.label)) chip = chip.parent;
  return chip.parent ? chip : null;
}

function nodeText(node: PixiNode): string {
  return typeof node.text === 'string' ? node.text : typeof node._text === 'string' ? node._text : '';
}

/** Our estimate chips on the card, keyed by the line they show. */
function findEstimateChips(card: PixiNode, lines: string[]): Map<string, PixiNode> {
  const wanted = new Set(lines);
  const found = new Map<string, PixiNode>();
  const stack = [...(card.children || [])];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    const text = nodeText(node);
    if (wanted.has(text) && !found.has(text)) {
      const chip = nativeEstimateChip(node);
      if (chip) found.set(text, chip);
    }
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return found;
}

/** Lays chips out left to right, returning the unscaled width of the run. */
function packChips(chips: PixiNode[], gap: number): number {
  let x = 0;
  for (const chip of chips) { chip.x = x; x += chip.width + gap; }
  return chips.length ? x - gap : 0;
}

/**
 * The game's card became a fixed 210-220px wide in bundle 1246, with a large picture of the crop taking
 * the left of it. The row holding size, mutations and our estimates is scaled down to fit whatever is
 * left (the band's `scale.set(n / u)`), so a coin value next to a few mutations came out tiny.
 *
 * This runs straight after the game rebuilds the card, before its layout pass positions the sections,
 * so everything it changes is in place for the same frame. It takes our chips out of that band, gives
 * each estimate its own line under it, widens the card until the band no longer has to shrink
 * (capped to the width the game itself would allow), and makes the card taller when the new lines
 * need it - moving the multi-harvest page dots down so they stay underneath.
 */
function relayoutNativeEstimates(view: PixiNode, signature: string): void {
  if (!signature) return;
  const card: PixiNode | null = view.container?.getChildByLabel?.('GardenInfoObjectCard', true);
  if (!card || !Array.isArray(card.children)) return;
  const background = card.children.find((child: PixiNode) => 'fillSprite' in child);
  // Build 1804 made the card's hit area a wrapper that also lets the tilted mini card take taps; the
  // card's own rectangle is its `box`. Older builds hand the rectangle over directly. AriesMod's crop
  // price wraps the hit area again to cover its badge, hiding both, and bailing here left our chips in
  // the game's band, shrunk to fit. The background's own bounds are drawn at the card's size, so they
  // stand in, and the card gets a hit area of its own over the old one so the wider card takes taps.
  const hitArea = card.hitArea;
  const ownArea = hitArea?.box ?? (Number(hitArea?.width) > 0 ? hitArea : null);
  const cardArea = ownArea ?? background?.hitArea;
  if (!cardArea) return;
  if (!ownArea && typeof hitArea?.contains === 'function' && typeof cardArea.clone === 'function') {
    const box = cardArea.clone();
    card.hitArea = { box, contains: (x: number, y: number) => box.contains(x, y) || hitArea.contains(x, y) };
    return relayoutNativeEstimates(view, signature);
  }
  const lines = signature.split('\n');
  const chipsByLine = findEstimateChips(card, lines);
  if (!chipsByLine.size) return;

  const oldWidth = Number(cardArea.width);
  if (!(oldWidth > 0)) return;
  // The game's own responsive sizes: its card is 220 wide at the md breakpoint and 210 or less below it.
  const md = oldWidth >= 220;
  const edgePad = md ? 14 : 10, verticalPad = md ? 14 : 8, rowGap = md ? 8 : 4, lineGap = md ? 5 : 2;
  const mount = card.children.find((child: PixiNode) => child.label === 'GardenInfoMiniCardMount');
  const dots = card.children.find((child: PixiNode) => child.label === 'GardenInfoCropPageDots');
  if (!background || !mount) return;
  // The height the game built, read from where it centred the crop picture rather than from the hit
  // area: another mod may already have made the card taller, and starting from that size added our
  // lines on top of its growth and left a band of empty card underneath.
  const drawnHeight = Number(cardArea.height);
  const oldHeight = Number(mount.y) > 0 ? Number(mount.y) * 2 : drawnHeight;
  if (!(oldHeight > 0)) return;
  // The mini card sits one inset in from the left and the column starts one gap after it; the game
  // uses the same value for both, so the column's left edge is exactly twice the mount's centre.
  const columnLeft = Number(mount.x) * 2;
  const oldColumn = oldWidth - edgePad - columnLeft;
  if (!(oldColumn > 0)) return;

  // Only the game's own rows are restacked: they all sit in the column right of the mini card and
  // inside the card. Other mods add their own children to this card too - an outline drawn over the
  // whole card, for one - and treating one of those as a row stacked everything else underneath it.
  const others = card.children.filter((child: PixiNode) => child !== background && child !== mount && child !== dots);
  // Told apart by the game's own labels rather than by position: a mod's invisible container sitting in
  // the column still counted as a row, and a full-height one doubled the card. The one unlabelled
  // game row (abilities, display crop) is recognised by the labelled pieces inside it.
  const GAME_ROW_LABELS = ['GardenInfoObjectTitleRow', 'GardenInfoAttributeRow', 'GardenInfoAttributeBand'];
  const holdsGameLabel = (node: PixiNode, depth = 0): boolean => depth < 3 && Array.isArray(node.children)
    && node.children.some((child: PixiNode) => String(child.label || '').startsWith('GardenInfo') || holdsGameLabel(child, depth + 1));
  // No position test on top: a row that fills the column can start left of `columnLeft`, which is only
  // an estimate of the game's column edge, and dropping such a row stacked our line over it.
  const isGameRow = (child: PixiNode) => GAME_ROW_LABELS.includes(child.label) || (!child.label && holdsGameLabel(child));
  const rows = others.filter(isGameRow);
  // A foreign overlay the size of the card is stretched with it, so a border stays on the card's edge.
  // Looked for beside the card as well, in the frame that holds it, since a mod may draw there instead.
  const cardSized = (child: PixiNode) => Math.abs(Number(child.width) - oldWidth) <= 8
    && [oldHeight, drawnHeight].some(height => Math.abs(Number(child.height) - height) <= 8) && typeof child.scale?.set === 'function';
  const frameSiblings = (card.parent?.children || []).filter((child: PixiNode) => child !== card && child.label !== 'GardenInfoPreservedBadge');
  const overlays = [...others.filter((child: PixiNode) => !isGameRow(child)), ...frameSiblings].filter(cardSized);
  const original = rows.map((row: PixiNode) => ({ row, y: Number(row.y), height: Number(row.height) })).sort((a, b) => a.y - b.y);

  // Pull our chips out of the rows the game put them in, and close up whatever they leave behind.
  const bands: Array<{ row: PixiNode; width: number }> = [];
  for (const parent of new Set([...chipsByLine.values()].map(chip => chip.parent))) {
    const before = [...parent.children].sort((a: PixiNode, b: PixiNode) => a.x - b.x);
    const gap = before.length > 1 ? Math.max(0, before[1].x - before[0].x - before[0].width) : 0;
    for (const chip of chipsByLine.values()) if (chip.parent === parent) parent.removeChild(chip);
    const remaining = before.filter((child: PixiNode) => child.parent === parent);
    if (!remaining.length) { parent.parent?.removeChild(parent); parent.destroy({ children: true }); continue; }
    bands.push({ row: parent, width: packChips(remaining, gap) });
  }

  // One line per estimate. The padlock is not a line: it is pinned to the card's corner further down.
  const lock = chipsByLine.get(LOCK);
  const estimates = lines.filter(line => line !== LOCK).map(line => chipsByLine.get(line)).filter(Boolean) as PixiNode[];
  const ourRows = estimates.map(chip => [chip]).map(group => {
    const row = new (card.constructor as new () => PixiNode)();
    row.label = 'GardenCompanionEstimateRow';
    const height = Math.max(...group.map(chip => Number(chip.height)));
    for (const chip of group) { row.addChild(chip); chip.y = (height - Number(chip.height)) / 2; }
    return { row, width: packChips(group, md ? 6 : 4) };
  });

  // Widen to whatever the content wants at full size, never past what the game allows on screen.
  const rendererWidth = Number(view.lastRendererWidth) || 0;
  const maxWidth = rendererWidth > 0 ? Math.max(oldWidth, 160, rendererWidth - (32 + (md ? 8 : 2)) * 2 - 24) : oldWidth;
  const wanted = Math.max(
    oldColumn,
    ...bands.map(band => band.width),
    ...ourRows.map(ours => ours.width),
  );
  const column = Math.min(wanted, maxWidth - edgePad - columnLeft);
  const extraWidth = Math.max(0, column - oldColumn);
  const newWidth = oldWidth + extraWidth;

  for (const band of bands) band.row.scale.set(Math.min(1, column / band.width));
  for (const ours of ourRows) ours.row.scale.set(Math.min(1, column / ours.width));
  // A title the game had to squeeze can use the extra room too, unless it shares its row with stats.
  const title = card.children.find((child: PixiNode) => child.label === 'GardenInfoObjectTitleRow');
  if (extraWidth && title?.children?.length === 1 && 'maxWidth' in title.children[0]) title.children[0].maxWidth = column;

  // Restack: the game's rows keep their gaps, then our lines go underneath.
  const stack: Array<{ row: PixiNode; gap: number }> = [];
  let previousBottom: number | null = null;
  for (const entry of original) {
    const gap = previousBottom === null ? 0 : Math.max(0, entry.y - previousBottom);
    previousBottom = entry.y + entry.height;
    if (entry.row.destroyed || entry.row.parent !== card) continue;
    stack.push({ row: entry.row, gap: stack.length ? gap : 0 });
  }
  ourRows.forEach((ours, index) => {
    card.addChild(ours.row);
    stack.push({ row: ours.row, gap: stack.length ? index === 0 ? rowGap : lineGap : 0 });
  });
  const contentHeight = stack.reduce((sum, entry) => sum + entry.gap + Number(entry.row.height), 0);
  const bottomPad = dots ? Math.max(verticalPad, oldHeight - Number(dots.y) + 2) : verticalPad;
  const newHeight = Math.max(oldHeight, verticalPad + contentHeight + bottomPad);
  let y = verticalPad + (newHeight - verticalPad - bottomPad - contentHeight) / 2;
  const centre = columnLeft + column / 2;
  for (const entry of stack) {
    y += entry.gap;
    const width = Number(entry.row.width);
    entry.row.position.set(Math.max(columnLeft, centre - width / 2), y);
    y += Number(entry.row.height);
  }

  const frame = card.parent;
  const nativeLock = frame?.getChildByLabel?.('GardenInfoCropLock');
  if (nativeLock) nativeLock.x += extraWidth;
  const lockLeft = lock && frame ? pinLockToCorner(lock, card, frame, newWidth, nativeLock, view) : null;

  const extraHeight = newHeight - oldHeight;
  if (!extraWidth && !extraHeight && drawnHeight === oldHeight) return;
  // The background is two nine-slice sprites drawn at a bake scale; resize them the way its draw does.
  for (const sprite of [background.fillSprite, background.borderSprite]) {
    if (!sprite?.visible || typeof sprite.setSize !== 'function') continue;
    const bake = 1 / (Number(sprite.scale?.y) || 1);
    sprite.setSize(newWidth * bake, newHeight * bake);
  }
  for (const area of [background.hitArea, cardArea]) if (area) { area.width = newWidth; area.height = newHeight; }
  for (const overlay of overlays) overlay.scale.set(Number(overlay.scale.x) * newWidth / Number(overlay.width), Number(overlay.scale.y) * newHeight / Number(overlay.height));
  mount.y = newHeight / 2;
  if (dots) { dots.x += extraWidth / 2; dots.y += extraHeight; }

  const badge = frame?.getChildByLabel?.('GardenInfoPreservedBadge');
  if (badge) badge.x += extraWidth;
  const section = cardSections(view).find((candidate: PixiNode) => candidate.container === frame || candidate.container === frame?.parent);
  if (!section) return;
  // The crop picture overhangs the bottom of a short card; a taller card swallows some of that.
  const overhang = Math.max(0, Number(section.height) - Number(card.y) - oldHeight);
  const newOverhang = Math.max(0, Math.ceil(overhang - extraHeight / 2));
  const heightChange = extraHeight - overhang + newOverhang;
  section.width += extraWidth;
  section.height = Number(section.height) + heightChange;
  if (section.topOverhang) {
    section.topOverhang.openToXPx += extraWidth;
    if (lockLeft !== null) section.topOverhang.openToXPx = Math.min(section.topOverhang.openToXPx, lockLeft - 4);
  }
  const right = section.container.getChildByLabel?.('GardenInfoBrowseButton:right');
  const left = section.container.getChildByLabel?.('GardenInfoBrowseButton:left');
  if (right) right.x += extraWidth;
  for (const button of [left, right]) if (button) button.y += extraHeight;
  const popTarget = cardPopTarget(view);
  if (popTarget && popTarget.container === frame) {
    popTarget.width += extraWidth;
    popTarget.height += heightChange;
  }
}

/** Where the game centres its own crop lock: this far in from the card's right edge and down from its top. */
const CORNER_INSET_X = 14;
const CORNER_INSET_Y = 8;
/** The game's own lock is drawn 30px tall; the emoji stand-in is brought up to most of that. */
const CORNER_LOCK_HEIGHT = 22;
/** The game's own tilted padlock, the one it hangs off the corner of a locked crop's card. */
const GAME_LOCK_SPRITE = 'sprite/ui/Locked';
const GAME_LOCK_SIZE = 30;
/** Marks the game padlock sprite we put in a lock chip, so a second layout pass does not add another. */
const GAME_LOCK_LABEL = 'GardenCompanionProtectionLock';

/** The game's Sprite class, taken off any sprite already in the card (Sprite.from looks the art up). */
function spriteClass(root: PixiNode): PixiNode | null {
  const stack = [root];
  while (stack.length) {
    const node = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (node.texture && node.anchor && typeof (node.constructor as PixiNode)?.from === 'function') return node.constructor as PixiNode;
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return null;
}

/**
 * Swaps the chip's emoji for the game's own padlock, so protection reads like the game's crop lock.
 * The emoji is only hidden, not removed, since the chip is found again by its text. Returns false
 * (leaving the emoji) when the game's art is not to hand.
 */
function useGameLock(lock: PixiNode, frame: PixiNode): boolean {
  if (lock.getChildByLabel?.(GAME_LOCK_LABEL)) return true;
  const Sprite = spriteClass(frame);
  if (!Sprite) return false;
  let sprite: PixiNode;
  try { sprite = Sprite.from(GAME_LOCK_SPRITE); } catch { return false; }
  const size = Math.max(Number(sprite.texture?.width), Number(sprite.texture?.height));
  if (!(size > 1)) { sprite.destroy?.(); return false; }
  for (const child of lock.children || []) child.visible = false;
  sprite.label = GAME_LOCK_LABEL;
  sprite.eventMode = 'none';
  sprite.anchor.set(0);
  sprite.scale.set(GAME_LOCK_SIZE / size);
  lock.addChild(sprite);
  return true;
}

/**
 * Hangs the padlock off the card's top right corner, where the game puts its own crop lock, rather
 * than as a line inside the card. It goes in the frame beside the card so it can overhang the edge.
 * When the game's lock is also there ours sits just left of it, and the preserved badge (which the
 * game right-aligns to the card) moves left of ours.
 */
function pinLockToCorner(lock: PixiNode, card: PixiNode, frame: PixiNode, cardWidth: number, nativeLock: PixiNode | null, view: PixiNode): number {
  if (useGameLock(lock, frame)) {
    // Drawn at the game's own size, so whatever scale the chip's row had is undone.
    lock.scale?.set?.(1, 1);
    const sprite = lock.getChildByLabel(GAME_LOCK_LABEL);
    sprite.position.set(0, 0);
  } else {
    const height = Number(lock.height) || 1;
    const scale = CORNER_LOCK_HEIGHT / height;
    lock.scale?.set?.(Number(lock.scale.x || 1) * scale, Number(lock.scale.y || 1) * scale);
  }
  const width = Number(lock.width);
  const centreX = Number(card.x || 0) + cardWidth - CORNER_INSET_X - (nativeLock ? Number(nativeLock.width) + 4 : 0);
  frame.addChild(lock);
  lock.position.set(Math.round(centreX - width / 2), Math.round(Number(card.y || 0) + CORNER_INSET_Y - Number(lock.height) / 2));
  const left = Number(lock.x);
  const badge = frame.getChildByLabel?.('GardenInfoPreservedBadge');
  if (badge && Number(badge.x) + Number(badge.width) > left - 2) badge.x = left - 2 - Number(badge.width);
  // The section above may lean into this one's top edge; keep it clear of the padlock's overhang.
  const section = cardSections(view).find((candidate: PixiNode) => candidate.container === frame || candidate.container === frame.parent);
  if (section?.topOverhang && section.topOverhang.openToXPx > left - 4) section.topOverhang.openToXPx = left - 4;
  return left;
}

/**
 * Grows the card section's stored height to what it actually draws, returning whether it changed.
 * Only ever grows it, so the game's own overhang allowances are never trimmed.
 */
function fitCardSectionHeight(view: PixiNode): boolean {
  const row = view.container?.getChildByLabel?.('GardenInfoCardRow', true);
  if (!row || typeof row.getLocalBounds !== 'function') return false;
  const section = cardSections(view).find((candidate: PixiNode) => candidate.container === row);
  if (!section) return false;
  const bounds = row.getLocalBounds();
  const drawn = Math.ceil(Number(bounds.y) + Number(bounds.height));
  if (!Number.isFinite(drawn) || drawn <= Number(section.height) + .5) return false;
  section.height = drawn;
  return true;
}

/**
 * The garden info card is shared: it shows a crop, an egg, a decor or a pet, whichever you last
 * opened. The estimate belongs only on a crop or egg card, but `state.currentCrop` can still be set
 * from the tile you are standing on while the card itself has switched to a pet you moused over - so
 * without this the timer was injected into the pet's card. Watching what the card was opened for lets
 * a pet card be left alone. Anything not clearly a pet keeps the old behaviour, so crops are safe.
 */
let cardShowsPet = false;

/**
 * A pet's card always carries a Strength attribute; a crop or egg card never does. That is the one
 * field that tells them apart in the state, so it is what decides whether the card is a pet's.
 */
function cardStateIsPet(nextState: GardenCardState): boolean {
  const attributes = nextState?.card?.attributes;
  return Array.isArray(attributes) && attributes.some(attribute => attribute?.key === 'strength');
}

/** Re-hooks the card whenever the game hands us a new engine. */
function hookGardenInfoCard(engine: ReturnType<typeof quinoaEngine>): void {
  if (!engine || typeof engine.getSystem !== 'function') {
    nativeGardenCardHook = null;
    return;
  }
  const view = engine.getSystem('gardenInfoCard')?.view;
  if (!view || typeof view.setState !== 'function' || nativeGardenCardHook?.view === view || view.__gardenCompanionEstimateHook) return;
  const originalSetState = view.setState;
  const originalRebuild = view.rebuild;
  const hook: NativeGardenCardHook = { view, originalSetState, sourceState: null, signature: '' };
  view.setState = function(nextState: GardenCardState) {
    // Decide from the card being set whether it is a pet's, so the estimate can be kept off it. Set
    // before the signature is worked out, since that is what reads it.
    cardShowsPet = cardStateIsPet(nextState);
    hook.sourceState = cleanGardenCardState(nextState);
    hook.signature = nativeEstimateSignature();
    return originalSetState.call(this, decorateGardenCardState(hook.sourceState, hook.signature));
  };
  // The game rebuilds the card inside its layout pass, just before positioning the sections, so
  // reshaping it here lands in the same frame.
  if (typeof originalRebuild === 'function') view.rebuild = function(...args: unknown[]) {
    const result = originalRebuild.apply(this, args);
    try { relayoutNativeEstimates(this, hook.signature); } catch (error) { warn('Crop estimates could not lay out the crop card.', error); }
    return result;
  };
  // The layout pass stacks the card above the action buttons from each section's stored height. If
  // anything grows the card after our relayout - another mod reshaping it too - that height is stale
  // and the card slides down behind the Harvest button. Measured after the pass, and when the card
  // has outgrown its height the pass is run once more (no rebuild this time) with the corrected one.
  const originalLayout = view.layout;
  if (typeof originalLayout === 'function') view.layout = function(...args: unknown[]) {
    const result = originalLayout.apply(this, args);
    try { if (fitCardSectionHeight(this)) originalLayout.apply(this, args); } catch (error) { warn('Crop estimates could not check the crop card height.', error); }
    return result;
  };
  view.__gardenCompanionEstimateHook = true;
  nativeGardenCardHook = hook;
  if (view.state) view.setState(view.state);
  document.getElementById('gc-turtle')?.remove();
  syncCropEstimates();
}

function refreshNativeGardenCard(): boolean {
  const hook = nativeGardenCardHook;
  if (!hook || hook.view.container?.destroyed) {
    if (hook) nativeGardenCardHook = null;
    return false;
  }
  const signature = nativeEstimateSignature();
  if (hook.sourceState && signature !== hook.signature) {
    hook.signature = signature;
    hook.originalSetState.call(hook.view, decorateGardenCardState(hook.sourceState, signature));
  }
  document.getElementById('gc-turtle')?.remove();
  return true;
}

function renderTurtleOverlay(): void {
  if (refreshNativeGardenCard()) return;
  let overlay = document.getElementById('gc-turtle');
  // Lines first: finding the card walks the scene graph, and in fallback mode this runs four times a
  // second, so there is no reason to look for a card when nothing wants to be drawn on it.
  const lines = cardLines();
  if (!lines.length) { overlay?.remove(); return; }
  const bounds = findPixiCard();
  if (!bounds) { overlay?.remove(); return; }
  if (!overlay) { overlay = document.createElement('div'); overlay.id = 'gc-turtle'; document.body.appendChild(overlay); }
  overlay.replaceChildren(...lines.map(text => Object.assign(document.createElement('div'), { textContent: text })));
  overlay.style.left = `${Math.round(bounds.centerX)}px`;
  overlay.style.top = `${Math.round(bounds.top - 5)}px`;
}

/**
 * The growth row counts down, so the card is refreshed on a tick - but only while a crop or egg is
 * selected and a row could be showing. On the game's own card that is once a second, which is as
 * fine as the countdown reads; the DOM fallback also has to follow the card as the camera moves, so
 * it keeps the quicker tick.
 */
const cardTicker = createTicker(renderTurtleOverlay, 1000);
const overlayTicker = createTicker(renderTurtleOverlay, 250);

export function syncCropEstimates(): void {
  const wanted = (feature('turtleTimer') || feature('cropValues') || feature('cropProtection'))
    && Boolean(state.currentEgg || (Array.isArray(state.currentCrop) && state.currentCrop.length));
  const native = Boolean(nativeGardenCardHook && !nativeGardenCardHook.view.container?.destroyed);
  cardTicker.sync(wanted && native);
  overlayTicker.sync(wanted && !native);
  // One last pass on the way out, so rows for a crop that is no longer selected are taken down.
  if (!wanted) renderTurtleOverlay();
}

export function installCropEstimates(): void {
  onQuinoaEngine(hookGardenInfoCard);
  onStateChange(syncCropEstimates);
}
