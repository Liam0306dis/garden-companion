import { page } from './page.js';
import { atomMap, findAtom } from './atom-cache.js';
import { quinoaEngine } from './quinoa-engine.js';
import { cachedAtom, gameStore, isRealRoomState } from './game-store.js';
import type { FullState, JotaiAtom, RoomConnection } from './types.js';
import { warn } from './diagnostics.js';

/**
 * The QuinoaCommand envelope carries a commandSequence, and the server accepts an envelope only when
 * its number is exactly the frontier - the last sequence the server executed - plus one. A stale or
 * duplicate number is dropped without a result; a gap comes back as `invalid_sequence`. (A missing
 * number is rejected outright as `invalid_message`, which is how buying, preserving, potting and
 * harvesting once stopped working while the game's own sender carried on fine.)
 *
 * The game seeds a module-private counter from the Welcome frame and takes one number per command:
 *
 *     var K = 1;  function seed(e) { K = e + 1 }   // seed(welcome.executedCommandSequence)
 *     function next() { let n = K; return K++, n }
 *
 * We seed the same way, and while we are the only script sending on this socket, stamping every
 * outgoing command from our own counter keeps the run contiguous: the game's counter cannot see the
 * numbers we take, so we take the choice away from it entirely - one chooser, no collisions.
 *
 * What a single blind counter cannot survive is a SECOND script doing the same thing on the same
 * socket. AriesMod, QPM and others all wrap the send path and renumber from their own counters; two
 * blind counters drift apart the instant either one drops or injects a command the other cannot see,
 * and a single gap looks like a frozen connection (the symptom users hit with two mods loaded). So
 * we stop trusting our counter on its own and anchor it to the server's frontier - the
 * `executedCommandSequence` the room connection publishes. Before stamping we jump forward if the
 * server has already run past our next number (another script advanced the stream); when the server
 * rejects a command as `invalid_sequence` we resync down to the frontier. Either way the next number
 * we hand out is frontier+1 again, the one the server will accept, so a desync costs at most the one
 * command that tripped it instead of every command after it.
 *
 * A command that gets blocked before it is stamped still takes no number, which keeps our own run
 * contiguous in the common (single-script) case.
 */
let sequence = -1;
let frontier = -1;

/**
 * Counters for the sequencer, exposed on the page (see getSequencerDiagnostics) so a desync can be
 * inspected live. The two `frontierFrom*` tallies answer the practical question of which source is
 * actually feeding us the frontier - in particular whether the room-connection property still
 * exists on this build or whether we are running on the frame scan alone.
 */
const diagnostics = {
  welcomeSeeds: 0,
  frontierFromProperty: 0,
  frontierFromFrame: 0,
  propertyPresent: false as boolean,
  propertyProbed: false as boolean,
  forwardJumps: 0,
  heals: 0,
  lastForwardJump: null as { from: number; to: number } | null,
  lastHeal: null as { from: number; to: number } | null,
};

/** A snapshot for the console: page.__gardenCompanionSequencer(). */
export function getSequencerDiagnostics(): Record<string, unknown> {
  return { gameApi: flatRoomConnection() ? 'new' : 'old', nextCommandNumber, sequence, frontier, ...diagnostics, lastForwardJump: diagnostics.lastForwardJump, lastHeal: diagnostics.lastHeal };
}

/**
 * The January 2027 game API. The envelope and its sequence are gone: a command is sent flat through
 * the room connection's `send`, carrying a `number` of the sender's choosing, and the server answers
 * it by that number in a RoomFrame's `answers`. With no sequence to keep, nothing above or below
 * that stamps, resyncs or restamps does anything there: it only ever acts on QuinoaCommand frames.
 *
 * Every feature still writes the older field names, and flatCommand renames them on the way out.
 * Mods are told to number from 1000000000, since the game uses the low numbers.
 */
let nextCommandNumber = 1_000_000_000;

type FlatRoomConnection = RoomConnection & Required<Pick<RoomConnection, 'send'>>;

