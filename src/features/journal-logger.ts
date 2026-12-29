import { feature } from '../config.js';
import { JOURNAL_REWARDS, MUTATION_CATALOG, PET_CATALOG, plantName, TOOL_LIMITS } from '../constants.js';
import { slotIsMaxSize } from '../crop-size.js';
import { makeDraggable } from '../draggable.js';
import { NOT_SENT_REASON, sendQuinoaCommandAwaitingResult } from '../game-connection.js';
import { mutationSprite, onSpritesReady, petSprite, produceSprite, toolPouchKeys, usedInventorySlots } from '../pets.js';
import { serverNow } from '../server-clock.js';
import { onStateChange, state } from '../state.js';
import { toast } from '../toast.js';
import type { GardenTile, Pet } from '../types.js';
import { escapeHtml, humanize } from '../utils.js';
import { sharedValue } from '../storage.js';

/**
 * Journal logging without the Camera.
 *
 * The game's photo mode sends one `LogItem` per subject in frame, and the server records whatever
 * that crop or pet has that the journal lacks. This lists every subject the camera would accept, found
 * by the same rules the game uses to pick its photo subjects (photoSubjectAtoms), and sends the same
 * command for the one clicked: ripe grow slots and displayed crops with an unlogged variant, produce
 * in the inventory, and pets - active, in the inventory or in the Pet Hutch - with an unlogged variant.
 *
 * A variant is the crop's or pet's mutations, plus Normal when it has none and Max Weight when it is
 * at full size. The camera would also take a pet for an unlogged ability, but abilities are not part of
 * the journal's variants, so a pet whose variants are all logged is left out rather than suggested
 * again for every ability it rolls.
 */

const POSITION_KEY = 'gardenCompanion.journalLoggerPosition.v1';
const COLLAPSED_KEY = 'gardenCompanion.journalLoggerCollapsed.v1';
const DISMISSED_KEY = 'gardenCompanion.journalLoggerDismissed.v1';

type LogTarget =
  | { kind: 'growSlot'; slot: number; slotsIndex: number }
  | { kind: 'petSlot'; petId: string }
  | { kind: 'inventoryItem'; itemId: string }
  | { kind: 'displayedCrop'; tileType: string; localTileIndex: number; cropId: string };

interface JournalRow { variantsLogged?: Array<{ variant?: string }>; milestonesClaimed?: number[] }

/**
 * Journal species milestones (game 2315): a species pays a reward once its logged variant count
 * reaches each step - 5 and 10 for produce, 2 and 4 for pets - claimed with
 * `ClaimJournalSpeciesMilestone`. The game's own rule: reached and not in `milestonesClaimed`.
 */
export const MILESTONES = { produce: [5, 10], pets: [2, 4] } as const;

interface Milestone { key: string; journal: 'produce' | 'pets'; speciesId: string; milestone: number }

function claimableMilestones(): Milestone[] {
  const journal = state.slot?.data?.journal as Partial<Record<'produce' | 'pets', Record<string, JournalRow>>> | undefined;
  return (['produce', 'pets'] as const).flatMap(kind => Object.entries(journal?.[kind] ?? {}).flatMap(([speciesId, row]) =>
    MILESTONES[kind]
      .filter(milestone => (row?.variantsLogged?.length ?? 0) >= milestone && !row?.milestonesClaimed?.includes(milestone))
      .map(milestone => ({ key: `${speciesId}:${milestone}`, journal: kind, speciesId, milestone }))));
}

type JournalReward = (typeof JOURNAL_REWARDS)['produce'][string][string];
/** The inventory row a reward lands as: its itemType and the field that names its stack. */
const REWARD_ITEMS = { eggs: ['Egg', 'eggId'], tools: ['Tool', 'toolId'], decor: ['Decor', 'decorId'], seeds: ['Seed', 'species'] } as const;
const INVENTORY_SLOTS = 100;

/**
 * Whether each reward of one Claim rewards run will land in the loose inventory, by the game's two
 * loose routes (2315 journalMeterSubjects `K`): onto the stack already out, up to the tool's
 * cap, or - only when none is out - a stack of its own while fewer than a hundred loose rows are out.
 * Since build 2507 (common-core `mo`/`ya`) whatever is pinned in the Tool Pouch neither counts as a
 * loose row nor needs one, so a pinned reward lands even in a full bag. Its storage routes are left
 * out, so a reward that would only fit in a shed is skipped. What it lets through is added as it goes,
 * since the run outpaces the inventory patches. Coins, dust and a reward the tables do not know are
 * always let through.
 */
