/** The whole companion started against a stand-in for the game on the January 2027 API. */
import { FakeSocket, flushMicrotasks } from './setup.js';
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { initCompanion } from '../src/companion.js';
import { config } from '../src/config.js';
import { sendQuinoaCommandAwaitingResult, trySendQuinoaCommand } from '../src/game-connection.js';
import { page } from '../src/page.js';
import { state } from '../src/state.js';
import type { RoomConnection } from '../src/types.js';

// The companion keeps timers running, which would hold the test process open.
after(() => setTimeout(() => process.exit(), 100).unref());

test('the state fills in, a protected harvest is stopped at the room connection, and answers come back', async () => {
  const atom = { debugLabel: 'roomPublicationAtom' };
  let publication: unknown = { state: { room: { roomId: null }, quinoa: {} } };
  const listeners = new Set<() => void>();
  page.jotaiAtomCache = new Map([['a', atom]]);
  page.__jotaiStore = {
    get: () => publication, set: () => undefined,
    sub: (_atom: unknown, listener: () => void) => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  page.WebSocket = Object.assign(FakeSocket, { OPEN: 1 }) as unknown;
  initCompanion();
  config.cropProtection = true;
  config.protectedMutations = ['Gold'];

  const socket = new (page.WebSocket as new (url: string) => FakeSocket)('wss://magicgarden.gg/api/rooms/test/connect');
  const room = {
    currentWebSocket: socket as unknown as WebSocket,
    isConnected: () => true,
    send(message: Record<string, unknown>) { socket.send(JSON.stringify(message)); return true; },
  };
  page.MagicCircle_RoomConnection = room as RoomConnection;
  socket.receive({ type: 'Welcome', selfPlayerId: 'me', publishedAtServerMs: Date.now() });
  const slots = [{ slotId: 0, species: 'Carrot', mutations: ['Gold'] }, { slotId: 1, species: 'Carrot', mutations: [] }];
  publication = { state: {
    room: { roomId: 'r', players: [{ id: 'me' }] },
    quinoa: { userSlots: [{ userId: 'other', data: {} }, { userId: 'me', data: { garden: { tileObjects: { 7: { objectType: 'plant', species: 'Carrot', slots } } } } }] },
  } };
  for (const listener of listeners) listener();
  assert.equal(state.slotIndex, 1);
  assert.equal(state.room?.roomId, 'r');

  // The game's own harvest, through the same `send`.
  assert.equal(room.send({ type: 'HarvestCrop', number: 1, dirtTileIndex: 7, growSlotId: 0, cropItemId: 'x' }), false);
  assert.equal(socket.sent.length, 0);
  assert.equal(room.send({ type: 'HarvestCrop', number: 2, dirtTileIndex: 7, growSlotId: 1, cropItemId: 'x' }), true);
  assert.equal(trySendQuinoaCommand({ type: 'HarvestCrop', slot: 7, slotsIndex: 0, cropItemId: 'x' }), null);
  assert.equal(socket.sent.length, 1);

  const result = sendQuinoaCommandAwaitingResult({ type: 'ToggleLockItem', itemId: 'a' });
  const sent = JSON.parse(socket.sent.at(-1)!);
  socket.receive({ type: 'RoomFrame', answers: [{ number: sent.number, ok: false, code: 'nope' }] });
  await flushMicrotasks();
  assert.deepEqual(await result, { ok: false, code: 'nope' });
});