/** The game's room connection when it speaks the January 2027 API, recognised by its `send`. */
function flatRoomConnection(): FlatRoomConnection | null {
  const room = page.MagicCircle_RoomConnection;
  return typeof room?.send === 'function' ? room as FlatRoomConnection : null;
}

const FLAT_FIELDS: Record<string, string> = {
  slot: 'dirtTileIndex', tileObjectIdx: 'dirtTileIndex', slotsIndex: 'growSlotId', growSlotIdx: 'growSlotId',
};
const FLAT_REMOVE_FIELDS: Record<string, string> = { slot: 'localTileIndex', slotType: 'tileType' };

function renameFields(fields: object, names: Record<string, string>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).map(([key, value]) => [names[key] ?? key, value]));
}

function flatCommand(command: Record<string, unknown>, number: number): Record<string, unknown> {
  const flat = renameFields(command, command.type === 'RemoveGardenObject' ? FLAT_REMOVE_FIELDS : FLAT_FIELDS);
  // A journal entry names its crop in a nested target, with the same two fields.
  if (command.type === 'LogItem' && command.target && typeof command.target === 'object') flat.target = renameFields(command.target, FLAT_FIELDS);
  return { ...flat, number };
}

/** What the server answers a command by: its request id, or its number on the January 2027 API. */
function commandId(frame: Record<string, unknown>): string | null {
  if (typeof frame.requestId === 'string') return frame.requestId;
  return typeof frame.number === 'number' ? String(frame.number) : null;
}

/** Welcome reports what the server has executed; the next command is that plus one. */
export function seedCommandSequence(executedCommandSequence: unknown): void {
  const executed = Number(executedCommandSequence);
  if (!Number.isFinite(executed)) return;
  sequence = executed + 1;
  frontier = executed;
  diagnostics.welcomeSeeds += 1;
  console.info('[Garden Companion] Command sequencer seeded from Welcome.', { executed, sequence, frontier });
}

/**
 * Seeds the counter without a Welcome, for a socket that was already open when we loaded: its
 * Welcome is long gone, so without this nothing we send on it would carry a sequence.
 *
 * The game's own frame is the best source when it is the one going out: the game numbers it from
 * its own counter, which was seeded from that Welcome and has seen every command since, including
 * ones still in flight. The frontier alone would hand those in-flight numbers out a second time,
 * and the server drops a duplicate silently. Our own frames carry no number, so they fall back to
 * frontier+1. allocateSequence still jumps forward should the frontier turn out to be ahead.
 *
 * A fresh connection sends no command before its Welcome, so this never runs ahead of one.
 */
function seedWithoutWelcome(frame: Record<string, unknown>): void {
  readServerFrontier();
  const stamped = Number(frame.commandSequence);
  if (Number.isFinite(stamped) && stamped > 0) sequence = stamped;
  else if (frontier >= 0) sequence = frontier + 1;
  else return;
  console.info('[Garden Companion] Command sequencer seeded without a Welcome.', { stamped: frame.commandSequence, frontier, sequence });
}

/**
 * Advance our idea of the server's frontier when we see a higher one. The frontier only ever climbs
 * within a session (a reconnect re-seeds it through Welcome), so a plain max is all it takes.
 */
function noteFrontier(value: unknown, source: 'property' | 'frame'): void {
  const executed = Number(value);
  if (!Number.isFinite(executed)) return;
  if (source === 'property') diagnostics.frontierFromProperty += 1;
  else diagnostics.frontierFromFrame += 1;
  if (executed > frontier) frontier = executed;
}

function readPublicationAtom(): { executedCommandSequence?: unknown } | null {
  const store = gameStore();
  const atom = store && cachedAtom('roomPublicationAtom');
  if (!atom) return null;
  try {
    const publication = store.get(atom) as { executedCommandSequence?: unknown; state?: FullState } | null;
    return publication && isRealRoomState(publication.state) ? publication : null;
  } catch {
    return null;
  }
}