function rewardRoom(): (reward: JournalReward | undefined) => boolean {
  const items = (state.slot?.data?.inventory?.items || []) as unknown as Array<Record<string, unknown>>;
  const pinned = toolPouchKeys();
  let rows = usedInventorySlots();
  const stacks = new Map<string, number>();
  // The first row of each item, as the game's find takes it.
  for (const item of items) {
    const field = Object.values(REWARD_ITEMS).find(([type]) => type === item.itemType)?.[1];
    const key = field && `${item.itemType}:${item[field]}`;
    if (key && !stacks.has(key)) stacks.set(key, Number(item.quantity ?? 1));
  }
  return reward => {
    if (!reward || !('id' in reward)) return true;
    const [type] = REWARD_ITEMS[reward.kind];
    const key = `${type}:${reward.id}`;
    const cap = type === 'Tool' ? TOOL_LIMITS[reward.id] ?? Infinity : Infinity;
    const held = stacks.get(key);
    const newRow = held === undefined && !pinned.has(key);
    if ((newRow && rows >= INVENTORY_SLOTS) || (held ?? 0) + reward.quantity > cap) return false;
    if (newRow) rows += 1;
    stacks.set(key, (held ?? 0) + reward.quantity);
    return true;
  };
}

interface Subject {
  /** Changes with the subject's variants, so a crop that gains a mutation is a fresh row. */
  key: string;
  journal: 'produce' | 'pets';
  species: string;
  target: LogTarget;
  name: string;
  where: string;
  sprite: string;
  variants: string[];
}

function journalRow(kind: 'produce' | 'pets', species: string): JournalRow | undefined {
  return (state.slot?.data?.journal?.[kind] as Record<string, JournalRow> | undefined)?.[species];
}

function loggedVariants(row: JournalRow | undefined): string[] {
  return (row?.variantsLogged ?? []).map(entry => entry?.variant ?? '');
}

/** The game's own rule: unlogged mutations, then Normal for an unmutated one, then Max Weight. */
function newVariants(mutations: string[] | undefined, atMax: boolean, logged: string[]): string[] {
  const list = mutations ?? [];
  const fresh = list.filter(mutation => !logged.includes(mutation));
  if (!list.length && !logged.includes('Normal')) fresh.push('Normal');
  if (atMax && !logged.includes('Max Weight')) fresh.push('Max Weight');
  return [...new Set(fresh)];
}

function cropSubject(species: string | undefined, mutations: string[] | undefined, size: number | undefined, key: string, target: LogTarget, where: string): Subject | null {
  if (!species) return null;
  const variants = newVariants(mutations, slotIsMaxSize({ size }), loggedVariants(journalRow('produce', species)));
  if (!variants.length) return null;
  const sprite = produceSprite(species);
  return { key: `${key}:${variants.join(',')}`, journal: 'produce', species, target, name: plantName(species), where, sprite: `<span class="gc-shop-sprite">${sprite ? `<img src="${escapeHtml(sprite)}" alt="">` : ''}</span>`, variants };
}

function petSubject(pet: Pet, target: LogTarget, where: string): Subject | null {
  const row = journalRow('pets', pet.petSpecies);
  const maxScale = PET_CATALOG[pet.petSpecies]?.maxScale;
  const atMax = Boolean(maxScale) && Number(pet.targetScale) >= maxScale;
  const variants = newVariants(pet.mutations, atMax, loggedVariants(row));
  if (!variants.length) return null;
  const species = PET_CATALOG[pet.petSpecies]?.name || humanize(pet.petSpecies);
  return {
    key: `pet:${pet.id}:${variants.join(',')}`,
    journal: 'pets',
    species: pet.petSpecies,
    target,
    name: pet.name && pet.name !== species ? `${pet.name} (${species})` : species,
    where,
    sprite: petSprite(pet),
    variants,
  };
}

