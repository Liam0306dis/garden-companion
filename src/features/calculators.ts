import type { Pet } from '../types.js';
import { config } from '../config.js';
import { CYCLE_MINUTES, DAY_STAGES, LUNAR_SHARE, LUNAR_STAGE, NIGHT_STRENGTH_BONUS, stageMinutes, type DayStage } from '../day-stage.js';
import { ABILITY_DETAILS, EGG_CATALOG, EXCLUDED_TRACKED_ABILITIES, UNREACHABLE_ABILITIES, HUNGER_MINUTES, MAX_TEAM_PETS, MUTATION_CATALOG, MUTATION_GROUP_LABELS, MUTATION_GROUPS, mutationsInGroup, PASSIVE_REQUIRED_WEATHER, PET_CATALOG, PLANT_CATALOG, plantName } from '../constants.js';
import { abilityEffectText } from '../ability-effect.js';
import { maxSizeMultiplier, sizeFromScale } from '../crop-size.js';
import { bindListSearch } from '../list-search.js';
import { catalogMutationMultiplier } from '../mutation-value.js';
import { page } from '../page.js';
import { panelActions } from '../panel-actions.js';
import { abilityXpPerHour, activePets, allPets, crystalStrengthBonus, mutationFace, petDiet, petMetrics, petSprite, produceSprite, STRENGTH_CRYSTAL_BONUS } from '../pets.js';
import { state } from '../state.js';
import { escapeHtml, formatDuration, humanize, NUMBER_LOCALE } from '../utils.js';
import { weatherLabel } from './weather-timer.js';

/** The Dust, Crop Value, Food, Granter and XP calculators. */

// Mythic is the enum's key, which the build reads; Mythical its value, which a catalog picked up at
// runtime carries. Divine and Celestial were missing, which priced a Phoenix like a Common.
const DUST_RARITY: Record<string, number> = { Common: 1, Uncommon: 2, Rare: 5, Legendary: 10, Mythic: 50, Mythical: 50, Divine: 50, Celestial: 100 };
const DUST_HATCH_MUTATION = (1 - .01 - .001) + .01 * 25 + .001 * 50;
/**
 * A species' share of the egg it hatched from, as a percentage - the game reads the pet's own source
 * egg, so a species two eggs share is priced by the one it actually came out of. A pet with no
 * recorded egg falls back to the first egg that hatches it.
 */
function hatchPercent(species: string, eggId?: string): number {
  const eggs = Object.entries(EGG_CATALOG);
  const weights = (eggId && EGG_CATALOG[eggId]?.spawnWeights)
    || eggs.map(([, egg]) => egg.spawnWeights).find(spawn => species in spawn);
  if (!weights) return 100;
  const total = Object.values(weights).reduce((sum, weight) => sum + (weight ?? 0), 0);
  return total > 0 ? (weights[species] ?? 0) / total * 100 : 100;
}

// Crop regrow or grow minutes. Not present in the game bundle, so these come from the standalone
// calculators. (Full-hunger minutes per species now live in constants as HUNGER_MINUTES.)
const CROP_REGROW: Record<string, [number, number]> = {
  Cacao: [90, 30], Squash: [15, 5], Date: [180, 60], DragonFruit: [7.5, 2.5], Pepper: [5, 2], Lychee: [15, 5],
  Coconut: [90, 30], Apple: [30, 10], Banana: [112.5, 37.5], Camellia: [135, 45], Chrysanthemum: [270, 90],
  Eggplant: [180, 60], Lemon: [90, 30], Peach: [135, 45], Pear: [135, 45], Poinsettia: [9, 3], PricklyPear: [90, 30],
  Strawberry: [15 / 60, 5 / 60], Tomato: [1, 20 / 60], BurrosTail: [4.5, 1.5], FavaBean: [12, 2], PassionFruit: [90, 30],
  Blueberry: [33 / 60, 11 / 60], Cabbage: [52 / 60, 0], Corn: [45 / 60, 0], Grape: [22.5, 0], Sunflower: [1320, 0],
  Habanero: [15, 5], Persimmon: [90, 30], Marigold: [240, 0],
  // Timed in game during the Haunt event.
  DeadlyNightshade: [45, 15],
};
const CROP_GROW: Record<string, number> = {
  Daffodil: 50 / 60, Lily: 4, Carrot: 4 / 60, Aloe: 45 / 60, Bamboo: 1320, Cactus: 180, Beet: 1, Clover: 6,
  Delphinium: 25 / 60, FourLeafClover: 6, Gentian: 1.5, Leek: 1.5, Mushroom: 1320, OrangeTulip: 8 / 60,
  Pumpkin: 35, VioletCort: 1320, Watermelon: 12,
  Cardoon: 2, Milkcap: 1320, Echeveria: 20, Saffron: 2, Cattail: 3, Daisy: 1.5,
  // Timed in game during the Haunt event. A Foxfire Spore plants about six crops, ripening 5 minutes apart
  // from the first at 15.
  GhostPlant: 10, Foxfire: 15,
  Lavender: 100 / 60,
};
/** Minutes between a patch seed's crops ripening, where they do not all ripen together. */
const PATCH_RIPEN_STEP: Record<string, number> = { Foxfire: 5 };

/** The game's own sell-dust multipliers, before size: rarity, how rare the hatch was, and colour. */
export function dustMultiplier(species: string, mutations: string[] = [], eggId?: string): number {
  const rarity = DUST_RARITY[PET_CATALOG[species]?.rarity || ''] || 1;
  const hatch = hatchPercent(species, eggId);
  const hatchMultiplier = hatch >= 51 ? 1 : hatch >= 11 ? 2 : hatch >= 5 ? 5 : 10;
  const colour = mutations.includes('Rainbow') ? 50 : mutations.includes('Gold') ? 25 : 1;
  return 100 * rarity * hatchMultiplier * colour;
}

/**
 * What the pet sells for once at maximum Strength. The game scales by Strength over maximum Strength
 * as well as size, so a pet still levelling sells for less than this until it gets there.
 */
export function petMaxDust(pet: Pet): number {
  return Math.floor(dustMultiplier(pet.petSpecies, pet.mutations || [], pet.sourceEggId) * Number(pet.targetScale || 1));
}

/**
 * The Strengths of the active pets carrying Dust Boost, strongest first and capped at the three that
 * can be active at once. These fill the slot inputs unless the player has typed over them.
 */
function detectedDustBoostStrengths(): number[] {
  return activePets()
    .filter(pet => pet.abilities?.includes('DustBoost'))
    .map(pet => petMetrics(pet)?.maxStrength ?? 100)
    .sort((left, right) => right - left)
    .slice(0, MAX_TEAM_PETS);
}

/** A slot's Strength: the player's override, else the detected active pet, else empty (no booster). */
function dustBoostStrengthFor(index: number, detected = detectedDustBoostStrengths()): number | null {
  return dustBoostStrengths[index] ?? detected[index] ?? null;
}

export function setDustBoostStrength(index: number, strength: number | null): void {
  dustBoostStrengths[index] = strength;
}

export function setDustCrystal(on: boolean): void {
  dustCrystal = on;
}

/**
 * Active pets with the Dust Boost ability raise the Magic Dust a sold pet yields. It triggers on
 * sellPet: each has a strength-scaled chance to add a strength-scaled percentage, so its expected
 * contribution is that chance times that amount, and up to three boosters sum. Chance and amount come
 * from the catalog so a bundle update carries them. The crystal toggle lends every booster its flat
 * Strength bonus, and each slot's Strength can be overridden or filled in by hand.
 */