/**
 * The server's confirmed command frontier, read straight off the room connection - the same
 * `lastDistributedRoomPublication.executedCommandSequence` the game seeds its own counter from (since
 * build 1684, the same field on roomPublicationAtom, read through the game's store). It is
 * a plain property, so reading it needs no frame parsing and stays cheap enough to consult on every
 * command. Absent (an older or renamed field) leaves whatever the frame scan and Welcome have set.
 *
 * The first time a room connection exists we log whether the property is there at all, so a build
 * where it has been renamed shows up plainly instead of silently falling back to the frame scan.
 */
function readServerFrontier(): void {
  const connection = (page as unknown as {
    MagicCircle_RoomConnection?: { lastDistributedRoomPublication?: { executedCommandSequence?: unknown } };
  }).MagicCircle_RoomConnection;
  if (!connection) return;
  const publication = connection.lastDistributedRoomPublication ?? readPublicationAtom();
  // Probed only once a publication exists. The first frames of a connection arrive before one does,
  // and judging the property then recorded it as missing for the whole session.
  if (!publication) return;
  const raw = publication.executedCommandSequence;
  if (!diagnostics.propertyProbed) {
    diagnostics.propertyProbed = true;
    diagnostics.propertyPresent = typeof raw === 'number' && Number.isFinite(raw);
    console.info('[Garden Companion] Command frontier property probe.', {
      hasRoomConnection: true,
      executedCommandSequence: raw,
      present: diagnostics.propertyPresent,
    });
  }
  noteFrontier(raw, 'property');
}

/**
 * Pulls the frontier off any incoming frame that carries one, without parsing it. The room
 * publications are large and frequent, so this reaches for the number with indexOf and a digit walk
 * rather than a regex or JSON.parse over the whole frame. This is the source that does not depend on
 * the room-connection property still being named the same, so healing keeps working even if it is.
 */
function noteFrontierFromFrame(data: string): void {
  const key = '"executedCommandSequence":';
  const at = data.indexOf(key);
  if (at === -1) return;
  let end = at + key.length;
  while (end < data.length) {
    const code = data.charCodeAt(end);
    if (code < 48 || code > 57) break;
    end += 1;
  }
  if (end > at + key.length) noteFrontier(data.slice(at + key.length, end), 'frame');
}

/**
 * Hands out the next wire number, healing forward first: if the server has already executed past our
 * next number, another sender advanced the stream and we must catch up, or the number we choose is
 * one the server has run past and would drop.
 */
function allocateSequence(): number {
  readServerFrontier();
  if (frontier + 1 > sequence) {
    diagnostics.forwardJumps += 1;
    diagnostics.lastForwardJump = { from: sequence, to: frontier + 1 };
    console.info('[Garden Companion] Command sequence jumped forward to the server frontier.', diagnostics.lastForwardJump);
    sequence = frontier + 1;
  }
  return sequence++;
}

/**
 * Resync after the server rejects a command as `invalid_sequence`: our counter and the wire have
 * drifted, almost always because another script on this socket numbered a command we could not see.
 * Dropping back to frontier+1 makes the very next command valid again and lifts the freeze.
 */
function healToFrontier(): void {
  readServerFrontier();
  if (frontier < 0) return;
  diagnostics.heals += 1;
  diagnostics.lastHeal = { from: sequence, to: frontier + 1 };
  warn('invalid_sequence - resyncing command counter to the server frontier.', {
    ...diagnostics.lastHeal,
    frontierFromProperty: diagnostics.frontierFromProperty,
    frontierFromFrame: diagnostics.frontierFromFrame,
    propertyPresent: diagnostics.propertyPresent,
  });
  sequence = frontier + 1;
}

/**
 * A QuinoaCommandResult is tiny; a room publication is not. Scanning the big frames for substrings
 * they cannot contain is what turned this hook into a per-frame cost heavy enough to be felt as jank,
 * so anything past this length is skipped on an O(1) length check before any scan runs.
 */
const RESULT_FRAME_MAX = 20_000;