function subjects(): Subject[] {
  const data = state.slot?.data;
  if (!data) return [];
  const found: Subject[] = [];
  const push = (subject: Subject | null) => { if (subject) found.push(subject); };
  const now = serverNow();

  // Unripe slots are not photo subjects: the camera only publishes a slot once its endTime passes.
  for (const [index, tile] of Object.entries(data.garden?.tileObjects ?? {})) {
    if (tile?.objectType !== 'plant') continue;
    for (const [position, slot] of (tile.slots ?? []).entries()) {
      if (slot.endTime == null || slot.endTime > now) continue;
      // The slot's place in the list stands in for a missing slotId, as the instant harvest key does.
      const slotsIndex = Number(slot.slotId ?? position);
      push(cropSubject(slot.species, slot.mutations, slot.size, `slot:${index}:${slotsIndex}`, { kind: 'growSlot', slot: Number(index), slotsIndex }, 'Garden'));
    }
  }

  // Crops on display stands, which can sit on the dirt or on the boardwalk.
  const boards: Array<[string, Record<string, GardenTile> | undefined]> = [
    ['Dirt', data.garden?.tileObjects],
    ['Boardwalk', data.garden?.boardwalkTileObjects],
  ];
  for (const [tileType, tiles] of boards) {
    for (const [index, tile] of Object.entries(tiles ?? {})) {
      const crop = tile?.objectType === 'decor' ? tile.mountedCrop : undefined;
      if (crop) push(cropSubject(crop.species, crop.mutations, crop.size, `display:${crop.id}`, { kind: 'displayedCrop', tileType, localTileIndex: Number(index), cropId: crop.id }, 'On display'));
    }
  }

  for (const pet of data.petSlots ?? []) push(petSubject(pet, { kind: 'petSlot', petId: pet.id }, 'Active'));

  // Only the Pet Hutch, and only while it stands in the garden: the game photographs pets in no
  // other storage, and none in a hutch that is not placed.
  const hutch = (data.inventory?.storages ?? []).find(storage => storage.decorId === 'PetHutch');
  const hutchPlaced = boards.some(([, tiles]) => Object.values(tiles ?? {}).some(tile => tile?.objectType === 'decor' && tile.decorId === 'PetHutch'));
  for (const pet of hutchPlaced ? hutch?.items ?? [] : []) {
    if (pet.itemType === 'Pet') push(petSubject(pet, { kind: 'inventoryItem', itemId: pet.id }, 'Pet Hutch'));
  }

  for (const item of (data.inventory?.items ?? []) as unknown as Array<Pet & { species?: string; size?: number }>) {
    const target: LogTarget = { kind: 'inventoryItem', itemId: item.id };
    if (item.itemType === 'Pet') push(petSubject(item, target, 'Inventory'));
    else if (item.itemType === 'Produce') push(cropSubject(item.species, item.mutations, item.size, `item:${item.id}`, target, 'Inventory'));
  }
  return withoutCovered(found);
}

/**
 * Logging a subject logs its variants for the whole species, so one whose new variants another of
 * the same species also offers adds nothing: twenty Gold carrots are one row, not twenty. Of two
 * offering exactly the same, the first is kept.
 */
function withoutCovered(found: Subject[]): Subject[] {
  return found.filter((subject, index) => !found.some((other, otherIndex) => otherIndex !== index
    && other.journal === subject.journal && other.species === subject.species
    && subject.variants.every(variant => other.variants.includes(variant))
    && (other.variants.length > subject.variants.length || otherIndex < index)));
}

function variantChip(variant: string, journal: Subject['journal']): string {
  const label = variant === 'Max Weight' ? journal === 'pets' ? 'Max Strength' : 'Max Size' : MUTATION_CATALOG[variant]?.name || variant;
  const icon = mutationSprite(variant);
  return `<span class="gc-cleanser-mutation" title="${escapeHtml(label)}">${icon ? `<img src="${escapeHtml(icon)}" alt="">` : ''}${escapeHtml(label)}</span>`;
}

