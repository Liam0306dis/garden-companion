import type { Pet, ProduceItem } from './types.js';
import { ABILITY_DETAILS, HUNGER_MINUTES, MUTATION_CATALOG, PASSIVE_REQUIRED_WEATHER, PET_CATALOG, PLANT_CATALOG, STACKED_PASSIVE_BY_ABILITY } from './constants.js';
import { slotScale } from './crop-size.js';
import { CYCLE_MINUTES, DAY_STAGES, dayStageAt, LUNAR_SHARE, LUNAR_STAGE, NIGHT_STRENGTH_BONUS, stageMinutes, type DayStage } from './day-stage.js';
import { catalogMutationMultiplier } from './mutation-value.js';
import { sendQuinoaCommand } from './game-connection.js';
import { page } from './page.js';
import { state } from './state.js';
import { TOOL_IDS } from './tool-ids.js';
import { escapeHtml, humanize, NUMBER_LOCALE, waitFor } from './utils.js';

/** Everything derived from the player's pets: where they are, how they look, and how strong they are. */

export function allPets() {
  const data = state.slot?.data || {};
  const active = (data.petSlots || []).map(pet => ({ ...pet, location: 'Active' }));
  const inventory = (data.inventory?.items || []).filter(item => item.itemType === 'Pet').map(pet => ({ ...pet, location: 'Inventory' }));
  const stored = (data.inventory?.storages || []).flatMap(storage => (storage.items || []).filter(item => item.itemType === 'Pet').map(pet => ({ ...pet, location: humanize(storage.decorId || 'Storage') })));
  const seen = new Set();
  return [...active, ...inventory, ...stored].filter(pet => pet.id && !seen.has(pet.id) && seen.add(pet.id));
}

export function activePets(): Pet[] {
  return state.slot?.data?.petSlots || [];
}

export function heldProduce(): ProduceItem[] {
  const items = (state.slot?.data?.inventory?.items || []) as unknown as ProduceItem[];
  return items.filter(item => item?.itemType === 'Produce' && item.species && item.id);
}

/** Item ids the player has locked with the game's padlock, which the game will not feed or sell. */
export function favouritedIds(): Set<string> {
  const ids = (state.slot?.data?.inventory as { favoritedItemIds?: unknown } | undefined)?.favoritedItemIds;
  return new Set(Array.isArray(ids) ? ids.map(String) : []);
}

export function produceValue(item: ProduceItem): number {
  const base = Number(page.__gardenCompanionPlantPrice?.(item.species) || 0) || 1;
  // Produce carries an integer `size` (50-100); its sell value scales with the crop's
  // maxSizeMultiplier exactly as slotScale computes.
  return base * slotScale(PLANT_CATALOG[item.species ?? '']?.crop, item) * catalogMutationMultiplier(item.mutations || []);
}

export function petDiet(species: string): string[] {
  return PET_CATALOG[species]?.diet || [];
}

export function produceSprite(species: string): string {
  return page.__gardenCompanionProduceSprites?.[species] || page.__gardenCompanionShopSprites?.[species] || '';
}

/** The game's own mutation icon, keyed by mutation id. Empty until the sprite atlases finish. */
export function mutationSprite(mutation: string): string {
  return page.__gardenCompanionMutationSprites?.[mutation] || '';
}

/**
 * A mutation's icon, or its name whenever the icon has not loaded or no longer exists. Labelled, it is
 * the icon (if any) followed by the name.
 */
export function mutationFace(mutation: string, labelled = false): string {
  const name = MUTATION_CATALOG[mutation]?.name || humanize(mutation);
  const icon = mutationSprite(mutation);
  if (labelled) return `${icon ? `<img src="${escapeHtml(icon)}" alt="">` : ''}${escapeHtml(name)}`;
  return icon ? `<img src="${escapeHtml(icon)}" alt="${escapeHtml(name)}">` : `<span>${escapeHtml(name)}</span>`;
}

const spriteReadyListeners = new Set<() => void>();

/**
 * Atlases decode well after the page loads, so anything drawn before then falls back to plain text
 * and has to be redrawn once the art lands. The loader only calls one page-level hook, so features
 * subscribe here rather than each claiming that hook and silently replacing the last one.
 */
export function onSpritesReady(listener: () => void): void {
  spriteReadyListeners.add(listener);
  if (spriteReadyListeners.size > 1) return;
  const previous = page.__gardenCompanionPetSpritesReady;
  page.__gardenCompanionPetSpritesReady = () => {
    previous?.();
    for (const notify of spriteReadyListeners) {
      try { notify(); } catch {}
    }
  };
}

const mutatedPetSprites = new Map<string, string>();
const pendingPetSprites = new Set<string>();

/**
 * The game ships one sprite per species, so Gold and Rainbow pets are tinted here on a canvas and
 * cached. Rendering is async, so any sprite already on the page is swapped in when it finishes.
 */