/**
 * Watches incoming frames for the invalid_sequence rejection that says our numbering has desynced,
 * and - only on builds where the room-connection frontier property is missing - for the frontier
 * itself. The frontier is normally read straight off that property at allocate/heal time, so on the
 * hot path here the large room publications cost nothing but a length check: the substring scans and
 * JSON.parse run only on the small frames a result can actually be.
 */
export function noteServerFrame(data: unknown): void {
  if (pendingResults.size) settlePendingResult(data);
  if (sequence < 0 || typeof data !== 'string') return;
  // Probe the property until a publication exists; after that it is read at allocate/heal time, so
  // the per-frame frontier scan only runs until the probe succeeds, or for good on a build where the
  // property is absent.
  if (!diagnostics.propertyProbed) readServerFrontier();
  if (!diagnostics.propertyPresent) noteFrontierFromFrame(data);
  if (data.length > RESULT_FRAME_MAX || !data.includes('QuinoaCommandResult') || !data.includes('invalid_sequence')) return;
  try {
    const frame = JSON.parse(data) as Record<string, unknown>;
    if (frame?.type === 'QuinoaCommandResult' && frame.ok === false && frame.code === 'invalid_sequence') healToFrontier();
  } catch { /* not a frame we can read */ }
}

/**
 * Stamps every outgoing command, the game's own included, overwriting the number it chose.
 *
 * Overwriting looks wrong and is the whole point. The game's counter cannot see the numbers we take,
 * so leaving its own frames alone means two counters both handing out numbers - which shows up as
 * one command carrying a number the other counter still thinks is free. Taking the choice away from
 * it entirely leaves one chooser, and the run stays contiguous. The number itself comes from
 * allocateSequence, which keeps it anchored to the server's frontier even when a second mod is
 * renumbering alongside us.
 */
export function renumberOutgoingCommand(frame: Record<string, unknown>): boolean {
  if (frame.type !== 'QuinoaCommand') return false;
  if (sequence < 0) seedWithoutWelcome(frame);
  if (sequence < 0) return false;
  const gameNumber = frame.commandSequence;
  const wire = allocateSequence();
  frame.commandSequence = wire;
  // Only the game's own frames arrive numbered, and only the game files bookkeeping under that number.
  if (typeof gameNumber === 'number' && typeof frame.requestId === 'string' && gameNumber !== wire) noteWireNumber(frame.requestId, wire);
  return true;
}

/** Gives back the number a frame took when it never reached the wire, as long as nothing has taken one since. */
function releaseSequence(wire: number): void {
  if (sequence === wire + 1) sequence = wire;
}

/**
 * The stamp sits on the socket prototype's send, under the per-socket hooks - ours (the harvest
 * guard) and any another mod adds - so the number is chosen as the frame goes down the wire, after
 * everything that might still drop it.
 *
 * Where it sits matters because other mods drop commands too. AriesMod's outgoing rules (its locker,
 * inventory reserve) drop from its own hook on this same prototype. Stamped before that hook, a
 * dropped command had already taken a number, the next one left with a gap and the server refused
 * it - and AriesMod, once it has sent a command of its own, renumbers from the higher of our number
 * and its own and never comes back down, so a single gap refused every command until a reconnect.
 * Installed first, at document-start, AriesMod's hook wraps this one, so a command it drops never
 * gets here and never takes a number.
 *
 * Should another mod have patched the prototype before us, it sits under this hook instead and can
 * still drop what we stamped. That drop is silent, so it is read off the socket: a send queues the
 * frame's bytes on bufferedAmount synchronously, and a frame that never reached the native send
 * queues nothing. The number is handed back when that happens.
 *
 * Whatever sits underneath is never guessed at from how its code prints (a Proxy or a bound copy of
 * the native send prints as native too). The check runs on every command instead, and is only
 * trusted once the socket has been seen to count a frame nobody drops - a position update or ping
 * going through this same send. Until then a number is never handed back, since handing one back
 * for a frame that did go out would give the next command a number the server has already run, and
 * it drops those without a word.
 */
