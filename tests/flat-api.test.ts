/** The January 2027 game API: flat numbered commands through `send`, answers in RoomFrame, { room, quinoa } state. */
import { FakeSocket } from './setup.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  gameConnectionReady, getSequencerDiagnostics, installPredictionRestamp, isOwnCommand, noteGameSocket, noteOutgoingCommand,
  noteServerFrame, parseOutgoingFrame, sendBareCommand, sendQuinoaCommand, sendQuinoaCommandAwaitingResult, trySendQuinoaCommand,
} from '../src/game-connection.js';
import { config } from '../src/config.js';
import { blockOutgoingHarvest } from '../src/features/crop-protection.js';
import { gameOf, isRealRoomState, roomOf } from '../src/game-store.js';
import { page } from '../src/page.js';
import { state } from '../src/state.js';
import type { PlayerSlot, RoomConnection } from '../src/types.js';

const FIRST = 1_000_000_000;
const socket = new FakeSocket();
let connected = true;
const room = {
  currentWebSocket: socket as unknown as WebSocket,
  isConnected: () => connected,
  send(message: Record<string, unknown>): boolean {
    if (connected) socket.send(JSON.stringify(message));
    return connected;
  },
};
page.MagicCircle_RoomConnection = room as RoomConnection;
noteGameSocket(room.currentWebSocket);
const last = () => JSON.parse(socket.sent.at(-1)!);

test('commands go out flat, numbered and with the new field names', () => {
  assert.equal(gameConnectionReady(), true);
  assert.equal(getSequencerDiagnostics().gameApi, 'new');
  assert.equal(sendQuinoaCommand({ type: 'HarvestCrop', slot: 4, slotsIndex: 2, cropItemId: 'c' }), String(FIRST));
  assert.deepEqual(last(), { type: 'HarvestCrop', dirtTileIndex: 4, growSlotId: 2, cropItemId: 'c', number: FIRST });
  sendQuinoaCommand({ type: 'CropCleanser', toolId: 't', tileObjectIdx: 4, growSlotIdx: 2 });
  assert.deepEqual(last(), { type: 'CropCleanser', toolId: 't', dirtTileIndex: 4, growSlotId: 2, number: FIRST + 1 });
  sendQuinoaCommand({ type: 'RemoveGardenObject', slot: 4, slotType: 'Dirt' });
  assert.deepEqual(last(), { type: 'RemoveGardenObject', localTileIndex: 4, tileType: 'Dirt', number: FIRST + 2 });
  sendQuinoaCommand({ type: 'LogItem', target: { kind: 'growSlot', slot: 4, slotsIndex: 2 } });
  assert.deepEqual(last(), { type: 'LogItem', target: { kind: 'growSlot', dirtTileIndex: 4, growSlotId: 2 }, number: FIRST + 3 });
  sendBareCommand({ type: 'PlayerPosition', position: { x: 1, y: 2 } });
  assert.deepEqual(last(), { type: 'PlayerPosition', position: { x: 1, y: 2 } });
});

test('another mod numbering ahead of us is skipped past, and our own commands are still told apart', () => {
  noteOutgoingCommand({ type: 'FeedPet', number: FIRST + 50 });
  trySendQuinoaCommand({ type: 'PotPlant', slot: 1, plantItemId: 'p' }, { own: true });
  const frame = parseOutgoingFrame(socket.sent.at(-1))!;
  assert.equal(frame.number, FIRST + 51);
  assert.equal(isOwnCommand(frame), true);
  assert.equal(isOwnCommand({ type: 'PotPlant', number: FIRST + 50 }), false);
});

test('a command is settled by its number in a RoomFrame, however large', async () => {
  const taken = sendQuinoaCommandAwaitingResult({ type: 'ToggleLockItem', itemId: 'a' });
  const refused = sendQuinoaCommandAwaitingResult({ type: 'ToggleLockItem', itemId: 'b' });
  const number = last().number as number;
  noteServerFrame(JSON.stringify({
    type: 'RoomFrame', state: { patches: [{ op: 'replace', path: '/quinoa/x', value: 'x'.repeat(30_000) }] },
    answers: [{ number: number - 1, ok: true }, { number, ok: false, code: 'nope' }, { number: 7, ok: true }],
  }));
  assert.deepEqual(await taken, { ok: true, code: undefined });
  assert.deepEqual(await refused, { ok: false, code: 'nope' });
});

test('a send the room refuses is reported as not sent', async () => {
  connected = false;
  assert.equal(trySendQuinoaCommand({ type: 'WaterPlant', slot: 1 }), null);
  assert.deepEqual(await sendQuinoaCommandAwaitingResult({ type: 'WaterPlant', slot: 1 }), { ok: false, code: 'not_sent' });
  connected = true;
});

test('there is nothing to restamp', () => assert.equal(installPredictionRestamp(), true));

test('Crop Protection reads the new harvest fields', () => {
  config.cropProtection = true;
  config.protectedMutations = ['Gold'];
  state.slot = { data: { garden: { tileObjects: { 7: { objectType: 'plant', species: 'Carrot', slots: [{ slotId: 0, species: 'Carrot', mutations: ['Gold'] }, { slotId: 1, species: 'Carrot', mutations: [] }] } } } } } as unknown as PlayerSlot;
  const harvest = (growSlotId: number) => ({ type: 'HarvestCrop', number: 5, dirtTileIndex: 7, growSlotId });
  assert.deepEqual(blockOutgoingHarvest(harvest(0)), { tile: '7', slotId: '0', requestId: null });
  assert.equal(blockOutgoingHarvest(harvest(1)), null);
});

test('both state shapes are read, and their empty placeholders are not real', () => {
  const players: never[] = [];
  const game = { weather: 'Rain' };
  for (const full of [{ room: { roomId: 'r', players }, quinoa: game }, { data: { roomId: 'r', players }, child: { data: game } }]) {
    assert.equal(isRealRoomState(full), true);
    assert.equal(roomOf(full)?.roomId, 'r');
    assert.equal(gameOf(full), game);
  }
  assert.equal(isRealRoomState({ room: { roomId: null }, quinoa: {} }), false);
});