function renderMutatedPetSprite(key: string, source: string, mutation: string): void {
  if (mutatedPetSprites.has(key) || pendingPetSprites.has(key)) return;
  pendingPetSprites.add(key);
  const image = new Image();
  image.onload = () => {
    try {
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context = canvas.getContext('2d');
      if (!context) return;
      context.drawImage(image, 0, 0);
      if (mutation === 'gold') {
        context.globalCompositeOperation = 'source-atop';
        context.globalAlpha = .7;
        context.fillStyle = 'rgb(235,200,0)';
        context.fillRect(0, 0, canvas.width, canvas.height);
      } else {
        const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
        let minimum = canvas.width + canvas.height;
        let maximum = 0;
        for (let y = 0; y < canvas.height; y += 2) for (let x = 0; x < canvas.width; x += 2) {
          if (pixels[(y * canvas.width + x) * 4 + 3] < 8) continue;
          minimum = Math.min(minimum, x + y);
          maximum = Math.max(maximum, x + y);
        }
        if (maximum <= minimum) { minimum = 0; maximum = canvas.width + canvas.height; }
        const gradient = context.createLinearGradient(minimum / 2, minimum / 2, maximum / 2, maximum / 2);
        ['#ff1744', '#ff9100', '#ffea00', '#00e676', '#2979ff', '#d500f9'].forEach((color, index, colors) => gradient.addColorStop(index / (colors.length - 1), color));
        context.globalCompositeOperation = 'color';
        context.globalAlpha = 1;
        context.fillStyle = gradient;
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
      context.globalAlpha = 1;
      context.globalCompositeOperation = 'destination-in';
      context.drawImage(image, 0, 0);
      const result = canvas.toDataURL('image/png');
      mutatedPetSprites.set(key, result);
      document.querySelectorAll<HTMLImageElement>('img[data-pet-mutation-key]').forEach(element => {
        if (element.dataset.petMutationKey === key) element.src = result;
      });
    } finally {
      pendingPetSprites.delete(key);
    }
  };
  image.onerror = () => pendingPetSprites.delete(key);
  image.src = source;
}

/** A pet carries at most one colour mutation, and Rainbow wins when both are somehow present. */
export function petOverlay(pet: Pet): string {
  const mutations = pet.mutations || [];
  return mutations.includes('Rainbow') ? 'rainbow' : mutations.includes('Gold') ? 'gold' : '';
}

/**
 * The sprite URL for a pet, tinted for its colour mutation once that render finishes. Callers that
 * draw rather than emit markup use this, since the tint is cached asynchronously and the plain
 * sprite is the right thing to show until it lands.
 */
export function petSpriteSource(pet: Pet): string | undefined {
  const source = page.__gardenCompanionPetSprites?.[pet.petSpecies];
  const overlay = petOverlay(pet);
  if (!source || !overlay) return source;
  const key = `${pet.petSpecies}:${overlay}`;
  renderMutatedPetSprite(key, source, overlay);
  return mutatedPetSprites.get(key) || source;
}

export function petSprite(pet: Pet): string {
  const source = page.__gardenCompanionPetSprites?.[pet.petSpecies];
  const overlay = petOverlay(pet);
  const mutationKey = source && overlay ? `${pet.petSpecies}:${overlay}` : '';
  if (source && overlay) renderMutatedPetSprite(mutationKey, source, overlay);
  const displayedSource = mutationKey ? mutatedPetSprites.get(mutationKey) || source : source;
  return `<span class="gc-pet-sprite">${displayedSource ? `<img src="${escapeHtml(displayedSource)}" alt="${escapeHtml(pet.petSpecies)}"${mutationKey ? ` data-pet-mutation-key="${escapeHtml(mutationKey)}"` : ''}>` : `<i>${escapeHtml((PET_CATALOG[pet.petSpecies]?.name || pet.petSpecies || '?').slice(0, 1))}</i>`}</span>`;
}

/**
 * Some abilities only work in a specific weather (the Snowy/Dawn/Amber/Thunder variants). This is
 * true for a plain ability with no weather requirement, and only in the matching weather otherwise.
 */
export function abilityActiveInWeather(ability: string): boolean {
  const weather = PASSIVE_REQUIRED_WEATHER.get(ability);
  return !weather || state.game?.weather === weather;
}

/** Combined Hunger Boost across the active team, as the percentage the bar's lifetime is extended by. */
function teamHungerBoostPercent(team: Pet[]): number {
  let total = 0;
  for (const pet of team) {
    if (Number(pet.hunger) <= 0) continue;
    const strength = abilityStrength(pet);
    for (const ability of pet.abilities ?? []) {
      if (STACKED_PASSIVE_BY_ABILITY.get(ability)?.key !== 'HungerBoost' || !abilityActiveInWeather(ability)) continue;
      total += Number(ABILITY_DETAILS[ability]?.baseParameters?.hungerRefundPercentage || 0) * strength / 100;
    }
  }
  return total;
}

/**
 * How often the team's Hunger Restore procs fire, and how big one is as a fraction of the bar it
 * lands in. Each ability rolls on its own, so two pets carrying Restore II do not make a proc worth
 * more - there are simply twice as many of them, which is why the rates are added rather than
 * combined. Expectation is linear, so the sum holds even on a tick where both fire. The per-second
 * chance uses the same model as the ability panel.
 *
 * Rate and size are kept apart because a proc cannot overfill a bar, so how much of it actually
 * lands depends on the target - which the caller knows and this does not.
 */
function teamHungerRestore(team: Pet[]): { procsPerSecond: number; capFraction: number } {
  let procsPerSecond = 0;
  let weightedCap = 0;
  for (const pet of team) {
    if (Number(pet.hunger) <= 0) continue;
    const strength = abilityStrength(pet);
    for (const ability of pet.abilities ?? []) {
      const restore = ABILITY_DETAILS[ability]?.baseParameters?.hungerRestorePercentage;
      const chance = ABILITY_DETAILS[ability]?.baseProbability;
      if (restore == null || !chance || !abilityActiveInWeather(ability)) continue;
      const perSecondChance = 1 - Math.pow(1 - chance * strength / 10000, 1 / 60);
      procsPerSecond += perSecondChance;
      // Weighted by rate, so a team mixing Restore II and III gets the size its procs average out to.
      weightedCap += perSecondChance * (restore * strength / 100) / 100;
    }
  }
  return { procsPerSecond, capFraction: procsPerSecond > 0 ? weightedCap / procsPerSecond : 0 };
}

/**
 * What one proc is worth to a bar that is `fill` full, averaged over its descent to empty.
 *
 * A proc gives its whole share unless the bar lacks the room, so the top `cap` of a bar is a zone
 * where procs are cut short - a turtle sitting near full throws most of every proc away, which is
 * why measured procs on one averaged a quarter of their cap while a fast-draining bee got 94% of
 * its own. Below that zone nothing is lost, so the descent is split at the boundary and the two
 * parts weighted by how much of the fall each accounts for.
 */
function restorePerProc(fill: number, cap: number): number {
  if (fill <= 0) return 0;
  const clipped = Math.max(0, fill - (1 - cap)) / fill;
  const averageRoomWhileClipped = ((1 - fill) + cap) / 2;
  return clipped * averageRoomWhileClipped + (1 - clipped) * cap;
}

/**
 * Hunger drains at a fixed rate per species (a full bar lasts HUNGER_MINUTES[species] minutes), but
 * the active team bends that rate: Hunger Boost passively slows depletion and Hunger Restore
 * periodically tops bars back up. Both are team-wide, so the whole active team is needed. Returns the
 * seconds this pet's bar will last, Infinity when the team out-restores the drain, or null when the
 * timing or the hunger value is unknown.
 */
export function hungerSecondsRemaining(pet: Pet, team: Pet[]): number | null {
  const maximum = Number(PET_CATALOG[pet.petSpecies]?.maxHunger || 0);
  const minutes = HUNGER_MINUTES[pet.petSpecies];
  const value = Number(pet.hunger);
  if (!maximum || !minutes || !Number.isFinite(value)) return null;
  if (value <= 0) return 0;
  // Work in fractions of a full bar per second, so the pet's own max cancels out of both terms.
  const fraction = Math.min(1, value / maximum);
  // The game calls this a hunger refund and describes it as reducing the depletion rate, so the
  // boost is taken off the rate rather than added to the lifetime: refunding 60% of what is eaten
  // leaves 40% being spent, which makes a 60-minute bar last 150 minutes rather than 96. The two
  // readings barely differ at 10% and are miles apart by 90%, which is as high as three pets can
  // stack it - a ceiling that only means anything if 100% would be a bar that never empties.
  const drainPerSecond = Math.max(0, 1 - teamHungerBoostPercent(team) / 100)
    * crystalHungerRateMultiplier() / (minutes * 60);
  // A proc feeds one whole pet, never a share of one - but it picks uniformly among the active pets,
  // so across three of them this one is fed by roughly every third proc. Dividing the team's proc
  // rate by the active count is that long-run average, which is the only thing a single ETA can
  // show; the real bar jumps by a third of itself when a proc lands and drains untouched otherwise.
  const activeCount = Math.max(1, team.filter(member => member?.id).length);
  const restore = teamHungerRestore(team);
  const restorePerSecond = restore.procsPerSecond / activeCount * restorePerProc(fraction, restore.capFraction);
  const netPerSecond = drainPerSecond - restorePerSecond;
  if (netPerSecond <= 0) return Infinity;
  return fraction / netPerSecond;
}

interface HungerParts { title: string; percent: string; width: string; tone: string; eta: { label: string; tone: string } | null }

function hungerParts(pet: Pet, team?: Pet[]): HungerParts {
  const maximum = Number(PET_CATALOG[pet.petSpecies]?.maxHunger || 0);
  const value = Math.max(0, Number(pet.hunger || 0));
  const percent = maximum > 0 ? Math.min(100, value / maximum * 100) : value > 0 ? 100 : 0;
  const seconds = team ? hungerSecondsRemaining(pet, team) : null;
  return {
    // Hunger is fractional, and toLocaleString shows three decimals by default - 1458.723 then reads
    // as a number in the millions at a glance. The fraction is noise next to a 1500 point bar.
    title: `${Math.round(value).toLocaleString(NUMBER_LOCALE)} / ${maximum.toLocaleString(NUMBER_LOCALE)}`,
    percent: `${Math.round(percent)}%`,
    width: `${percent.toFixed(2)}%`,
    tone: percent < 20 ? 'low' : percent < 50 ? 'medium' : 'good',
    eta: seconds == null ? null : {
      label: seconds === Infinity ? 'Sustained' : seconds <= 0 ? 'Empty' : `Lasts ~${formatEstimate(seconds)}`,
      tone: seconds === Infinity ? 'good' : seconds <= 0 ? 'low' : seconds < 600 ? 'low' : seconds < 1800 ? 'medium' : 'good',
    },
  };
}

export function hungerDisplay(pet: Pet, team?: Pet[]): string {
  const parts = hungerParts(pet, team);
  const eta = parts.eta ? `<small class="gc-hunger-eta" data-tone="${parts.eta.tone}">${parts.eta.label}</small>` : '';
  return `<div class="gc-hunger" data-hunger-pet="${escapeHtml(pet.id)}" title="${escapeHtml(parts.title)}"><div><span>Hunger</span><b>${parts.percent}</b></div><i><u data-tone="${parts.tone}" style="width:${parts.width}"></u></i>${eta}</div>`;
}

/**
 * Rewrites one hunger block from live state without replacing it. The panel holds still while the
 * pointer is on it - redrawing under the cursor takes the hovered element and its tooltip with it -
 * so the values are refreshed in place as each block is entered, and the tooltip that follows the
 * hover is built from what the game reports right now rather than from the last full draw.
 */
export function refreshHungerDisplay(node: HTMLElement): void {
  const team = activePets();
  const pet = team.find(member => member?.id === node.dataset.hungerPet);
  if (!pet) return;
  const parts = hungerParts(pet, team);
  node.title = parts.title;
  const percent = node.querySelector('b');
  if (percent) percent.textContent = parts.percent;
  const fill = node.querySelector<HTMLElement>('u');
  if (fill) { fill.style.width = parts.width; fill.dataset.tone = parts.tone; }
  const eta = node.querySelector<HTMLElement>('.gc-hunger-eta');
  if (eta && parts.eta) { eta.textContent = parts.eta.label; eta.dataset.tone = parts.eta.tone; }
}

/**
 * A pet whose hunger has not arrived is not starving, it is unknown. Elsewhere an absent value can
 * safely read as zero and draw an empty bar; here it would raise an alarm over nothing.
 */
export function petIsStarving(pet: Pet): boolean {
  const hunger = Number(pet?.hunger);
  return Number.isFinite(hunger) && hunger <= 0;
}

/**
 * True only once every active pet has run out. A single hungry pet is normal and self-correcting;
 * the whole team at zero is the state where abilities have stopped and nothing will restart them.
 */
export function allActivePetsStarving(): boolean {
  const pets = activePets().filter(pet => pet?.id);
  return pets.length > 0 && pets.every(petIsStarving);
}

/**
 * The strength every pet is currently lent by a crystal on the farm.
 *
 * A Strength Crystal adds a flat ten while it runs, and the game applies it the same way we do -
 * `(strength + bonus) / 100` - so it is added to the figure rather than to a multiplier, and it is
 * not capped at a pet's own maximum. Crystals sit on the boardwalk as readily as the dirt, and stop
 * counting the moment their timer runs out, which is why both maps are read and the seconds checked.
 *
 * The same table lends a Hunger Crystal a 0.9 hunger rate and an XP Crystal a 1.1 XP rate. Those are
 * not applied here; only strength is.
 */
function activeCrystalTypes(): Set<string> {
  const garden = state.slot?.data?.garden;
  const tiles = [...Object.values(garden?.tileObjects || {}), ...Object.values(garden?.boardwalkTileObjects || {})];
  const types = new Set<string>();
  for (const tile of tiles) {
    // objectType is lower case where crystalType is not - the game writes `crystal` beside
    // `Strength`, so matching the casing of one against the other finds nothing at all.
    if (tile?.objectType !== 'crystal' || Number(tile.remainingActiveSeconds) <= 0) continue;
    if (typeof tile.crystalType === 'string') types.add(tile.crystalType);
  }
  return types;
}

/** What a Strength Crystal lends every pet while it runs. Shared so the granter planner, which
 *  reckons the same bonus without one being placed, cannot drift from what the game gives. */
export const STRENGTH_CRYSTAL_BONUS = 10;

export function crystalStrengthBonus(): number {
  return activeCrystalTypes().has('Strength') ? STRENGTH_CRYSTAL_BONUS : 0;
}

/**
 * How much slower hunger drains while a Hunger Crystal is up.
 *
 * A tenth off the rate, which the game applies as a multiplier on the rate rather than as time added
 * to the bar - so it belongs on the drain, where the team's own Hunger Boost is already applied.
 *
 * A second crystal of the same kind adds nothing. The game collects the active types into a set and
 * asks whether the type is present, so the effect is the same whether one is down or five; placing
 * another onto it extends how long it runs instead.
 */
export function crystalHungerRateMultiplier(): number {
  return activeCrystalTypes().has('Hunger') ? .9 : 1;
}

/**
 * How much faster active pets earn XP while an XP Crystal is up.
 *
 * The game states it plainly - "Active pets gain XP 10% faster" - so it multiplies the rate whole
 * rather than any one source of it. Applied to the team's rate for that reason, not to each ability.
 */
export function crystalXpRateMultiplier(): number {
  return activeCrystalTypes().has('XP') ? 1.1 : 1;
}

export function petMetrics(pet: Pet | undefined): { strength: number; maxStrength: number; xpPerLevel: number; xpToMax: number } | null {
  const info = PET_CATALOG[pet?.petSpecies || ''];
  if (!pet) return null;
  if (!info?.maxScale || info.maxScale <= 1 || !info.hoursToMature || !pet.targetScale) return null;
  const xpPerLevel = Math.floor(3600 * info.hoursToMature / 30);
  const maxStrength = Math.floor(((pet.targetScale - 1) / (info.maxScale - 1)) * 20 + 80);
  if (maxStrength < 80 || maxStrength > 100) return null;
  const levelProgress = Math.min(30, Math.floor(Number(pet.xp ?? 0) / xpPerLevel));
  const strength = maxStrength - 30 + levelProgress;
  const xpIntoLevel = Number(pet.xp ?? 0) % xpPerLevel;
  // Levelling is measured against the pet's own strength. A crystal lends strength without earning
  // any, so counting it here would report a pet as nearly maxed while the crystal was up and put
  // the estimate back the moment it expired.
  const xpToMax = strength >= maxStrength ? 0 : xpPerLevel - xpIntoLevel + xpPerLevel * (maxStrength - strength - 1);
  return { strength: strength + crystalStrengthBonus(), maxStrength, xpPerLevel, xpToMax };
}

/**
 * Every ability that grants XP over time, read from the catalog rather than listed here.
 *
 * The list used to be written out by hand and had three entries, so a pet carrying PetXpBoostIII or
 * any of the weather variants contributed nothing at all to the rate - and the Amber Egg's pets
 * arrive with AmberXpBoost, the strongest of the lot at 90% for 1400. Taking it from the catalog
 * means the next tier is picked up by capturing a bundle rather than by remembering to edit this.
 *
 * `continuous` is what separates them from the hatch abilities: PetAgeBoost also grants bonusXp, but
 * once when an egg hatches, which is not a rate and does not belong in a per-hour figure.
 */
function xpAbilityRate(ability: string): { baseChance: number; baseXp: number } | null {
  const details = ABILITY_DETAILS[ability];
  if (details?.trigger !== 'continuous') return null;
  const baseXp = Number(details.baseParameters?.bonusXp || 0);
  const baseChance = Number(details.baseProbability || 0);
  if (baseXp <= 0 || baseChance <= 0) return null;
  return { baseChance, baseXp };
}

/**
 * Expected XP an hour from one XP ability, to each active pet. Its chance per minute is the base
 * chance scaled by strength and capped at 99%, as the game's ability tooltip shows it - but it is
 * rolled every second, at the rate that makes that the chance of at least one proc in the minute, so
 * 99% is about 4.4 procs a minute rather than one. Each proc is the bonus XP scaled by strength too.
 */
export function abilityXpPerHour(strength: number, baseChance: number, baseXp: number): number {
  const multiplier = strength / 100;
  const chancePerMinute = Math.min(.99, Math.max(0, baseChance / 100 * multiplier));
  const chancePerSecond = 1 - (1 - chancePerMinute) ** (1 / 60);
  return 3600 * chancePerSecond * baseXp * multiplier;
}

/** Strength a nocturnal pet has on top of its own right now - the game scales its abilities by it. */
export function nightStrengthBonus(pet: Pet, now?: number): number {
  return PET_CATALOG[pet.petSpecies]?.nocturnal ? NIGHT_STRENGTH_BONUS[dayStageAt(now).stage] : 0;
}

/** The strength a pet's abilities roll at right now, crystal and night included. */
export function abilityStrength(pet: Pet, unknown = 100): number {
  return (petMetrics(pet)?.strength ?? unknown) + nightStrengthBonus(pet);
}

export function teamXpPerHour(pets: Pet[]): number {
  let total = 3600;
  for (const pet of pets) {
    if (pet.hunger <= 0) continue;
    const strength = abilityStrength(pet);
    for (const ability of pet.abilities ?? []) {
      // The weather variants only earn while their weather is running, the same test the passive
      // summary uses - counting them the rest of the time would overstate the rate most of the day.
      if (!abilityActiveInWeather(ability)) continue;
      const xpAbility = xpAbilityRate(ability);
      if (xpAbility) total += abilityXpPerHour(strength, xpAbility.baseChance, xpAbility.baseXp);
    }
  }
  return total * crystalXpRateMultiplier();
}

/**
 * XP an hour each active pet earns on average over whole day cycles, for how long levelling takes.
 * teamXpPerHour is the rate this minute, which a ten-minute Amber Moon multiplies several times over
 * and any other weather drops back to the base. Here an XP boost that ignores weather counts across
 * every stage, a nocturnal one at each stage's night strength, and a lunar one (Dawn, Amber Moon) for
 * its share of the sunrise those events fill, with sunrise's strength. Hydro weather (Rain, Frost,
 * Thunderstorm) comes when the server says, with no schedule to average over, so its boosts are left
 * out here and only counted while it runs (secondsToLevel).
 */
export function teamXpPerHourAveraged(pets: Pet[]): number {
  let total = 3600;
  for (const pet of pets) {
    if (pet.hunger <= 0) continue;
    const strength = petMetrics(pet)?.strength ?? 100;
    const nocturnal = Boolean(PET_CATALOG[pet.petSpecies]?.nocturnal);
    for (const ability of pet.abilities ?? []) {
      const xpAbility = xpAbilityRate(ability);
      if (!xpAbility) continue;
      const rate = (stage: DayStage) => abilityXpPerHour(strength + (nocturnal ? NIGHT_STRENGTH_BONUS[stage] : 0), xpAbility.baseChance, xpAbility.baseXp);
      const weather = PASSIVE_REQUIRED_WEATHER.get(ability);
      if (!weather) total += DAY_STAGES.reduce((sum, stage) => sum + rate(stage) * stageMinutes(stage), 0) / CYCLE_MINUTES;
      else if (LUNAR_SHARE[weather]) total += rate(LUNAR_STAGE) * LUNAR_SHARE[weather] * stageMinutes(LUNAR_STAGE) / CYCLE_MINUTES;
    }
  }
  return total * crystalXpRateMultiplier();
}

/**
 * How long earning `xp` takes: at the rate this minute until the running weather ends, then at the
 * day's average. So a Snow, Thunder, Dawn or Amber XP boost counts in full while its weather is up.
 */
export function secondsToLevel(xp: number, rateNow: number, averageRate: number, weatherSeconds: number): number {
  const duringWeather = rateNow * weatherSeconds / 3600;
  return xp <= duringWeather ? xp / rateNow * 3600 : weatherSeconds + (xp - duringWeather) / averageRate * 3600;
}

export function formatEstimate(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return 'Ready';
  const minutes = Math.ceil(seconds / 60);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor(minutes % 1440 / 60);
  const remainder = minutes % 60;
  return days ? `${days}d ${hours}h` : hours ? `${hours}h ${remainder}m` : `${minutes}m`;
}

/**
 * Tools in storage, which since build 1039 is a place they can be.
 *
 * The Tool Shack stores tools the way the Seed Silo stores seeds, and nothing before it could hold a
 * Tool at all - so code that summed every storage was summing zero, and code that read only the
 * loose inventory was right by accident. Neither is right now, and they want opposite answers: a
 * count to show the player includes the Shack, a check before using a tool must not, because a tool
 * can only be used once it is out.
 */
const TOOL_SHACK = 'ToolShack';
/** The game refuses an item at this many loose slots unless it can stack onto one already there. */
const INVENTORY_SLOTS = 100;
/** Most items the Tool Pouch pins (build 1884 `Xt`); a later pin is ignored. */
const TOOL_POUCH_SLOTS = 5;

type ToolRow = { itemType?: string; toolId?: string; quantity?: number };
type InventoryRow = ToolRow & { id?: string; species?: string; eggId?: string; decorId?: string };

function looseItems(): ToolRow[] {
  return (state.slot?.data?.inventory?.items || []) as unknown as ToolRow[];
}

/** An item's key as the game's `B` makes it: the instance id for one-offs, else the stack id. */
function inventoryKey(item: InventoryRow): string | null {
  const id = (() => {
    switch (item?.itemType) {
      case 'Produce': case 'Plant': case 'Pet': return item.id;
      case 'Seed': return item.species;
      case 'Tool': return 'id' in item ? item.id : item.toolId;
      case 'Egg': return item.eggId;
      case 'Decor': return item.decorId;
      default: return undefined;
    }
  })();
  return id ? `${item.itemType}:${id}` : null;
}

/**
 * Keys of the items pinned in the Tool Pouch, by the game's own rule (build 1884 inventory `I`):
 * `toolRing` in order, each key once, kept when it names a catalog stack - a seed, egg, decor or a
 * tool in TOOL_IDS stays pinned even at none - or a one-off still in the bag, and only the first
 * five. A running shard is a one-off, so its pin drops out once the shard is gone.
 */
export function toolPouchKeys(): Set<string> {
  const items = looseItems() as InventoryRow[];
  const keys = new Set<string>();
  for (const pin of state.slot?.data?.inventory?.toolRing || []) {
    if (keys.size === TOOL_POUCH_SLOTS) break;
    if (!pin?.itemType || !pin.id) continue;
    const key = `${pin.itemType}:${pin.id}`;
    const stackable = ['Seed', 'Egg', 'Decor'].includes(pin.itemType) || (pin.itemType === 'Tool' && TOOL_IDS.includes(pin.id));
    const held = items.some(item => inventoryKey(item) === key && ('id' in item || Number(item.quantity || 0) > 0));
    if (stackable || held) keys.add(key);
  }
  return keys;
}

/** Loose slots in use. Whatever is pinned in the Tool Pouch sits there instead and takes none. */
export function usedInventorySlots(): number {
  const pinned = toolPouchKeys();
  return (looseItems() as InventoryRow[]).filter(item => !pinned.has(inventoryKey(item) ?? '')).length;
}

function shackItems(): ToolRow[] {
  const shack = (state.slot?.data?.inventory?.storages || []).find(storage => storage.decorId === TOOL_SHACK);
  return (shack?.items || []) as unknown as ToolRow[];
}

/**
 * A crystal picked back up off the farm is a one-off that keeps its shard's toolId (an XP Crystal is
 * `XPShard` with an id and remainingActiveSeconds). It is not one of the stack: the game finds a shard
 * by toolId only among rows without a timer (inventory `fo`), so counting it here had a lone crystal
 * pass for a loose shard, the Shack fetch skipped, and PlaceCrystal refused for want of a shard.
 */
function isTimedOneOff(item: ToolRow): boolean {
  return 'remainingActiveSeconds' in item;
}

function countTool(rows: ToolRow[], toolId: string): number {
  return rows
    .filter(item => item?.itemType === 'Tool' && item.toolId === toolId && !isTimedOneOff(item))
    .reduce((total, item) => total + Number(item.quantity || 0), 0);
}

/** Usable right now. A tool in the Shack cannot be used until it has been taken out. */
export function looseToolCount(toolId: string): number {
  return countTool(looseItems(), toolId);
}

/** Waiting in the Tool Shack. */
export function shackToolCount(toolId: string): number {
  return countTool(shackItems(), toolId);
}

/** How many of a tool the player owns, wherever it is. For showing, not for gating. */
export function heldToolCount(toolId: string): number {
  return looseToolCount(toolId) + shackToolCount(toolId);
}

/** Loose slots still open. Nothing stackable needs one, so this is a floor rather than a budget. */
export function freeInventorySlots(): number {
  return Math.max(0, INVENTORY_SLOTS - usedInventorySlots());
}

/**
 * Whether a retrieval would be accepted, by the game's own rule: full at a hundred loose slots
 * (Tool Pouch pins not counted), except that a tool with a stack already out merges into it, and a
 * tool pinned in the Tool Pouch goes back to its pin, so neither needs a slot of its own.
 *
 * `reserveSlots` is for a caller that is about to be handed something else as well - potting a plant
 * gives back a Plant item, and a Plant does not stack, so it needs a slot of its very own on top of
 * whatever the pot costs.
 */
function inventoryCanTakeTool(toolId: string, reserveSlots: number): boolean {
  // A timed one-off with the same toolId is no stack to merge into (see isTimedOneOff).
  const stacks = looseItems().some(item => item?.itemType === 'Tool' && item.toolId === toolId && !isTimedOneOff(item));
  // A tool pinned in the Tool Pouch comes back into its pin, not a slot.
  const needsSlot = !stacks && !toolPouchKeys().has(`Tool:${toolId}`);
  return usedInventorySlots() + (needsSlot ? 1 : 0) + reserveSlots <= INVENTORY_SLOTS;
}

/**
 * Tools the script is in the middle of using, which auto-store must leave alone.
 *
 * Fetching a tool out of the Tool Shack and filing it straight back is the one way these two
 * features can fight, and it is a race rather than a rule: the fetch lands, a patch arrives, and the
 * tool goes home before the command that wanted it has been sent. A hold is taken for the whole
 * operation rather than for the fetch, because it is the use at the end that must be protected.
 *
 * Held by count, so two operations wanting the same tool cannot release each other's hold, and every
 * hold carries an expiry so a flow that throws before releasing cannot pin a tool loose forever.
 */
const toolHolds = new Map<string, { count: number; until: number }>();
/** Long enough to cover a command being sent and the server echoing the tool away. */
const HOLD_GRACE_MS = 5_000;
/** No operation here runs longer than this; past it, a hold is a leak rather than a use. */
const HOLD_MAX_MS = 60_000;

export function holdTool(toolId: string): () => void {
  const now = Date.now();
  const held = toolHolds.get(toolId);
  toolHolds.set(toolId, { count: (held?.count ?? 0) + 1, until: now + HOLD_MAX_MS });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const current = toolHolds.get(toolId);
    if (!current) return;
    const count = current.count - 1;
    // The grace outlives the release: the command has gone but the tool is still in the inventory
    // until the server takes it, and that gap is exactly when auto-store would file it back.
    if (count > 0) toolHolds.set(toolId, { count, until: current.until });
    else toolHolds.set(toolId, { count: 0, until: Date.now() + HOLD_GRACE_MS });
  };
}