let bufferedAmountTracksSends = false;

export function installCommandStamp(): void {
  const proto = (page.WebSocket as typeof WebSocket | undefined)?.prototype as (WebSocket & { __gardenCompanionStamp?: boolean }) | undefined;
  if (!proto || proto.__gardenCompanionStamp || typeof proto.send !== 'function') return;
  const inner = proto.send;
  proto.send = function(this: WebSocket, data: Parameters<WebSocket['send']>[0]) {
    // A copy, since stamping writes to it: the parsed frame is cached against this exact text, and a
    // resend of the same text must see the number the text carries rather than the one stamped here.
    const parsed = parseOutgoingFrame(data);
    const frame = parsed ? { ...parsed } : null;
    const arrivedWith = frame?.commandSequence;
    if (!frame || !renumberOutgoingCommand(frame)) {
      if (bufferedAmountTracksSends || this.readyState !== WebSocket.OPEN) return inner.call(this, data);
      const queued = this.bufferedAmount;
      const result = inner.call(this, data);
      if (this.bufferedAmount > queued) bufferedAmountTracksSends = true;
      return result;
    }
    const wire = frame.commandSequence as number;
    const queued = this.bufferedAmount;
    try {
      // Usually the number upstream already chose is the right one, and the frame goes out untouched.
      const result = inner.call(this, arrivedWith === wire ? data : JSON.stringify(frame));
      if (bufferedAmountTracksSends && this.readyState === WebSocket.OPEN && this.bufferedAmount === queued) releaseSequence(wire);
      return result;
    } catch (error) {
      // A socket still connecting throws rather than sending, and nothing went out under the number.
      releaseSequence(wire);
      throw error;
    }
  };
  proto.__gardenCompanionStamp = true;
}

/**
 * The number each of the game's commands actually left with, by request id, for as long as the game
 * might still be filing its bookkeeping for it.
 *
 * Renumbering has a cost on the game's side. It files every command it sends - the prediction that
 * shows a swap or placement before the server answers, the fence that holds back conflicting
 * commands, and the currency HUD's pending gain - under the number its own counter chose, and drops
 * each once the server's executed frontier reaches that number. Our commands take wire numbers its
 * counter never hears of, so after the first one its numbers run behind the wire, the frontier
 * reaches them a command early, and the prediction is dropped while the command is still in flight:
 * the item snaps back until the real state arrives, which is felt as input lag. Writing the wire
 * number onto those entries puts them back in step. Nothing on the wire changes, so other mods see
 * the same stream.
 *
 * The cleaner fix - advancing the game's counter for our commands - is out of reach: the counter and
 * the game's sender are both module-private.
 */
const wireNumbers = new Map<string, number>();

/** The last array the game wrote to each numbered list, so an entry filed before its frame left is still reached. */
const lastLists = new Map<JotaiAtom, unknown>();

function noteWireNumber(requestId: string, wire: number): void {
  wireNumbers.set(requestId, wire);
  // Today the game files its entries straight after the send returns, and the write hook catches
  // them; a build that files first is covered by restamping what is already filed.
  for (const list of lastLists.values()) restampEntries(list);
  // The currency HUD is told about the command after the send returns, in the same synchronous run,
  // so its entry exists by the time a microtask runs - and well before its next frame reads it.
  queueMicrotask(restampCurrencySources);
  // Everything is filed within the tick the frame leaves, so this only has to outlive that.
  setTimeout(() => wireNumbers.delete(requestId), 10_000);
}

function restampEntry(entry: Record<string, unknown> | null | undefined): void {
  const wire = typeof entry?.requestId === 'string' ? wireNumbers.get(entry.requestId) : undefined;
  if (wire !== undefined && entry!.commandSequence !== wire) entry!.commandSequence = wire;
}

function restampEntries(value: unknown): void {
  if (!wireNumbers.size || !Array.isArray(value)) return;
  for (const entry of value) restampEntry(entry);
}