/** Keys sent and not yet answered, or answered and not yet gone from state. */
const pending = new Set<string>();
let current: Subject[] = [];
let lastSignature = '';
const collapsedStore = sharedValue<boolean>(COLLAPSED_KEY, false);
let collapsed = collapsedStore.load();
/** What was new (see whatIsNew) and how many rewards were waiting when the card was closed; null while open. Kept across reloads. */
const dismissedStore = sharedValue<{ keys: string[]; rewards: number } | null>(DISMISSED_KEY, null);
let dismissed: { keys: Set<string>; rewards: number } | null = (saved => saved && Array.isArray(saved.keys) && typeof saved.rewards === 'number'
  ? { keys: new Set(saved.keys), rewards: saved.rewards } : null)(dismissedStore.load());
/** Rewards waiting, less any being claimed (a timed-out claim is held a while), as the Claim rewards button counts them. */
const rewardsWaiting = () => claimable.filter(milestone => !claiming.has(milestone.key)).length;
function dismiss(value: typeof dismissed): void {
  dismissed = value;
  dismissedStore.save(value && { keys: [...value.keys], rewards: value.rewards });
}

/**
 * The variants and rewards waiting, by what they are rather than which crop or pet offers them: when
 * several offer the same, only the first is listed, and selling it brings the next forward - which
 * is not something new.
 */
function whatIsNew(): string[] {
  return [
    ...current.flatMap(subject => subject.variants.map(variant => `${subject.journal}:${subject.species}:${variant}`)),
    ...claimable.map(milestone => `claim:${milestone.key}`),
  ];
}

function panel(): HTMLElement | null {
  return document.getElementById('gc-journal-logger');
}

function ensurePanel(): HTMLElement {
  const existing = panel();
  if (existing) return existing;
  const root = document.createElement('section');
  root.id = 'gc-journal-logger';
  root.hidden = true;
  root.innerHTML = '<header><div><i></i><span data-journal-logger-title>New for journal</span></div><span><button data-journal-logger-claim title="Claim every journal milestone reward">Claim rewards</button><button data-journal-logger-all title="Log every one">Log all</button><button data-journal-logger-collapse aria-label="Collapse"></button><button data-journal-logger-close aria-label="Close" title="Hide until the number of rewards changes or something new turns up">×</button></span></header><main data-journal-logger-body></main>';
  root.querySelector<HTMLButtonElement>('[data-journal-logger-close]')!.onclick = () => {
    dismiss({ keys: new Set(whatIsNew()), rewards: rewardsWaiting() });
    lastSignature = '';
    refreshJournalLogger();
  };
  root.querySelector<HTMLButtonElement>('[data-journal-logger-claim]')!.onclick = () => { void claimAll(); };
  root.querySelector<HTMLButtonElement>('[data-journal-logger-collapse]')!.onclick = () => {
    collapsed = !collapsed;
    collapsedStore.save(collapsed);
    lastSignature = '';
    refreshJournalLogger();
  };
  root.querySelector<HTMLButtonElement>('[data-journal-logger-all]')!.onclick = () => { void logAll(); };
  document.body.appendChild(root);
  makeDraggable(root, POSITION_KEY);
  return root;
}

/** How long a log that got no answer stays disabled before it can be tried again. */
const TIMED_OUT_HOLD_MS = 15_000;

async function logSubject(subject: Subject): Promise<boolean> {
  pending.add(subject.key);
  lastSignature = '';
  refreshJournalLogger();
  let ok = false;
  try {
    const result = await sendQuinoaCommandAwaitingResult({ type: 'LogItem', target: subject.target });
    ok = result.ok;
    // No answer is not a refusal - the log may well have landed, and the row leaves if it did. It
    // stays disabled a while for the journal patch to catch up, so a second click is not refused.
    if (result.timedOut) {
      toast(`No answer for ${subject.name} yet - if it is still listed shortly, try again.`);
      window.setTimeout(() => {
        pending.delete(subject.key);
        lastSignature = '';
        refreshJournalLogger();
      }, TIMED_OUT_HOLD_MS);
      return false;
    }
    if (!ok) toast(result.code === 'not_sent' ? `${subject.name} was not logged: ${NOT_SENT_REASON}.` : `${subject.name} could not be logged.`, 'error');
  } catch (error) {
    toast((error as Error).message, 'error');
  }
  // A logged subject leaves the list once the journal patch lands; until then it stays disabled.
  if (!ok) pending.delete(subject.key);
  lastSignature = '';
  refreshJournalLogger();
  return ok;
}