export function dustBoostEffect(): { multiplier: number; count: number; percent: number; maxMultiplier: number; maxPercent: number; procChance: number } {
  const details = ABILITY_DETAILS.DustBoost;
  const baseChance = Number(details?.baseProbability || 0);
  const baseAmount = Number(details?.baseParameters?.petDustIncreasePercentage || 0);
  const none = { multiplier: 1, count: 0, percent: 0, maxMultiplier: 1, maxPercent: 0, procChance: 0 };
  if (baseChance <= 0 || baseAmount <= 0) return none;
  const bonus = dustCrystal ? STRENGTH_CRYSTAL_BONUS : 0;
  const detected = detectedDustBoostStrengths();
  const boosters: Array<{ chance: number; amount: number }> = [];
  for (let index = 0; index < MAX_TEAM_PETS; index++) {
    const base = dustBoostStrengthFor(index, detected);
    if (base == null) continue;
    const scale = Math.max(.25, (base + bonus) / 100);
    boosters.push({ chance: Math.min(1, baseChance / 100 * scale), amount: baseAmount / 100 * scale });
  }
  if (!boosters.length) return none;
  // Procs do not stack: at most one pet's boost lands on a sale - the strongest that fires - so the
  // ceiling is a single proc, and extra pets only raise the chance of getting a boost, never its
  // size. The average is each pet's amount times the chance it procs while no stronger one did.
  boosters.sort((left, right) => right.amount - left.amount);
  let expected = 0, noneStronger = 1;
  for (const booster of boosters) {
    expected += booster.amount * booster.chance * noneStronger;
    noneStronger *= 1 - booster.chance;
  }
  const maxAmount = boosters[0].amount;
  return { multiplier: 1 + expected, count: boosters.length, percent: expected * 100, maxMultiplier: 1 + maxAmount, maxPercent: maxAmount * 100, procChance: (1 - noneStronger) * 100 };
}

type DustBoost = ReturnType<typeof dustBoostEffect>;

/** The dust a total becomes on a sale where Dust Boost procs - the value a real, exact pet pays out. */
function boostProcLine(total: number, boost: DustBoost): string {
  return `on a Dust Boost proc (+${boost.maxPercent.toFixed(1)}%): ${Math.round(total * boost.maxMultiplier).toLocaleString(NUMBER_LOCALE)} dust`;
}

/**
 * The expected dust once Dust Boost is folded in over many sales. This is what an egg estimate wants,
 * since a hatch is already an average over random pets and sizes, so the proc chance averages in too.
 */
function boostAvgLine(total: number, boost: DustBoost): string {
  return `with Dust Boost (avg +${boost.percent.toFixed(1)}%): ${Math.round(total * boost.multiplier).toLocaleString(NUMBER_LOCALE)} dust`;
}

/** How the boost behaves: a flat proc that does not stack, and how often a sale lands one. */
function boostCeilingNote(boost: DustBoost): string {
  if (!boost.count) return '';
  return `A Dust Boost proc adds <b>+${boost.maxPercent.toFixed(1)}%</b> and doesn't stack, so it is the same however many pets fire. With ${boost.count} booster${boost.count === 1 ? '' : 's'} about <b>${boost.procChance.toFixed(0)}%</b> of sales land a proc. The egg estimate folds in the average (+${boost.percent.toFixed(1)}%); the pet total shows a sale that procs.`;
}

function eggDustRange(eggId: string): { low: number; average: number; high: number } {
  const weights = EGG_CATALOG[eggId]?.spawnWeights || {};
  const total = Object.values(weights).reduce((sum, weight) => sum + weight, 0) || 1;
  let low = 0, average = 0, high = 0;
  for (const [species, weight] of Object.entries(weights)) {
    const share = weight / total;
    const multiplier = dustMultiplier(species, [], eggId);
    const maxScale = PET_CATALOG[species]?.maxScale || 1;
    low += share * Math.floor(multiplier);
    average += share * Math.floor(multiplier * (1 + maxScale) / 2);
    high += share * Math.floor(multiplier * maxScale);
  }
  return { low: low * DUST_HATCH_MUTATION, average: average * DUST_HATCH_MUTATION, high: high * DUST_HATCH_MUTATION };
}

function heldEggs(): Array<{ eggId: string; quantity: number }> {
  const counts = new Map<string, number>();
  const items = (state.slot?.data?.inventory?.items || []) as unknown as Array<{ itemType?: string; eggId?: string; quantity?: number }>;
  const stored = (state.slot?.data?.inventory?.storages || []).flatMap(storage => (storage.items || []) as unknown as Array<{ itemType?: string; eggId?: string; quantity?: number }>);
  for (const item of [...items, ...stored]) {
    if (item?.itemType !== 'Egg' || !item.eggId) continue;
    counts.set(item.eggId, (counts.get(item.eggId) || 0) + Number(item.quantity || 1));
  }
  for (const tile of Object.values(state.slot?.data?.garden?.tileObjects || {})) {
    const eggId = (tile as { eggId?: string } | undefined)?.eggId;
    if (eggId) counts.set(eggId, (counts.get(eggId) || 0) + 1);
  }
  return [...counts].map(([eggId, quantity]) => ({ eggId, quantity })).sort((left, right) => right.quantity - left.quantity);
}

let calculatorTab = 'dust';
const dustSelection = new Set<string>();
let dustSearch = '';
/** Whether to reckon Dust Boost with a Strength Crystal down, lending every booster its flat bonus. */
let dustCrystal = false;
/** Per-slot Strength overrides for the Dust Boost pets. null falls back to a detected active pet. */
const dustBoostStrengths: Array<number | null> = [null, null, null];
let granterAbility = 'RainbowGranter';
const granterStrengths: Array<number | null> = [null, null, null];
const granterEnabled = [true, true, true];
/**
 * Whether to reckon the strengths with a Strength Crystal down. Off by default so the sliders mean
 * what they say; the point is to be able to flip it and see what the ability is worth either way.
 */
let granterCrystal = false;
const foodSlots: Array<{ species: string; food: string } | null> = [null, null, null];

const CALCULATOR_TABS = [['dust', 'Dust'], ['value', 'Crop Value'], ['food', 'Food'], ['granter', 'Granters'], ['xp', 'XP']];

/** Each extra player in the room is worth ten percent, and the game caps the whole bonus at double. */
const FRIEND_STEP = .1;
const FRIEND_CAP = 2;
const MAX_FRIENDS = 5;

let valueSpecies = '';
/** Held as a position along the size range so switching crop keeps the slider where you left it. */
let valueSizeFraction = 1;
let valueMutations: Record<string, string> = {};
let valueFriends = 0;

function cropCatalog(species: string) {
  return PLANT_CATALOG[species]?.crop;
}

function valueSpeciesList(): string[] {
  return Object.keys(PLANT_CATALOG).filter(species => Number(cropCatalog(species)?.baseSellPrice) > 0);
}

function currentValueSpecies(): string {
  const list = valueSpeciesList();
  return list.includes(valueSpecies) ? valueSpecies : list[0] || '';
}

function friendMultiplier(friends: number): number {
  return Math.min(FRIEND_CAP, 1 + Math.max(0, Math.floor(friends)) * FRIEND_STEP);
}

interface CropValue { base: number; scale: number; maxScale: number; weight: number; sizePercent: number; mutation: number; friend: number; each: number; total: number }

/**
 * Crop value, following the game exactly: a crop's colour mutation multiplies, and every other
 * mutation adds its own multiplier less one on top. That reproduces the combination table the game
 * shows, and keeps working for mutations added after this was written.
 * Size, weight and value are all the numbers the game itself prints on a crop's card.
 */
function cropValueFor(species: string, sizeFraction: number, selected: string[], friends: number): CropValue {
  const crop = cropCatalog(species);
  const base = Number(crop?.baseSellPrice) || 0;
  // The slider is a 0-1 size fraction, scaled up to the crop's maxSizeMultiplier.
  const maxScale = maxSizeMultiplier(crop);
  const scale = 1 + Math.max(0, Math.min(1, sizeFraction)) * (maxScale - 1);
  const mutation = catalogMutationMultiplier(selected);
  const friend = friendMultiplier(friends);
  // The game rounds the crop before the room bonus, then rounds the bonused total.
  const each = Math.round(base * scale * mutation);
  return {
    base, scale, maxScale, mutation, friend, each,
    weight: scale * (Number(crop?.baseWeight) || 0),
    sizePercent: sizeFromScale(maxScale, scale),
    total: Math.round(each * friend),
  };
}