/** The currency HUD keeps its own set of pending gains, each holding the dispatch the game sent. */
function restampCurrencySources(): void {
  try {
    const sources = quinoaEngine()?.getSystem?.('currencyHud')?.pendingSources;
    if (!(sources instanceof Set)) return;
    for (const source of sources) restampEntry(source?.dispatch);
  } catch { /* a reshaped HUD only loses the restamp */ }
}

/** The game's two lists filed by command number: both are plain atoms the game writes whole arrays to. */
const NUMBERED_LIST_ATOMS = ['enqueuedQuinoaPredictionsAtom', 'trackedQuinoaPredictionFencesAtom'];
/** When the game's engine was first seen running, which starts the grace period for a missing list. */
let engineSeenAt = 0;
/** Long enough for the canvas chunks that hold the lists to finish loading on a slow connection. */
const RESTAMP_GRACE_MS = 60_000;

/**
 * True once every list is hooked - or once the game has been running for a while without one of
 * them, since a renamed list will not turn up later and polling the whole atom cache for it would
 * never end. The clock starts at the engine rather than the room connection: the lists live in the
 * canvas chunks, which can still be loading after the first room frame has arrived.
 *
 * One more copy of the game's number is out of reach: the RPC tracker builds each command's receipt
 * from its own attempt record, and that tracker is module-private. Receipts are only ever sorted by
 * that number, and the game's numbers run in the same order as the wire's, so nothing reads it wrong.
 */
export function installPredictionRestamp(): boolean {
  // Nothing is renumbered on the January 2027 API, so there is nothing to put back in step.
  if (flatRoomConnection()) return true;
  if (!atomMap()) return false;
  const missing: string[] = [];
  for (const label of NUMBERED_LIST_ATOMS) {
    const atom = findAtom(label);
    if (!atom || typeof atom.write !== 'function') { missing.push(label); continue; }
    if (atom.__gardenCompanionRestamp) continue;
    const originalWrite = atom.write;
    atom.write = function(get, set, ...args) {
      // Guarded so a surprise in the shape can never take the game's own write down with it.
      try { restampEntries(args[0]); lastLists.set(atom, args[0]); } catch { /* keep the write */ }
      return originalWrite.call(this, get, set, ...args);
    };
    atom.__gardenCompanionRestamp = true;
  }
  if (!missing.length) return true;
  if (!quinoaEngine()) return false;
  engineSeenAt ||= Date.now();
  if (Date.now() - engineSeenAt < RESTAMP_GRACE_MS) return false;
  warn('Prediction restamp could not find these game atoms; swaps may lag after our own commands.', missing);
  return true;
}

/**
 * An outgoing frame, parsed once for everything that inspects it on the way out. Only frames that
 * can be a command are parsed: position updates leave several times a second and are never looked
 * at, so they pay one substring scan and nothing more.
 */
export function parseOutgoingFrame(data: unknown): Record<string, unknown> | null {
  if (typeof data !== 'string' || !(data.includes('QuinoaCommand') || data.includes('HarvestCrop') || data.includes('"number":'))) return null;
  // The harvest guard and the stamp below it are handed the same string in the same send, so the
  // second asks for what the first already parsed. Request ids (or numbers) make every command's text unique.
  if (data === lastParsed.data) return lastParsed.frame;
  try {
    const parsed = JSON.parse(data);
    const frame = parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : null;
    lastParsed = { data, frame };
    return frame;
  } catch { return null; }
}

let lastParsed: { data: string | null; frame: Record<string, unknown> | null } = { data: null, frame: null };

/** The socket the game is using, kept so our commands can leave by the same door as everything else. */
let activeSocket: WebSocket | null = null;

export function noteGameSocket(socket: WebSocket): void {
  activeSocket = socket;
}

/** The game's room connection, while it is the one writing to the socket our commands go out on. */
function roomConnectionForSocket(): RoomConnection | null {
  const room = page.MagicCircle_RoomConnection;
  return room && room.currentWebSocket === activeSocket ? room : null;
}