let loggingAll = false;

/**
 * One at a time behind each result, the way the camera's own captures resolve. The list is read
 * afresh before each send, and a subject whose variants an earlier send this run already logged is
 * passed over: the journal patch can trail the result, and sending it anyway would only be refused.
 */
async function logAll(): Promise<void> {
  if (loggingAll) return;
  loggingAll = true;
  try {
    let logged = 0;
    const tried = new Set<string>();
    const covered = new Set<string>();
    const isCovered = (subject: Subject) => subject.variants.every(variant => covered.has(`${subject.journal}:${subject.species}:${variant}`));
    for (;;) {
      const subject = current.find(next => !pending.has(next.key) && !tried.has(next.key) && !isCovered(next));
      if (!subject) break;
      tried.add(subject.key);
      if (!await logSubject(subject)) break;
      logged += 1;
      for (const variant of subject.variants) covered.add(`${subject.journal}:${subject.species}:${variant}`);
    }
    if (logged) toast(`Logged ${logged} to the journal.`, 'success');
  } finally {
    loggingAll = false;
  }
}

let claimable: Milestone[] = [];
/** Milestones sent and not yet answered, or claimed and not yet gone from state. */
const claiming = new Set<string>();
let claimingAll = false;

/**
 * One at a time behind each result, like Log all. A reward with no room in the inventory is passed
 * over without being sent, and so is one the game refuses anyway; no answer, or not connected,
 * stops the run.
 */
async function claimAll(): Promise<void> {
  if (claimingAll) return;
  claimingAll = true;
  let claimed = 0;
  const fits = rewardRoom();
  const passed = new Set<string>();
  let refused = 0;
  try {
    for (;;) {
      const next = claimable.find(milestone => !claiming.has(milestone.key) && !passed.has(milestone.key));
      if (!next) break;
      if (!fits(JOURNAL_REWARDS[next.journal][next.speciesId]?.[next.milestone])) { passed.add(next.key); continue; }
      claiming.add(next.key);
      lastSignature = '';
      refreshJournalLogger();
      const result = await sendQuinoaCommandAwaitingResult({ type: 'ClaimJournalSpeciesMilestone', speciesId: next.speciesId, milestone: next.milestone });
      if (result.ok) { claimed += 1; continue; }
      if (!result.timedOut) {
        claiming.delete(next.key);
        if (result.code !== 'not_sent') { passed.add(next.key); refused += 1; continue; }
        toast(`Reward not claimed: ${NOT_SENT_REASON}.`, 'error');
        break;
      }
      // No answer is not a refusal: held like a timed-out log, so a claim that landed is not sent twice.
      window.setTimeout(() => {
        claiming.delete(next.key);
        lastSignature = '';
        refreshJournalLogger();
      }, TIMED_OUT_HOLD_MS);
      toast(`No answer claiming ${PET_CATALOG[next.speciesId]?.name || plantName(next.speciesId)}'s reward yet - try again shortly.`, 'error');
      break;
    }
  } catch (error) {
    toast((error as Error).message, 'error');
  } finally {
    claimingAll = false;
    // Closed mid-run: what the run claimed is not a change to bring the card back for.
    if (dismissed) dismiss({ ...dismissed, rewards: rewardsWaiting() });
    lastSignature = '';
    refreshJournalLogger();
  }
  const plural = (count: number) => `${count} journal reward${count === 1 ? '' : 's'}`;
  const noRoom = passed.size - refused;
  const skipped = [noRoom && `${noRoom} with no room`, refused && `${refused} the game refused`].filter(Boolean).join(', ');
  if (claimed) toast(`Claimed ${plural(claimed)}${skipped ? `, skipped ${skipped}` : ''}.`, 'success');
  else if (noRoom && !refused) toast(`No room for ${plural(noRoom)} - make space in your inventory first.`, 'error');
  else if (skipped) toast(`No journal rewards claimed: skipped ${skipped}.`, 'error');
}