/** The game's own weight formatting: enough decimals to stay readable at any crop size. */
function formatWeight(weight: number): string {
  if (weight <= 0) return '-';
  const digits = weight < 1 ? 2 : weight < 10 ? 1 : 0;
  return weight.toLocaleString(NUMBER_LOCALE, { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** Spells out how the total was reached, so a surprising number can be traced rather than trusted. */
function valueBreakdown(value: CropValue): string {
  const parts = [`${value.base.toLocaleString(NUMBER_LOCALE)} base`, `${Number(value.scale.toFixed(2))} size`];
  if (value.mutation !== 1) parts.push(`${Number(value.mutation.toFixed(2))} mutations`);
  const each = `${parts.join(' x ')} = ${value.each.toLocaleString(NUMBER_LOCALE)}`;
  return value.friend === 1 ? each : `${each} each, x${Number(value.friend.toFixed(2))} for players`;
}

export function setValueSpecies(species: string): void {
  valueSpecies = species;
}

export function setValueSize(fraction: number): void {
  valueSizeFraction = Math.max(0, Math.min(1, fraction));
}

export function setValueFriends(friends: number): void {
  valueFriends = Math.max(0, Math.min(MAX_FRIENDS, Math.round(friends)));
}

/** Groups are exclusive: a crop never carries two colours, two weathers, or two times at once. */
export function setValueMutation(group: string, id: string): void {
  valueMutations = { ...valueMutations, [group]: valueMutations[group] === id ? '' : id };
}

export function clearValueMutations(): void {
  valueMutations = {};
}

function selectedValueMutations(): string[] {
  return MUTATION_GROUPS.map(group => valueMutations[group]).filter(Boolean);
}

export function setCalculatorTab(tab: string): void {
  calculatorTab = tab;
}

export function toggleDustPet(petId: string, selected: boolean): void {
  if (selected) dustSelection.add(petId);
  else dustSelection.delete(petId);
}

export function setDustSelection(petIds: string[]): void {
  dustSelection.clear();
  for (const petId of petIds) dustSelection.add(petId);
}

export function setGranterCrystal(on: boolean): void {
  granterCrystal = on;
}

/** Switching ability drops any hand-set Strengths, since they described the previous ability. */
export function selectGranterAbility(ability: string): void {
  granterAbility = ability;
  granterStrengths[0] = granterStrengths[1] = granterStrengths[2] = null;
  granterEnabled[0] = granterEnabled[1] = granterEnabled[2] = true;
}

export function setFoodSlot(index: number, slot: { species: string; food: string }): void {
  foodSlots[index] = slot;
}

export function updateDustTotal(main: HTMLElement): void {
  const total = allPets().filter(pet => dustSelection.has(pet.id)).reduce((sum, pet) => sum + petMaxDust(pet), 0);
  const label = main.querySelector<HTMLElement>('[data-dust-total]');
  if (label) label.textContent = `${total.toLocaleString(NUMBER_LOCALE)} dust`;
  const boost = dustBoostEffect();
  const boosted = main.querySelector<HTMLElement>('[data-dust-boosted]');
  if (boosted) {
    boosted.textContent = boost.count ? boostProcLine(total, boost) : '';
    boosted.hidden = !boost.count;
  }
}

/** Refreshes everything the Dust Boost inputs feed: the headline percent, the egg line, the pets line. */
function updateDustBoost(main: HTMLElement): void {
  const boost = dustBoostEffect();
  const percent = main.querySelector<HTMLElement>('[data-dust-boost-percent]');
  if (percent) percent.textContent = boost.count ? `+${boost.maxPercent.toFixed(1)}% on proc` : 'none';
  const ceiling = main.querySelector<HTMLElement>('[data-dust-boost-max]');
  if (ceiling) {
    ceiling.innerHTML = boostCeilingNote(boost);
    ceiling.hidden = !boost.count;
  }
  const eggTotal = heldEggs().reduce((sum, { eggId, quantity }) => sum + eggDustRange(eggId).average * quantity, 0);
  const eggEl = main.querySelector<HTMLElement>('[data-dust-boosted-egg]');
  if (eggEl) {
    eggEl.textContent = boost.count ? boostAvgLine(eggTotal, boost) : '';
    eggEl.hidden = !boost.count;
  }
  updateDustTotal(main);
}

/** Redraw only when data used by the visible calculator has changed. */
export function calculatorsSignature(): string {
  const pets = allPets().map(pet => [
    pet.id, pet.petSpecies, pet.name, pet.location, pet.targetScale, pet.mutations, pet.abilities,
    calculatorTab === 'xp' ? petMetrics(pet)?.xpToMax : 0,
  ]);
  return JSON.stringify([calculatorTab, pets, heldEggs()]);
}

export function renderCalculators(): string {
  const tabs = CALCULATOR_TABS.map(([id, label]) =>
    `<button data-calc-tab="${id}" class="${id === calculatorTab ? 'active' : ''}">${label}</button>`).join('');
  const body = calculatorTab === 'xp' ? renderXpCalculator()
    : calculatorTab === 'granter' ? renderGranterCalculator()
    : calculatorTab === 'food' ? renderFoodCalculator()
      : calculatorTab === 'value' ? renderValueCalculator()
        : renderDustCalculator();
  return `<div class="gc-calc-tabs">${tabs}</div>${body}`;
}

function renderValueCalculator(): string {
  const species = currentValueSpecies();
  if (!species) return '<p class="gc-empty">No crops with a sell price were found in the catalog.</p>';
  const selected = selectedValueMutations();
  const value = cropValueFor(species, valueSizeFraction, selected, valueFriends);
  const sprite = produceSprite(species);
  const options = valueSpeciesList()
    .map(id => `<option value="${escapeHtml(id)}" ${id === species ? 'selected' : ''}>${escapeHtml(plantName(id))}</option>`)
    .join('');
  const groups = MUTATION_GROUPS.map(group => {
    const ids = mutationsInGroup(group);
    if (!ids.length) return '';
    const pills = ids.map(id => {
      const on = valueMutations[group] === id;
      const name = MUTATION_CATALOG[id]?.name || humanize(id);
      const face = mutationFace(id);
      return `<button class="gc-value-pill${on ? ' on' : ''}" title="${escapeHtml(name)}" data-value-mutation="${escapeHtml(group)}" data-value-mutation-id="${escapeHtml(id)}">${face}<small>x${MUTATION_CATALOG[id]?.coinMultiplier}</small></button>`;
    }).join('');
    return `<div class="gc-value-group"><b>${escapeHtml(MUTATION_GROUP_LABELS[group] || group)}</b><div>${pills}</div></div>`;
  }).join('');
  const friendOptions = Array.from({ length: MAX_FRIENDS + 1 }, (_, count) =>
    `<option value="${count}" ${count === valueFriends ? 'selected' : ''}>${count + 1} (+${Math.round((friendMultiplier(count) - 1) * 100)}%)</option>`).join('');
  const atMax = value.scale >= value.maxScale - .0001;
  const weightLabel = cropCatalog(species)?.baseWeight ? `<b data-value-weight>${escapeHtml(formatWeight(value.weight))}</b><i>weight</i>` : '';
  return `<section class="gc-card gc-value-card">
<div class="gc-value-head"><span class="gc-shop-sprite">${sprite ? `<img src="${escapeHtml(sprite)}" alt="">` : ''}</span><select data-value-species>${options}</select></div>
<label class="gc-value-size"><span>Size<b data-value-size-percent>${value.sizePercent}%</b>${weightLabel}<em data-value-max ${atMax ? '' : 'hidden'}>max</em></span><input type="range" min="0" max="1000" step="1" value="${Math.round(valueSizeFraction * 1000)}" data-value-size></label>
<div class="gc-value-readout"><b data-value-each>${value.each.toLocaleString(NUMBER_LOCALE)}</b><span>coins each</span></div>
${groups}
<div class="gc-value-foot"><label><span>Players</span><select data-value-friends>${friendOptions}</select></label><button data-value-clear>Clear</button></div>
<div class="gc-value-result"><b data-value-total>${value.total.toLocaleString(NUMBER_LOCALE)}</b><small>coins</small></div>
<p class="gc-value-breakdown" data-value-breakdown>${escapeHtml(valueBreakdown(value))}</p>
</section>`;
}

/** The size slider updates in place: a full re-render would drop the drag half way through. */
export function updateValueSection(main: HTMLElement): void {
  const species = currentValueSpecies();
  if (!species) return;
  const value = cropValueFor(species, valueSizeFraction, selectedValueMutations(), valueFriends);
  const write = (selector: string, text: string) => {
    const node = main.querySelector<HTMLElement>(selector);
    if (node) node.textContent = text;
  };
  write('[data-value-total]', value.total.toLocaleString(NUMBER_LOCALE));
  write('[data-value-each]', value.each.toLocaleString(NUMBER_LOCALE));
  write('[data-value-weight]', formatWeight(value.weight));
  write('[data-value-size-percent]', `${value.sizePercent}%`);
  write('[data-value-breakdown]', valueBreakdown(value));
  const max = main.querySelector<HTMLElement>('[data-value-max]');
  if (max) max.hidden = value.scale < value.maxScale - .0001;
}

function renderDustCalculator(): string {
  const eggs = heldEggs();
  const eggRows = eggs.map(({ eggId, quantity }) => {
    const range = eggDustRange(eggId);
    const sprite = page.__gardenCompanionShopSprites?.[eggId];
    return `<tr><td><span class="gc-shop-sprite">${sprite ? `<img src="${escapeHtml(sprite)}" alt="">` : ''}</span>${escapeHtml(EGG_CATALOG[eggId]?.name || humanize(eggId))}</td><td>${quantity.toLocaleString(NUMBER_LOCALE)}</td><td>${Math.round(range.average).toLocaleString(NUMBER_LOCALE)}</td><td><b>${Math.round(range.average * quantity).toLocaleString(NUMBER_LOCALE)}</b><small>${Math.round(range.low * quantity).toLocaleString(NUMBER_LOCALE)} to ${Math.round(range.high * quantity).toLocaleString(NUMBER_LOCALE)}</small></td></tr>`;
  }).join('');
  const eggTotal = eggs.reduce((sum, { eggId, quantity }) => sum + eggDustRange(eggId).average * quantity, 0);
  const pets = allPets().map(pet => ({ pet, dust: petMaxDust(pet) })).sort((left, right) => right.dust - left.dust);
  const selectedTotal = pets.filter(row => dustSelection.has(row.pet.id)).reduce((sum, row) => sum + row.dust, 0);
  const boost = dustBoostEffect();
  const detected = detectedDustBoostStrengths();
  const slotInputs = Array.from({ length: MAX_TEAM_PETS }, (_unused, index) =>
    `<label class="gc-dust-boost-slot"><span>Pet ${index + 1} STR</span>`
    + `<input type="number" min="0" max="100" step="1" data-dust-str="${index}" value="${dustBoostStrengths[index] ?? ''}" placeholder="${detected[index] ?? 'none'}"></label>`).join('');
  const boostCard = `<section class="gc-card"><div class="gc-row"><h3>Dust Boost</h3><span class="gc-calc-total" data-dust-boost-percent>${boost.count ? `+${boost.maxPercent.toFixed(1)}% on proc` : 'none'}</span></div>`
    + `<p class="gc-note">Active pets with Dust Boost raise the Magic Dust from selling a pet. Each slot uses one of your active Dust Boost pets - type a Strength to override it, or to add a booster by hand. Only the three strongest apply.</p>`
    + `<div class="gc-dust-boost-slots">${slotInputs}</div>`
    + `<label class="gc-check"><input type="checkbox" data-dust-crystal ${dustCrystal ? 'checked' : ''}><span><b>Strength Crystal</b><small>${escapeHtml(crystalNote())}</small></span></label>`
    + `<p class="gc-note" data-dust-boost-max${boost.count ? '' : ' hidden'}>${boostCeilingNote(boost)}</p></section>`;
  const eggBoosted = `<small class="gc-dust-boosted" data-dust-boosted-egg${boost.count ? '' : ' hidden'}>${boost.count ? boostAvgLine(eggTotal, boost) : ''}</small>`;
  const petsBoosted = `<small class="gc-dust-boosted" data-dust-boosted${boost.count ? '' : ' hidden'}>${boost.count ? boostProcLine(selectedTotal, boost) : ''}</small>`;
  const petRows = pets.map(({ pet, dust }) => {
    const name = pet.name || PET_CATALOG[pet.petSpecies]?.name || humanize(pet.petSpecies);
    const metrics = petMetrics(pet);
    const mutations = (pet.mutations || []).filter(mutation => mutation === 'Gold' || mutation === 'Rainbow');
    return `<label class="gc-dust-row" data-filter-text="${escapeHtml(`${name} ${pet.petSpecies} ${pet.location}`.toLowerCase())}"><input type="checkbox" data-dust-pet="${escapeHtml(pet.id)}" ${dustSelection.has(pet.id) ? 'checked' : ''}>${petSprite(pet)}<span><b>${escapeHtml(name)}</b><small>${escapeHtml(pet.location)}${mutations.length ? ` | ${escapeHtml(mutations.join(' '))}` : ''}${metrics ? ` | max STR ${metrics.maxStrength}` : ''}</small></span><b class="gc-dust-value">${dust.toLocaleString(NUMBER_LOCALE)}</b></label>`;
  }).join('');
  return `<p class="gc-note">Dust values use your pets own sizes, so a sold pet at its maximum Strength is exact. Egg values are an estimate: a hatched pet rolls a random size, so the midpoint is shown with the full range beneath.</p>${boostCard}
<section class="gc-card"><div class="gc-row"><h3>Eggs you hold</h3><span class="gc-calc-total">${Math.round(eggTotal).toLocaleString(NUMBER_LOCALE)} dust${eggBoosted}</span></div>${eggs.length ? `<table class="gc-calc-table"><thead><tr><th>Egg</th><th>Held</th><th>Each</th><th>Total</th></tr></thead><tbody>${eggRows}</tbody></table>` : '<p class="gc-empty">No eggs in your inventory, storage, or garden.</p>'}</section>
<section class="gc-card"><div class="gc-row"><h3>Pets at maximum Strength</h3><span class="gc-calc-total"><span data-dust-total>${selectedTotal.toLocaleString(NUMBER_LOCALE)} dust</span>${petsBoosted}</span></div><div class="gc-row"><input class="gc-search" data-dust-search placeholder="Filter by pet name, species, or location" value="${escapeHtml(dustSearch)}"><button data-dust-all>Select all</button><button data-dust-none>Clear</button></div><div class="gc-dust-list gc-filter-list">${petRows || '<p class="gc-empty">No pets found.</p>'}</div></section>`;
}

function granterOptions(): Array<{ id: string; label: string; probability: number }> {
  return Object.entries(ABILITY_DETAILS)
    // Nothing no pet can have: the catalog carries unreleased tiers, and offering them to plan with
    // is offering a pet that cannot exist.
    .filter(([id, details]) => typeof details.baseProbability === 'number'
      && !EXCLUDED_TRACKED_ABILITIES.has(id)
      && !UNREACHABLE_ABILITIES.has(id))
    .map(([id, details]) => ({ id, label: details.name || humanize(id), probability: details.baseProbability as number }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

function granterPets(ability: string): Pet[] {
  return allPets()
    .filter(pet => (pet.abilities || []).includes(ability))
    .sort((left, right) => (petMetrics(right)?.maxStrength ?? 0) - (petMetrics(left)?.maxStrength ?? 0))
    .slice(0, 3);
}

/** The pet's own strength, before any crystal - which is what the slider shows and sets. */
function granterBaseStrength(index: number, pets: Pet[]): number {
  const pet = pets[index] as Pet | undefined;
  return granterStrengths[index] ?? (pet ? petMetrics(pet)?.maxStrength : undefined) ?? 100;
}

/**
 * What the ability actually rolls at. The crystal's ten is added on top of the slider rather than
 * folded into it, and deliberately not clamped to a hundred: the game adds the bonus to the
 * strength figure without a ceiling, so a maxed pet really does roll at 110.
 */
function granterStrengthFor(index: number, pets: Pet[]): number {
  return granterBaseStrength(index, pets) + (granterCrystal ? STRENGTH_CRYSTAL_BONUS : 0);
}

/** The selected ability's effect at one pet's strength, crystal included. */
function granterEffectText(index: number, pets: Pet[]): string {
  const details = ABILITY_DETAILS[granterAbility];
  return abilityEffectText(granterAbility, granterStrengthFor(index, pets), details?.trigger, details?.baseParameters);
}

function granterRows(): string {
  const pets = granterPets(granterAbility);
  return [0, 1, 2].map(index => {
    const pet = pets[index];
    const name = pet ? pet.name || PET_CATALOG[pet.petSpecies]?.name || humanize(pet.petSpecies) : `Pet ${index + 1}`;
    const strength = granterBaseStrength(index, pets);
    const source = pet ? `${escapeHtml(humanize(pet.petSpecies))} | ${escapeHtml(pet.location || '')}` : 'Not owned - set a Strength to plan ahead';
    const sprite = pet ? petSprite(pet) : '<span class="gc-pet-sprite"><i>?</i></span>';
    // What this pet's proc is actually worth, at its own strength and with the crystal if it is on.
    // The chance alone says how often something happens without ever saying what.
    const effect = granterEffectText(index, pets);
    return `<div class="gc-granter-row" data-active="${granterEnabled[index]}" data-owned="${Boolean(pet)}"><label class="gc-granter-head"><input type="checkbox" data-granter-on="${index}" ${granterEnabled[index] ? 'checked' : ''}>${sprite}<span><b>${escapeHtml(name)}</b><small>${source}</small></span></label><div class="gc-granter-slider"><input type="range" min="50" max="100" step="1" value="${strength}" data-granter-str="${index}"><b data-granter-value="${index}">${strength}</b></div><p class="gc-granter-effect" data-granter-effect="${index}">${escapeHtml(effect)}</p></div>`;
  }).join('');
}

function renderGranterCalculator(): string {
  const options = granterOptions();
  const ability = options.find(option => option.id === granterAbility) || options[0];
  if (ability) granterAbility = ability.id;
  const select = options.map(option => `<option value="${escapeHtml(option.id)}" ${option.id === granterAbility ? 'selected' : ''}>${escapeHtml(option.label)}</option>`).join('');
  return `<p class="gc-note">The three strongest pets you own with this ability are filled in automatically. Any ability can be planned without owning a pet for it by setting the Strength sliders yourself.</p>
<section class="gc-card"><h3>Ability</h3><select class="gc-calc-select" data-granter-ability>${select}</select><p class="gc-calc-hint" data-granter-hint>${granterHint()}</p>
<label class="gc-check gc-granter-crystal"><input type="checkbox" data-granter-crystal ${granterCrystal ? 'checked' : ''}><span><b>Strength Crystal</b><small>${escapeHtml(crystalNote())}</small></span></label></section>
<section class="gc-card"><h3>Pets</h3><div class="gc-granter-list">${granterRows()}</div></section>
<section class="gc-card"><h3>Combined</h3><div data-granter-results>${granterResults()}</div></section>`;
}

/** Says what the toggle is worth, and whether one is actually down, so the two are not confused. */
function crystalNote(): string {
  const placed = crystalStrengthBonus() > 0;
  return `+${STRENGTH_CRYSTAL_BONUS} STR to every pet while one is placed`
    + (placed ? ' - you have one running now' : '');
}

function granterHint(): string {
  const ability = granterOptions().find(option => option.id === granterAbility);
  if (!ability) return 'No chance-based abilities found.';
  const owned = granterPets(granterAbility).length;
  const source = owned ? `${owned} owned pet${owned === 1 ? '' : 's'} filled in` : 'You own no pet with this ability, so the sliders are yours to set';
  return `${ability.probability}% per minute at STR 100, rolled every second - ${source}. A nocturnal pet's night strength is averaged in.`;
}

/**
 * The pets' combined chance a second, averaged over when the ability can roll. A nocturnal pet
 * spends each stage at that stage's night strength; a lunar ability (Dawn, Amber Moon) only rolls in
 * those events, which fill sunrise. Each pet's chance per minute is capped at 99%, as the game's is.
 */
function granterCombinedPerSecond(probability: number, pets: Pet[]): number {
  const enabled = [0, 1, 2].filter(index => granterEnabled[index]);
  const inStage = (stage: DayStage) => 1 - enabled.reduce((miss, index) => {
    const strength = granterStrengthFor(index, pets) + (rollerNocturnal(granterAbility, pets[index]) ? NIGHT_STRENGTH_BONUS[stage] : 0);
    const perMinute = Math.min(.99, probability * strength / 100 / 100);
    return miss * Math.pow(1 - perMinute, 1 / 60);
  }, 1);
  const weather = PASSIVE_REQUIRED_WEATHER.get(granterAbility);
  if (weather && weather in LUNAR_SHARE) return inStage(LUNAR_STAGE);
  return DAY_STAGES.reduce((sum, stage) => sum + inStage(stage) * stageMinutes(stage), 0) / CYCLE_MINUTES;
}

function granterResults(): string {
  const ability = granterOptions().find(option => option.id === granterAbility);
  const pets = granterPets(granterAbility);
  const combined = ability ? granterCombinedPerSecond(ability.probability, pets) : 0;
  if (!(combined > 0)) return '<p class="gc-empty">Enable at least one pet to see proc estimates.</p>';
  const perMinute = (1 - Math.pow(1 - combined, 60)) * 100;
  return `<div class="gc-calc-grid"><div><small>Chance per minute</small><b>${perMinute.toFixed(2)}%</b></div><div><small>Average wait</small><b>${formatDuration(1000 / combined)}</b></div><div><small>95% within</small><b>${formatDuration(-Math.log(1 - .95) / combined * 1000)}</b></div><div><small>99% within</small><b>${formatDuration(-Math.log(1 - .99) / combined * 1000)}</b></div></div>`;
}

/** Redraws the per-pet effect lines, which move with the sliders and with the crystal toggle. */
function refreshGranterEffects(main: HTMLElement): void {
  const pets = granterPets(granterAbility);
  main.querySelectorAll<HTMLElement>('[data-granter-effect]').forEach(node => {
    node.textContent = granterEffectText(Number(node.dataset.granterEffect), pets);
  });
}

export function updateGranterResults(main: HTMLElement): void {
  const container = main.querySelector<HTMLElement>('[data-granter-results]');
  if (container) container.innerHTML = granterResults();
}

export function updateGranterSection(main: HTMLElement): void {
  const list = main.querySelector<HTMLElement>('.gc-granter-list');
  if (list) {
    list.innerHTML = granterRows();
    bindGranterRows(main);
  }
  const hint = main.querySelector<HTMLElement>('[data-granter-hint]');
  if (hint) hint.textContent = granterHint();
  updateGranterResults(main);
}

export function bindGranterRows(main: HTMLElement): void {
  const crystalToggle = main.querySelector<HTMLInputElement>('[data-granter-crystal]');
  if (crystalToggle) crystalToggle.onchange = () => {
    setGranterCrystal(crystalToggle.checked);
    refreshGranterEffects(main);
    updateGranterResults(main);
  };
  main.querySelectorAll<HTMLInputElement>('[data-granter-on]').forEach(input => input.onchange = () => {
    granterEnabled[Number(input.dataset.granterOn)] = input.checked;
    input.closest('.gc-granter-row')?.setAttribute('data-active', String(input.checked));
    updateGranterResults(main);
  });
  main.querySelectorAll<HTMLInputElement>('[data-granter-str]').forEach(input => input.oninput = () => {
    const index = Number(input.dataset.granterStr);
    granterStrengths[index] = Number(input.value);
    const label = main.querySelector(`[data-granter-value="${index}"]`);
    if (label) label.textContent = input.value;
    refreshGranterEffects(main);
    updateGranterResults(main);
  });
}

/**
 * How long it takes to level a pet to its maximum Strength with one or two XP boosters on the team.
 *
 * A weather booster - Amber XP Boost (Red Fox) in Amber Moon, Dawn XP Boost (Ostrich) in Dawn, Snow
 * XP Boost (Snow Fox, Puffin) in Snow, Thunder XP Boost (Platypus) in a Thunderstorm - only rolls
 * while its weather runs, so for those the answer is a count of ten-minute events. The plain
 * XP Boosts roll whatever the weather, so for those it is a stretch of active play instead. The
 * pet's own 1 XP a second is counted alongside either way. These are averages: the boosts are
 * rolls, so a real run lands either side of them.
 */
const XP_BOOSTER_OPTIONS: Array<{ ability: string; weather?: string }> = ([
  { ability: 'AmberXpBoost', weather: 'AmberMoon' },
  { ability: 'DawnXpBoost', weather: 'Dawn' },
  { ability: 'SnowyPetXpBoost', weather: 'Frost' },
  { ability: 'SnowyPetXpBoostII', weather: 'Frost' },
  { ability: 'ThunderXpBoost', weather: 'Thunderstorm' },
  { ability: 'PetXpBoost' },
  { ability: 'PetXpBoostII' },
  { ability: 'PetXpBoostIII' },
] as Array<{ ability: string; weather?: string }>).filter(option => ABILITY_DETAILS[option.ability] && !UNREACHABLE_ABILITIES.has(option.ability));
/** Every weather runs ten minutes. */
const XP_EVENT_SECONDS = 600;
const XP_BOOSTERS = 2;
const XP_CUSTOM = 'custom';

let xpBoosterAbility = 'AmberXpBoost';
let xpTarget = '';
let xpCustomSpecies = '';
let xpCustomStrength = 70;
let xpCustomMax = 100;
const xpBoosterStrengths: Array<number | null> = [null, null];
const xpBoosterEnabled = [true, false];

function xpOption(): { ability: string; weather?: string } {
  return XP_BOOSTER_OPTIONS.find(option => option.ability === xpBoosterAbility) ?? XP_BOOSTER_OPTIONS[0];
}

function xpAbility(): string {
  return xpOption().ability;
}

/** What one result is counted in: a weather event, or an hour of play for a booster that ignores weather. */
function xpWindowSeconds(): number {
  return xpOption().weather ? XP_EVENT_SECONDS : 3600;
}

function petLabel(pet: Pet): string {
  return pet.name || PET_CATALOG[pet.petSpecies]?.name || humanize(pet.petSpecies);
}

/** Owned pets still short of their maximum, the only ones there is anything to work out for. */
function xpTargetPets(): Pet[] {
  return allPets()
    .filter(pet => (petMetrics(pet)?.xpToMax ?? 0) > 0)
    .sort((left, right) => petLabel(left).localeCompare(petLabel(right)));
}

function xpSpeciesOptions(): string[] {
  return Object.keys(PET_CATALOG).filter(species => Number(PET_CATALOG[species]?.hoursToMature) > 0)
    .sort((left, right) => (PET_CATALOG[left]?.name || left).localeCompare(PET_CATALOG[right]?.name || right));
}

function currentXpTarget(): string {
  if (xpTarget === XP_CUSTOM) return XP_CUSTOM;
  const pets = xpTargetPets();
  return pets.some(pet => pet.id === xpTarget) ? xpTarget : pets[0]?.id ?? XP_CUSTOM;
}

/** Its own strength rather than one a crystal is lending it, which is what levelling runs from. */
function ownStrength(metrics: { maxStrength: number; xpToMax: number; xpPerLevel: number }): number {
  return metrics.maxStrength - Math.ceil(metrics.xpToMax / metrics.xpPerLevel);
}

/** XP still needed and the Strength it runs between, for an owned pet or one set by hand. */
function xpNeeded(): { xp: number; strength: number; maxStrength: number } | null {
  const target = currentXpTarget();
  if (target !== XP_CUSTOM) {
    const metrics = petMetrics(allPets().find(pet => pet.id === target));
    if (!metrics) return null;
    return { xp: metrics.xpToMax, strength: ownStrength(metrics), maxStrength: metrics.maxStrength };
  }
  const hours = Number(PET_CATALOG[xpCustomSpecies || xpSpeciesOptions()[0] || '']?.hoursToMature || 0);
  if (!hours) return null;
  const xpPerLevel = Math.floor(3600 * hours / 30);
  return { xp: Math.max(0, xpCustomMax - xpCustomStrength) * xpPerLevel, strength: xpCustomStrength, maxStrength: xpCustomMax };
}

function xpBoosterPets(): Pet[] {
  return allPets()
    .filter(pet => (pet.abilities || []).includes(xpAbility()))
    .sort((left, right) => (petMetrics(right)?.strength ?? 0) - (petMetrics(left)?.strength ?? 0))
    .slice(0, XP_BOOSTERS);
}

/** The pet's own strength: the slider it fills in stops at 100, and a crystal does not last a levelling. */
function xpBoosterStrength(index: number, pets: Pet[]): number {
  const metrics = petMetrics(pets[index]);
  return xpBoosterStrengths[index] ?? (metrics ? ownStrength(metrics) : 100);
}

/**
 * Whether the pet rolling an ability gains strength at night. Its species is the owned pet's, or
 * with none owned, every species that can roll the ability (Amber XP Boost is only the Red Fox's,
 * a nocturnal pet).
 */
function rollerNocturnal(ability: string, pet: Pet | undefined): boolean {
  const species = pet?.petSpecies ? [pet.petSpecies] : Object.keys(PET_CATALOG).filter(id => PET_CATALOG[id]?.abilities?.includes(ability));
  return species.length > 0 && species.every(id => PET_CATALOG[id]?.nocturnal);
}

function xpBoosterNocturnal(index: number, pets: Pet[]): boolean {
  return rollerNocturnal(xpAbility(), pets[index]);
}

/**
 * Average XP one booster adds to each active pet over one event, or one hour for a non-weather
 * booster. A lunar event fills sunrise, so a nocturnal booster always rolls it with sunrise's
 * strength; a nocturnal booster that ignores weather spends each stage at that stage's strength.
 */
function xpBoosterPerWindow(index: number, pets: Pet[]): number {
  const details = ABILITY_DETAILS[xpAbility()];
  const chance = Number(details?.baseProbability || 0);
  const bonus = Number(details?.baseParameters?.bonusXp || 0);
  const strength = xpBoosterStrength(index, pets);
  const nocturnal = xpBoosterNocturnal(index, pets);
  const at = (stage: DayStage) => abilityXpPerHour(strength + (nocturnal ? NIGHT_STRENGTH_BONUS[stage] : 0), chance, bonus);
  const weather = xpOption().weather;
  // A Hydro booster's weather comes at any stage, so it is counted at its own strength.
  const perHour = weather
    ? weather in LUNAR_SHARE ? at(LUNAR_STAGE) : at('day')
    : DAY_STAGES.reduce((sum, stage) => sum + at(stage) * stageMinutes(stage), 0) / CYCLE_MINUTES;
  return perHour * xpWindowSeconds() / 3600;
}

function xpBoosterEffect(index: number, pets: Pet[]): string {
  const weather = xpOption().weather;
  const night = !xpBoosterNocturnal(index, pets) ? '' : !weather ? ', nights counted' : weather in LUNAR_SHARE ? ' at sunrise' : '';
  return `~${Math.round(xpBoosterPerWindow(index, pets)).toLocaleString(NUMBER_LOCALE)} XP/${xpOption().weather ? 'event' : 'hour'}${night}`;
}

/** The answer column: the event count or play time large, with what it is made of underneath. */
function xpResults(): string {
  const needed = xpNeeded();
  if (!needed) return '<p class="gc-empty">Pick a pet to level.</p>';
  if (needed.xp <= 0) return '<p class="gc-empty">Already at its maximum Strength.</p>';
  const pets = xpBoosterPets();
  const boost = Array.from({ length: XP_BOOSTERS }, (_, index) => index)
    .filter(index => xpBoosterEnabled[index])
    .reduce((sum, index) => sum + xpBoosterPerWindow(index, pets), 0);
  const window = xpWindowSeconds();
  const perWindow = window + boost;
  const format = (value: number) => Math.round(value).toLocaleString(NUMBER_LOCALE);
  const row = (label: string, value: string) => `<div><span>${label}</span><b>${value}</b></div>`;
  const weather = xpOption().weather;
  const head = `<div class="gc-xp-stats">${row('Strength', `${needed.strength} &rarr; ${needed.maxStrength}`)}${row('XP to max', format(needed.xp))}`;
  if (!weather) {
    return `<div class="gc-xp-answer" data-time><b>${formatDuration(needed.xp / perWindow * 3600 * 1000)}</b><span>of active play</span></div>`
      + `${head}${row('XP per hour', format(perWindow))}</div>`
      + '<small class="gc-xp-foot">Averages. The pet must be active and fed throughout.</small>';
  }
  const events = Math.ceil(needed.xp / perWindow);
  return `<div class="gc-xp-answer"><b>${events.toLocaleString(NUMBER_LOCALE)}</b><span>${escapeHtml(weatherLabel(weather))} event${events === 1 ? '' : 's'}</span></div>`
    + `${head}${row('XP per event', format(perWindow))}${row('Weather time', formatDuration(events * window * 1000))}</div>`
    + '<small class="gc-xp-foot">Averages. The pet must be active and fed throughout.</small>';
}

function xpBoosterRows(): string {
  const pets = xpBoosterPets();
  return Array.from({ length: XP_BOOSTERS }, (_, index) => {
    const pet = pets[index] as Pet | undefined;
    const strength = xpBoosterStrength(index, pets);
    const name = pet ? petLabel(pet) : `Booster ${index + 1}`;
    const sprite = pet ? petSprite(pet) : '<span class="gc-pet-sprite"><i>?</i></span>';
    return `<div class="gc-granter-row" data-active="${xpBoosterEnabled[index]}" data-owned="${Boolean(pet)}"><label class="gc-granter-head"><input type="checkbox" data-xp-on="${index}" ${xpBoosterEnabled[index] ? 'checked' : ''}>${sprite}<span><b>${escapeHtml(name)}</b><small>${pet ? '' : 'Not owned &middot; '}<span data-xp-effect="${index}">${xpBoosterEffect(index, pets)}</span></small></span></label><div class="gc-granter-slider"><input type="range" min="50" max="100" step="1" value="${strength}" data-xp-str="${index}"><b data-xp-value="${index}">${strength}</b></div></div>`;
  }).join('');
}

function renderXpCalculator(): string {
  const target = currentXpTarget();
  const boosters = XP_BOOSTER_OPTIONS.map(({ ability, weather }) =>
    `<option value="${ability}" ${ability === xpAbility() ? 'selected' : ''}>${escapeHtml(ABILITY_DETAILS[ability]?.name || humanize(ability))} - ${weather ? `${escapeHtml(weatherLabel(weather))} only` : 'any weather'}</option>`).join('');
  const targets = xpTargetPets().map(pet =>
    `<option value="${escapeHtml(pet.id)}" ${pet.id === target ? 'selected' : ''}>${escapeHtml(petLabel(pet))} (${escapeHtml(humanize(pet.petSpecies))}, STR ${ownStrength(petMetrics(pet)!)}/${petMetrics(pet)!.maxStrength})</option>`).join('')
    + `<option value="${XP_CUSTOM}" ${target === XP_CUSTOM ? 'selected' : ''}>Set by hand</option>`;
  const species = xpCustomSpecies || xpSpeciesOptions()[0] || '';
  const custom = target === XP_CUSTOM
    ? `<div class="gc-xp-custom"><select data-xp-species>${xpSpeciesOptions().map(id => `<option value="${escapeHtml(id)}" ${id === species ? 'selected' : ''}>${escapeHtml(PET_CATALOG[id]?.name || humanize(id))}</option>`).join('')}</select>`
      + `<label><span>STR</span><input type="number" min="50" max="100" step="1" value="${xpCustomStrength}" data-xp-current></label>`
      + `<label><span>Max</span><input type="number" min="80" max="100" step="1" value="${xpCustomMax}" data-xp-max></label></div>`
    : '';
  return `<section class="gc-card gc-xp"><div class="gc-xp-inputs">
<label class="gc-xp-field"><span>Booster ability</span><select class="gc-calc-select" data-xp-booster>${boosters}</select></label>
<label class="gc-xp-field"><span>Pet to level</span><select class="gc-calc-select" data-xp-target>${targets}</select></label>${custom}
<div class="gc-xp-field"><span>Boosters</span><div class="gc-granter-list">${xpBoosterRows()}</div></div>
<small class="gc-xp-foot">Amber (Red Fox), Dawn (Ostrich), Snow (Snow Fox, Puffin) and Thunder (Platypus) XP Boosts only roll in their weather, so they are counted in events. Lunar events fill sunrise, so a nocturnal booster rolls them +${NIGHT_STRENGTH_BONUS[LUNAR_STAGE]} Strength. XP Boost rolls any time, so it is counted in hours.</small>
</div><div class="gc-xp-result" data-xp-results>${xpResults()}</div></section>`;
}

function bindXpCalculator(main: HTMLElement): void {
  const booster = main.querySelector<HTMLSelectElement>('[data-xp-booster]');
  if (!booster) return;
  const rerender = () => panelActions.renderPanelPreservingScroll();
  booster.onchange = () => {
    xpBoosterAbility = booster.value;
    // The strengths described the other ability's pets.
    xpBoosterStrengths.fill(null);
    rerender();
  };
  const target = main.querySelector<HTMLSelectElement>('[data-xp-target]')!;
  target.onchange = () => { xpTarget = target.value; rerender(); };
  const species = main.querySelector<HTMLSelectElement>('[data-xp-species]');
  if (species) species.onchange = () => { xpCustomSpecies = species.value; rerender(); };
  const results = () => { main.querySelector<HTMLElement>('[data-xp-results]')!.innerHTML = xpResults(); };
  // A half-typed number keeps the last good value rather than flashing a nonsense result.
  const clamp = (value: string, min: number, max: number, fallback: number) => {
    const number = Math.round(Number(value));
    return value.trim() !== '' && Number.isFinite(number) ? Math.max(min, Math.min(max, number)) : fallback;
  };
  const current = main.querySelector<HTMLInputElement>('[data-xp-current]');
  if (current) current.oninput = () => { xpCustomStrength = clamp(current.value, 50, 100, xpCustomStrength); results(); };
  const max = main.querySelector<HTMLInputElement>('[data-xp-max]');
  if (max) max.oninput = () => { xpCustomMax = clamp(max.value, 80, 100, xpCustomMax); results(); };
  main.querySelectorAll<HTMLInputElement>('[data-xp-on]').forEach(input => input.onchange = () => {
    xpBoosterEnabled[Number(input.dataset.xpOn)] = input.checked;
    input.closest('.gc-granter-row')?.setAttribute('data-active', String(input.checked));
    results();
  });
  main.querySelectorAll<HTMLInputElement>('[data-xp-str]').forEach(input => input.oninput = () => {
    const index = Number(input.dataset.xpStr);
    xpBoosterStrengths[index] = Number(input.value);
    main.querySelector(`[data-xp-value="${index}"]`)!.textContent = input.value;
    main.querySelector(`[data-xp-effect="${index}"]`)!.textContent = xpBoosterEffect(index, xpBoosterPets());
    results();
  });
}

export function foodSlotValue(index: number): { species: string; food: string } {
  const saved = foodSlots[index];
  if (saved) return saved;
  const pet = activePets()[index];
  const species = pet?.petSpecies || Object.keys(PET_CATALOG)[index] || 'Worm';
  const diet = petDiet(species);
  const choice = config.petFoodChoices?.[species] || '';
  return { species, food: diet.includes(choice) ? choice : diet[0] || '' };
}

function renderFoodCalculator(): string {
  const slots = [0, 1, 2].map(foodSlotValue);
  const demand = new Map<string, number>();
  for (const slot of slots) {
    const maxHunger = Number(PET_CATALOG[slot.species]?.maxHunger || 0);
    const minutes = HUNGER_MINUTES[slot.species];
    const value = Number(page.__gardenCompanionPlantPrice?.(slot.food) || 0);
    if (!maxHunger || !minutes || !value || !slot.food) continue;
    const perHour = maxHunger / minutes * 60 / Math.min(value, maxHunger);
    demand.set(slot.food, (demand.get(slot.food) || 0) + perHour);
  }
  const rows = [...demand].sort((left, right) => right[1] - left[1]).map(([crop, need]) => {
    const plant = PLANT_CATALOG[crop];
    const slotCount = Math.max(1, Number(plant?.slots || 1));
    const sprite = produceSprite(crop);
    let cover = 'Timing unknown';
    let output = '';
    if (plant?.regrows && CROP_REGROW[crop]) {
      const [first, step] = CROP_REGROW[crop];
      const cycle = first + step * (slotCount - 1);
      const perPlant = slotCount * (60 / cycle);
      const plants = Math.max(1, Math.ceil(need / perPlant));
      cover = `${plants} plant${plants === 1 ? '' : 's'}`;
      output = `${(plants * perPlant).toFixed(1)} fruit/hr from ${plants} plant${plants === 1 ? '' : 's'} (${perPlant.toFixed(1)} each)`;
    } else if (!plant?.regrows && CROP_GROW[crop]) {
      // A patch seed plants several crops (a Foxfire Spore 5 to 7), so seeds are counted by the
      // average a seed gives rather than one seed per crop - which had 3 Snakes on Foxfire wanting
      // 2 spores an hour when one every three hours feeds them.
      const [fewest, most] = plant?.cropsPerSeed ?? [1, 1];
      const perSeed = (fewest + most) / 2;
      const seeds = need / perSeed;
      // A seed's crops are all picked by the time its last one ripens, which for a staggered patch is
      // well after the first: six Foxfire take 15 + 5 x 5 = 40 minutes, not 15.
      const perTile = perSeed * 60 / (CROP_GROW[crop] + (PATCH_RIPEN_STEP[crop] ?? 0) * (perSeed - 1));
      const tiles = Math.max(1, Math.ceil(need / perTile));
      cover = perSeed > 1 ? `${seeds < 10 ? seeds.toFixed(1) : Math.ceil(seeds)} seeds/hr` : `${Math.ceil(need)} seeds/hr`;
      output = `${tiles} tile${tiles === 1 ? '' : 's'} replanted continuously${perSeed > 1 ? ` (~${perSeed} crops per seed)` : ''}`;
    }
    return `<tr><td><span class="gc-shop-sprite">${sprite ? `<img src="${escapeHtml(sprite)}" alt="">` : ''}</span>${escapeHtml(plantName(crop))}</td><td><b>${need.toFixed(1)}</b>/hr</td><td>${escapeHtml(cover)}<small>${escapeHtml(output)}</small></td></tr>`;
  }).join('');
  const petOptions = Object.keys(PET_CATALOG).filter(species => petDiet(species).length)
    .sort((left, right) => (PET_CATALOG[left]?.name || left).localeCompare(PET_CATALOG[right]?.name || right));
  const slotCards = slots.map((slot, index) => {
    const species = petOptions.map(name => `<option value="${escapeHtml(name)}" ${name === slot.species ? 'selected' : ''}>${escapeHtml(PET_CATALOG[name]?.name || humanize(name))}</option>`).join('');
    const foods = petDiet(slot.species).map(crop => `<option value="${escapeHtml(crop)}" ${crop === slot.food ? 'selected' : ''}>${escapeHtml(plantName(crop))}</option>`).join('');
    const minutes = HUNGER_MINUTES[slot.species];
    return `<div class="gc-food-slot"><select data-food-pet="${index}">${species}</select><select data-food-crop="${index}">${foods}</select><small>${minutes ? `Full hunger lasts ${minutes} min` : 'Hunger timing unknown'}</small></div>`;
  }).join('');
  return `<p class="gc-note">Pick three pets and what you feed them to see the produce needed each hour, and how many plants or seeds cover it. Crop values use base sell prices, so mutated fruit feeds for longer than shown.</p>
<section class="gc-card"><h3>Team</h3><div class="gc-food-slots">${slotCards}</div></section>
<section class="gc-card"><h3>Produce needed each hour</h3>${rows ? `<table class="gc-calc-table"><thead><tr><th>Produce</th><th>Need</th><th>Covered by</th></tr></thead><tbody>${rows}</tbody></table>` : '<p class="gc-empty">Choose pets with a food to see the demand.</p>'}</section>`;
}

export function bindCalculatorEvents(main: HTMLElement): void {
  main.querySelectorAll<HTMLButtonElement>('[data-calc-tab]').forEach(button => button.onclick = () => { setCalculatorTab(button.dataset.calcTab || ''); panelActions.renderPanel(); });
  main.querySelectorAll<HTMLInputElement>('[data-dust-pet]').forEach(input => input.onchange = () => {
    toggleDustPet(input.dataset.dustPet!, input.checked);
    updateDustTotal(main);
  });
  main.querySelector('[data-dust-all]')?.addEventListener('click', () => {
    setDustSelection(allPets().map(pet => pet.id));
    panelActions.renderPanelPreservingScroll();
  });
  main.querySelector('[data-dust-none]')?.addEventListener('click', () => { setDustSelection([]); panelActions.renderPanelPreservingScroll(); });
  const dustCrystalToggle = main.querySelector<HTMLInputElement>('[data-dust-crystal]');
  if (dustCrystalToggle) dustCrystalToggle.onchange = () => { setDustCrystal(dustCrystalToggle.checked); updateDustBoost(main); };
  main.querySelectorAll<HTMLInputElement>('[data-dust-str]').forEach(input => input.oninput = () => {
    const raw = input.value.trim();
    setDustBoostStrength(Number(input.dataset.dustStr), raw === '' ? null : Math.max(0, Math.min(100, Math.round(Number(raw) || 0))));
    updateDustBoost(main);
  });
  const dustSearchInput = main.querySelector<HTMLInputElement>('[data-dust-search]');
  bindListSearch(dustSearchInput);
  dustSearchInput?.addEventListener('input', () => { dustSearch = dustSearchInput.value; });
  const valueSpeciesSelect = main.querySelector<HTMLSelectElement>('[data-value-species]');
  if (valueSpeciesSelect) valueSpeciesSelect.onchange = () => { setValueSpecies(valueSpeciesSelect.value); panelActions.renderPanelPreservingScroll(); };
  const valueSize = main.querySelector<HTMLInputElement>('[data-value-size]');
  if (valueSize) valueSize.oninput = () => { setValueSize(Number(valueSize.value) / 1000); updateValueSection(main); };
  main.querySelector('[data-value-clear]')?.addEventListener('click', () => { clearValueMutations(); panelActions.renderPanelPreservingScroll(); });
  main.querySelectorAll<HTMLButtonElement>('[data-value-mutation]').forEach(button => button.onclick = () => {
    setValueMutation(button.dataset.valueMutation!, button.dataset.valueMutationId!);
    panelActions.renderPanelPreservingScroll();
  });
  const valueFriendSelect = main.querySelector<HTMLSelectElement>('[data-value-friends]');
  if (valueFriendSelect) valueFriendSelect.onchange = () => { setValueFriends(Number(valueFriendSelect.value)); updateValueSection(main); };
  main.querySelector('[data-granter-ability]')?.addEventListener('change', event => {
    selectGranterAbility((event.target as HTMLSelectElement).value);
    updateGranterSection(main);
  });
  if (main.querySelector('[data-granter-ability]')) bindGranterRows(main);
  bindXpCalculator(main);
  main.querySelectorAll<HTMLSelectElement>('[data-food-pet]').forEach(select => select.onchange = () => {
    const species = select.value;
    const diet = petDiet(species);
    const choice = config.petFoodChoices?.[species] || '';
    setFoodSlot(Number(select.dataset.foodPet), { species, food: diet.includes(choice) ? choice : diet[0] || '' });
    panelActions.renderPanelPreservingScroll();
  });
  main.querySelectorAll<HTMLSelectElement>('[data-food-crop]').forEach(select => select.onchange = () => {
    const index = Number(select.dataset.foodCrop);
    setFoodSlot(index, { species: foodSlotValue(index).species, food: select.value });
    panelActions.renderPanelPreservingScroll();
  });
}