/**
 * Whether a command could be sent right now: a socket exists and is open, and the server has let it
 * in. A socket is open for a while before its Welcome arrives, and the game refuses to send in that
 * window, so a command asked for then would go nowhere.
 */
export function gameConnectionReady(): boolean {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) return false;
  const room = roomConnectionForSocket();
  return typeof room?.isConnected === 'function' ? room.isConnected() !== false : true;
}

/** The command, and the frame it left in - which carries the requestId or number the server answers by. */
type CommandListener = (command: Record<string, unknown>, frame: Record<string, unknown>) => void;

const commandListeners = new Set<CommandListener>();

/** Request ids of commands one of our features sent, so watchers can tell them from the player's. */
const ownRequestIds = new Set<string>();

export function markOwnCommand(requestId: string): void {
  ownRequestIds.add(requestId);
  // Only needed until the frame has gone past the watchers, which is the same tick.
  setTimeout(() => ownRequestIds.delete(requestId), 10_000);
}

export function isOwnCommand(frame: Record<string, unknown>): boolean {
  const id = commandId(frame);
  return id !== null && ownRequestIds.has(id);
}

/**
 * Watch commands on their way out, whoever sent them.
 *
 * Since build 1029 a command carries the id of the thing it is about to create, so the frame itself
 * is the earliest and most exact notice that something is coming - earlier than any state it will
 * later turn up in, which matters when the game acts on its own prediction before the server has
 * answered.
 */
export function onOutgoingCommand(listener: CommandListener): void {
  commandListeners.add(listener);
}

export function noteOutgoingCommand(frame: Record<string, unknown>): void {
  // Another mod numbering from the same start: stay ahead of it, so its answers are never taken for ours.
  if (typeof frame.number === 'number' && frame.number >= nextCommandNumber) nextCommandNumber = frame.number + 1;
  if (!commandListeners.size) return;
  const command = frame.type === 'QuinoaCommand' ? frame.command : frame;
  if (!command || typeof command !== 'object') return;
  for (const listener of commandListeners) {
    try { listener(command as Record<string, unknown>, frame); } catch { /* one watcher must not stop the rest */ }
  }
}

/**
 * Sends one of the commands the game still sends bare, outside the envelope.
 *
 * No sequence: the server only numbers what arrives wrapped, and the stamp above passes anything
 * that is not a QuinoaCommand straight through - so this stays in order behind the wrapped commands
 * without drawing a number that would leave a gap in their run.
 */
export function sendBareCommand(command: Record<string, unknown>): void {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) throw new Error('The game connection is not ready.');
  const flatRoom = flatRoomConnection();
  if (flatRoom) flatRoom.send({ ...command });
  else activeSocket.send(JSON.stringify({ scopePath: ['Room', 'Quinoa'], ...command }));
}

/**
 * Sent the way the game sends its own commands, and with no sequence of its own.
 *
 * The route is the room connection's trySendMessageNow, which writes to the socket, so the command
 * still passes the single stamp - the only arrangement where two senders never collide. Taking the
 * game's route rather than writing to the socket ourselves means other mods see our commands the way
 * they see the game's: QPM numbers every command at that same entry point and expects its count to
 * match the wire, and its locker gets its say before anything leaves. Without that entry point (an
 * older build), the command goes straight to the socket as before.
 *
 * A false return from trySendMessageNow - the server not having let the socket in yet, or a mod
 * refusing the command - means nothing went out, and it throws with that reason rather than as a
 * closed connection. Callers that handle each command on its own use trySendQuinoaCommand instead.
 *
 * Not sendMessage: that does not reach the socket send we wrap, so a command sent that way left with
 * no sequence at all and the server refused it.
 */
export function sendQuinoaCommand(command: Record<string, unknown>, options: { own?: boolean } = {}): string {
  const { requestId, sent } = dispatchCommand(command, options);
  // Thrown, like a closed socket: every caller treats a throw as "nothing went out" and keeps its
  // state for a retry, where carrying on would untick, count or wait on a command that never left.
  if (!sent) throw new Error(`The command was not sent: ${NOT_SENT_REASON}.`);
  return requestId;
}