function render(root: HTMLElement): void {
  const count = current.length;
  // Short while Claim rewards shares the header, so the count is not cut off.
  root.querySelector('[data-journal-logger-title]')!.textContent = !count ? 'Journal rewards' : claimable.length ? `Journal (${count})` : `New for journal (${count})`;
  // Claimed rewards stay in `claimable` until the journal patch lands; they are not counted again.
  const unclaimed = claimable.filter(milestone => !claiming.has(milestone.key)).length;
  const claim = root.querySelector<HTMLButtonElement>('[data-journal-logger-claim]')!;
  claim.hidden = !claimable.length;
  claim.textContent = `Claim rewards (${unclaimed})`;
  claim.disabled = claimingAll || !unclaimed;
  root.querySelector<HTMLButtonElement>('[data-journal-logger-all]')!.hidden = !count;
  root.dataset.collapsed = String(collapsed);
  const collapse = root.querySelector<HTMLButtonElement>('[data-journal-logger-collapse]')!;
  collapse.textContent = collapsed ? '+' : '−';
  collapse.setAttribute('aria-label', collapsed ? 'Expand' : 'Collapse');
  root.querySelector<HTMLButtonElement>('[data-journal-logger-all]')!.disabled = loggingAll || current.every(subject => pending.has(subject.key));
  const body = root.querySelector<HTMLElement>('[data-journal-logger-body]')!;
  if (collapsed) { body.innerHTML = ''; return; }
  body.innerHTML = current.map((subject, index) => `<div class="gc-journal-logger-row">
${subject.sprite}<span class="gc-journal-logger-name"><b>${escapeHtml(subject.name)}</b><small>${escapeHtml(subject.where)}</small></span>
<span class="gc-cleanser-mutations">${subject.variants.map(variant => variantChip(variant, subject.journal)).join('')}</span>
<button data-journal-log="${index}" ${pending.has(subject.key) ? 'disabled' : ''}>${pending.has(subject.key) ? 'Logging' : 'Log'}</button></div>`).join('');
  body.querySelectorAll<HTMLButtonElement>('[data-journal-log]').forEach(button => button.onclick = () => {
    const subject = current[Number(button.dataset.journalLog)];
    if (subject && !pending.has(subject.key)) void logSubject(subject);
  });
}

/** Shown only while the feature is on and something is waiting to be logged or a milestone to be claimed. */
export function refreshJournalLogger(): void {
  const enabled = feature('journalLogger');
  // Switching the feature off and on is how a closed card is brought back.
  if (!enabled && dismissed) dismiss(null);
  current = enabled ? subjects() : [];
  claimable = enabled ? claimableMilestones() : [];
  const live = new Set(current.map(subject => subject.key));
  for (const key of pending) if (!live.has(key)) pending.delete(key);
  const liveClaims = new Set(claimable.map(milestone => milestone.key));
  for (const key of claiming) if (!liveClaims.has(key)) claiming.delete(key);
  // A closed card stays closed, through reloads too, until something new turns up or the number of
  // rewards waiting changes - counted only once the journal has loaded, so a reload does not read none,
  // and not while Claim rewards runs, which re-counts when it ends.
  const rewardsChanged = !claimingAll && Boolean(state.slot?.data?.journal) && rewardsWaiting() !== dismissed?.rewards;
  if (dismissed && (rewardsChanged || whatIsNew().some(key => !dismissed!.keys.has(key)))) dismiss(null);
  const signature = JSON.stringify([current.map(subject => subject.key), [...pending], collapsed, loggingAll, [...liveClaims], claimingAll, Boolean(dismissed)]);
  if (signature === lastSignature) return;
  lastSignature = signature;
  if (dismissed || (!current.length && !claimable.length)) {
    const root = panel();
    if (root) root.hidden = true;
    return;
  }
  const root = ensurePanel();
  root.hidden = false;
  render(root);
}

let refreshQueued = false;

/** Patches can arrive many times a second, and each refresh walks the whole garden and inventory. */
function scheduleRefresh(): void {
  if (refreshQueued) return;
  refreshQueued = true;
  window.setTimeout(() => {
    refreshQueued = false;
    refreshJournalLogger();
  }, 250);
}

export function initJournalLogger(): void {
  onStateChange(scheduleRefresh);
  onSpritesReady(() => { lastSignature = ''; refreshJournalLogger(); });
  // A crop ripens on the clock rather than with a patch, so the list is rechecked now and then too.
  window.setInterval(refreshJournalLogger, 5_000);
}