/** Held while an operation is using the tool, and for a short grace after its release. */
export function toolIsHeld(toolId: string): boolean {
  const held = toolHolds.get(toolId);
  if (!held) return false;
  if (Date.now() > held.until) { toolHolds.delete(toolId); return false; }
  return true;
}

/**
 * Takes a tool out of the Shack when none is to hand, and waits for it to arrive.
 *
 * Answers whether the tool is usable by the time it returns, so a caller can simply not act when it
 * says no. The wait is for the server's own state rather than a fixed delay: the command is
 * predicted locally, but a prediction that is rolled back would leave us acting on a tool we do not
 * have.
 */
export async function ensureToolReady(toolId: string, wanted = 1, reserveSlots = 0): Promise<boolean> {
  if (looseToolCount(toolId) >= wanted) return true;
  const shortfall = wanted - looseToolCount(toolId);
  const stored = shackToolCount(toolId);
  if (stored <= 0) return false;
  if (!inventoryCanTakeTool(toolId, reserveSlots)) return false;
  // The index is left off deliberately: without one the game appends, and a stackable tool merges
  // into the stack it already has. Naming a slot is for dragging onto a particular square.
  sendQuinoaCommand({
    type: 'MoveItem',
    from: TOOL_SHACK,
    to: 'inventory',
    itemId: toolId,
    quantity: Math.min(shortfall, stored),
  });
  return Boolean(await waitFor(() => looseToolCount(toolId) >= wanted, 4_000));
}