/**
 * The same send, saying whether the command actually left: null when the connection was closed or
 * still joining, or another mod refused it. For callers that would otherwise untick, count or wait on
 * a command that never went out - which is why a closed socket answers null here rather than
 * throwing, as it does for sendQuinoaCommand: a caller checking for null would otherwise miss it.
 */
export function trySendQuinoaCommand(command: Record<string, unknown>, options: { own?: boolean } = {}): string | null {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) return null;
  const { requestId, sent } = dispatchCommand(command, options);
  return sent ? requestId : null;
}

/** What a feature tells the player about a command that did not leave. */
export const NOT_SENT_REASON = 'the connection is not ready, or another mod refused it';

function dispatchCommand(command: Record<string, unknown>, options: { own?: boolean } = {}): { requestId: string; sent: boolean } {
  if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) throw new Error('The game connection is not ready.');
  const flatRoom = flatRoomConnection();
  const number = flatRoom ? nextCommandNumber++ : 0;
  const requestId = flatRoom ? String(number) : crypto.randomUUID();
  const frame = flatRoom ? flatCommand(command, number) : { scopePath: ['Room', 'Quinoa'], type: 'QuinoaCommand', requestId, command };
  // Marked before it leaves: the outgoing watchers run inside the send itself.
  if (options.own) markOwnCommand(requestId);
  const room = roomConnectionForSocket();
  if (flatRoom || typeof room?.trySendMessageNow === 'function') {
    const sent = (flatRoom ? flatRoom.send(frame) : room!.trySendMessageNow!(frame)) === true;
    if (!sent) console.info(`[Garden Companion] A command was not sent: ${NOT_SENT_REASON}.`, { type: command.type });
    return { requestId, sent };
  }
  activeSocket.send(JSON.stringify(frame));
  return { requestId, sent: true };
}

export interface CommandResult { ok: boolean; code?: string; timedOut?: boolean }

/** Commands sent through sendQuinoaCommandAwaitingResult, keyed by request id (or number), until the server answers. */
const pendingResults = new Map<string, (result: CommandResult) => void>();

/**
 * Only consulted while something is waiting, and only on frames small enough to be a result - or, on
 * the January 2027 API, of any size that carries answers, since those ride along with the state.
 */
function settlePendingResult(data: unknown): void {
  if (typeof data !== 'string') return;
  const answered = data.includes('"answers":');
  if (!answered && (data.length > RESULT_FRAME_MAX || !data.includes('QuinoaCommandResult'))) return;
  try {
    const frame = JSON.parse(data) as Record<string, unknown>;
    const results = Array.isArray(frame?.answers) ? frame.answers : frame?.type === 'QuinoaCommandResult' ? [frame] : [];
    for (const result of results as Array<Record<string, unknown>>) {
      const id = commandId(result);
      const settle = id !== null && pendingResults.get(id);
      if (!settle) continue;
      pendingResults.delete(id);
      settle({ ok: result.ok !== false, code: typeof result.code === 'string' ? result.code : undefined });
    }
  } catch { /* not a frame we can read */ }
}

/**
 * Sends a command and resolves once the server has answered it, so a run of commands can go one at
 * a time behind each other's results rather than on a guessed interval. A result that never comes
 * (a dropped connection) resolves as timed out instead of holding the caller forever.
 */
export function sendQuinoaCommandAwaitingResult(command: Record<string, unknown>, timeoutMs = 5000): Promise<CommandResult> {
  const { requestId, sent } = dispatchCommand(command);
  // Nothing went out, so no answer is coming: settle now rather than after the whole timeout.
  if (!sent) return Promise.resolve({ ok: false, code: 'not_sent' });
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      pendingResults.delete(requestId);
      resolve({ ok: false, timedOut: true });
    }, timeoutMs);
    pendingResults.set(requestId, result => { clearTimeout(timer); resolve(result); });
  });
}