/**
 * Spends one XP Potion on a pet.
 *
 * Sent from wherever the player stands. Build 1558 lets the game's own pet buttons use potions with
 * no PlayerPosition step first, so the server no longer requires standing on the pet. The game
 * applies the catalog xpAmount, so no value is sent.
 */
export async function useXpPotion(petItemId: string): Promise<void> {
  const release = holdTool('XPPotion');
  try {
    if (!await ensureToolReady('XPPotion')) throw new Error(toolUnavailableMessage('XPPotion', 'XP Potion'));
    sendQuinoaCommand({ type: 'XPPotion', petItemId });
  } finally { release(); }
}

/** Fills a pet's hunger with one Hunger Potion. Sent the same way as the XP Potion. */
export async function useReplenishPotion(petItemId: string): Promise<void> {
  const release = holdTool('ReplenishPotion');
  try {
    if (!await ensureToolReady('ReplenishPotion')) throw new Error(toolUnavailableMessage('ReplenishPotion', 'Hunger Potion'));
    sendQuinoaCommand({ type: 'ReplenishPotion', petItemId });
  } finally { release(); }
}

/**
 * Why ensureToolReady said no. It refuses for an empty Shack and for an inventory with no slot to
 * take the tool into alike, and only the second is fixed by making room - saying "none available"
 * for that sent players looking for potions they already had.
 */
function toolUnavailableMessage(toolId: string, label: string): string {
  if (shackToolCount(toolId) > 0 && !inventoryCanTakeTool(toolId, 0)) return `Your ${label}s are in the Tool Shack and your inventory is full. Free a slot to use one.`;
  if (shackToolCount(toolId) > 0) return `The ${label} could not be taken out of the Tool Shack.`;
  return `No ${label} is available to use.`;
}
