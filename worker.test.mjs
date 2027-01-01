import worker, { GMODP2PRoom } from './index.js';
import assert from 'node:assert/strict';

class FakeStorage {
  constructor() { this.values = new Map(); }
  async get(k) { return this.values.get(k); }
  async put(k, v) { this.values.set(k, structuredClone(v)); }
  async delete(k) { return this.values.delete(k); }
}
class FakeNamespace {
  constructor(env) { this.objects = new Map(); this.env = env; }
  idFromName(name) { return { name, toString() { return name; }, equals(other) { return String(other) === name; } }; }
  get(id) {
    const key = String(id);
    if (!this.objects.has(key)) {
      const state = { storage: new FakeStorage(), id: { equals(other) { return String(other) === key; } } };
      this.objects.set(key, new GMODP2PRoom(state, this.env));
    }
    const obj = this.objects.get(key);
    return { fetch: req => obj.fetch(req) };
  }
}
const env = {};
env.ROOMS = new FakeNamespace(env);
const base = 'https://p2p.test';
async function call(path, method='GET', body=null, authKey='', clientIp='203.0.113.10') {
  const headers = body ? { 'content-type': 'application/json' } : {};
  headers['CF-Connecting-IP'] = clientIp;
  if (authKey) headers.Authorization = 'Bearer ' + authKey;
  const req = new Request(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const res = await worker.fetch(req, env);
  return { status: res.status, data: await res.json() };
}
const token = 'ABCD-EFGH-JKLM';
const hostId = 'host0000000000000000000000000001';
const guestId = 'guest000000000000000000000000001';
const hostKey = 'a'.repeat(64);

let r = await call('/api/health');
assert.equal(r.status, 200); assert.equal(r.data.persistent, true); assert.equal(r.data.gameTrafficRelayed, true);
// The public browser starts empty and never exposes a room before the host
// marks the actual Garry's Mod UDP listener ready.
r = await call('/api/rooms');
assert.equal(r.status, 200); assert.deepEqual(r.data.rooms, []);
// The Worker checks the configured edge rate-limit binding before parsing/dispatch.
let edgeCount = 0;
const limitedEnv = Object.assign({}, env, { ROOM_CREATE_LIMIT: { async limit(args) { edgeCount++; assert.equal(typeof args.key, 'string'); return { success: false }; } } });
const edgeLimitedResponse = await worker.fetch(new Request(base + '/api/room/create', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.8' }, body: JSON.stringify({ token: 'EDGE-LIMIT-1234' }) }), limitedEnv);
assert.equal(edgeLimitedResponse.status, 429, 'edge rate limit must reject create requests before room allocation');
assert.equal(edgeCount, 1, 'room create must consult edge limiter exactly once');
r = await call('/api/room/create', 'POST', { token, hostId, hostKey, name: 'Test server', hostName: 'Host', map: 'gm_construct', maxPlayers: 8, port: 27016, bannedPeerIds: [], isPublic: true });
assert.equal(r.status, 201, JSON.stringify(r.data));
r = await call('/api/rooms');
assert.equal(r.data.rooms.length, 0, 'a public room must remain hidden until the game UDP listener is ready');
r = await call('/api/room/ready', 'POST', { token, hostId, hostKey, ready: true }, hostKey);
assert.equal(r.status, 200); assert.equal(r.data.ready, true);
r = await call('/api/rooms');
assert.equal(r.status, 200); assert.equal(r.data.rooms.length, 1, 'ready public room is listed');
assert.equal(r.data.rooms[0].token, token);
assert.equal(r.data.rooms[0].name, 'Test server');
assert.equal(r.data.rooms[0].players, 1);
assert.equal(JSON.stringify(r.data.rooms[0]).includes(hostKey), false, 'public listing must never expose host credentials');
// Internal directory mutation cannot be reached through the public Worker URL.
r = await call('/_directory/upsert?token=' + token, 'POST', { token: 'WXYZ-2345-ABCD', name: 'Injected', map: 'gm_construct', players: 1, maxPlayers: 8 });
assert.equal(r.status, 404, 'external clients cannot write to the internal directory DO');
r = await call('/api/room/join', 'POST', { token, peerId: guestId, name: 'Guest' });
assert.equal(r.status, 200, JSON.stringify(r.data));
let memberKey = r.data.memberKey;
r = await call('/api/rooms');
assert.equal(r.data.rooms[0].players, 2, 'directory player count updates when a guest joins');
// Only the authenticated host may rename a room; the guest receives the update.
r = await call('/api/room/rename', 'POST', { token, hostId, hostKey, name: 'My Custom Server' }, hostKey);
assert.equal(r.status, 200); assert.equal(r.data.name, 'My Custom Server');
r = await call('/api/room/rename', 'POST', { token, hostId: guestId, name: 'Guest Rename Attempt' }, memberKey);
assert.equal(r.status, 403, 'guest cannot rename the room');
r = await call('/api/room/members?token=' + token + '&peerId=' + guestId, 'GET', null, memberKey);
assert.equal(r.data.members.find(x => x.id === hostId).name, 'Host', 'room title and host display name are independent');
assert.equal(r.data.room.name, 'My Custom Server', 'room rename is persisted for room members');
r = await call('/api/rooms');
assert.equal(r.data.rooms[0].name, 'My Custom Server', 'public browser reflects authenticated room rename');
r = await call('/api/signal/poll?token=' + token + '&peerId=' + guestId, 'GET', null, memberKey);
assert.ok(r.data.messages.some(x => x.kind === 'room_renamed' && x.data.name === 'My Custom Server'), 'guest receives room_renamed event');
r = await call('/api/info');
assert.equal(r.data.gameTrafficRelayed, true, 'Worker advertises encrypted WebSocket game fallback');
assert.match(r.data.note, /UDP directo es la ruta principal/i, 'API info must describe UDP-first transport');
assert.match(r.data.note, /datagramas binarios cifrados/i, 'API info must disclose the WSS game relay fallback');
assert.ok(r.data.endpoints.includes('POST /api/room/rename'), 'API info lists authenticated room rename');
// The relay endpoint must reject ordinary HTTP requests instead of silently
// treating them as signaling or exposing a packet-forwarding endpoint.
r = await call('/api/relay?token=' + token + '&peerId=' + guestId + '&targetId=' + hostId);
assert.equal(r.status, 426, 'relay requires a real WebSocket upgrade');
assert.equal(typeof memberKey, 'string'); assert.ok(memberKey.length >= 40);

// Exercise the Durable Object's authenticated host<->guest binary relay path.
// This tests application routing/authorization with a WebSocketPair test double;
// Cloudflare's live WebSocket runtime still requires an end-to-end deployment test.
class FakeRelaySocket {
  constructor() { this.readyState = 1; this.tags = []; this.attachment = null; this.sent = []; }
  serializeAttachment(value) { this.attachment = structuredClone(value); }
  deserializeAttachment() { return this.attachment; }
  send(value) {
    if (typeof value === 'string') this.sent.push(value);
    else if (value instanceof ArrayBuffer) this.sent.push(new Uint8Array(value));
    else this.sent.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  close() { this.readyState = 3; }
}
const previousPair = globalThis.WebSocketPair;
const previousResponse = globalThis.Response;
globalThis.WebSocketPair = class {
  constructor() { this[0] = new FakeRelaySocket(); this[1] = new FakeRelaySocket(); }
};
class RelayTestResponse {
  constructor(body, init) { this.status = init && init.status || 200; this.webSocket = init && init.webSocket || null; this.headers = init && init.headers || {}; }
}
globalThis.Response = RelayTestResponse;
try {
  const relayState = {
    storage: new FakeStorage(), sockets: [],
    acceptWebSocket(ws, tags) { ws.tags = tags.slice(); this.sockets.push(ws); },
    getWebSockets(tag) { return this.sockets.filter(ws => ws.readyState === 1 && ws.tags.indexOf(tag) >= 0); }
  };
  const relayRoom = new GMODP2PRoom(relayState, {});
  const hash = async value => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    return Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, '0')).join('');
  };
  await relayState.storage.put('room', {
    token, hostId, hostKeyHash: await hash(hostKey), closed: false, closedAt: 0, updatedAt: Date.now(),
    members: {
      [hostId]: { id: hostId, keyHash: await hash(hostKey), lastSeen: Date.now() },
      [guestId]: { id: guestId, keyHash: await hash(memberKey), lastSeen: Date.now() }
    }, revoked: {}
  });
  const hostRelayRequest = new Request(base + '/api/relay?token=' + token + '&peerId=' + hostId + '&targetId=' + guestId,
    { headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + hostKey } });
  const hostRelay = await relayRoom.handleRelay(hostRelayRequest);
  assert.equal(hostRelay.status, 101, 'authorized host relay should upgrade');
  const hostSocket = relayState.sockets[0];
  const guestRelayRequest = new Request(base + '/api/relay?token=' + token + '&peerId=' + guestId + '&targetId=' + hostId,
    { headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + memberKey } });
  const guestRelay = await relayRoom.handleRelay(guestRelayRequest);
  assert.equal(guestRelay.status, 101, 'authorized guest relay should upgrade');
  const guestSocket = relayState.sockets[1];
  const frame = Uint8Array.from({ length: 64 }, (_, i) => (i * 17) & 255);
  relayRoom.webSocketMessage(hostSocket, frame);
  const forwarded = guestSocket.sent.filter(x => typeof x !== 'string');
  assert.equal(forwarded.length, 1, 'host binary frame should reach paired guest socket');
  assert.deepEqual(Array.from(forwarded[0]), Array.from(frame), 'relay must preserve binary game packet bytes');
  // Reverse direction is equally important: guest-to-host game and probe frames
  // must cross the same per-peer relay without rewriting their bytes.
  const reverseFrame = Uint8Array.from({ length: 73 }, (_, i) => (255 - i * 11) & 255);
  relayRoom.webSocketMessage(guestSocket, reverseFrame);
  const reverseForwarded = hostSocket.sent.filter(x => typeof x !== 'string');
  assert.equal(reverseForwarded.length, 1, 'guest binary frame should reach the paired host socket');
  assert.deepEqual(Array.from(reverseForwarded[0]), Array.from(reverseFrame), 'reverse relay direction must preserve bytes exactly');
  globalThis.Response = previousResponse;
  const badRelayRequest = new Request(base + '/api/relay?token=' + token + '&peerId=' + guestId + '&targetId=' + hostId,
    { headers: { Upgrade: 'websocket', Authorization: 'Bearer ' + 'z'.repeat(64) } });
  const badRelay = await relayRoom.handleRelay(badRelayRequest);
  assert.equal(badRelay.status, 403, 'relay must reject an invalid peer bearer key');
} finally {
  globalThis.WebSocketPair = previousPair;
  globalThis.Response = previousResponse;
}
r = await call('/api/room/members?token=' + token + '&peerId=' + hostId, 'GET', null, hostKey);
assert.equal(r.status, 200); assert.equal(r.data.members.length, 2);
assert.equal(JSON.stringify(r.data.members).includes(memberKey), false, 'member secret must not be exposed in roster');
r = await call('/api/room/members?token=' + token + '&peerId=' + hostId);
assert.equal(r.status, 403, 'roster must require host/member authentication');
r = await call('/api/signal/poll?token=' + token + '&peerId=' + hostId, 'GET', null, hostKey);
assert.equal(r.data.messages[0].kind, 'join');
r = await call('/api/room/peer-status', 'POST', { token, hostId, hostKey, peerId: guestId, status: 'connected' });
assert.equal(r.status, 200);
r = await call('/api/chat/send', 'POST', { token, peerId: hostId, message: 'spoof without key' });
assert.equal(r.status, 403, 'unauthenticated host chat must be rejected');
r = await call('/api/chat/send', 'POST', { token, peerId: hostId, message: 'Hola grupo' }, hostKey);
assert.equal(r.status, 200);
r = await call('/api/chat/private', 'POST', { token, peerId: hostId, to: guestId, message: 'Mensaje privado' }, hostKey);
assert.equal(r.status, 200);
r = await call('/api/signal/poll?token=' + token + '&peerId=' + guestId);
assert.equal(r.status, 403, 'poll must require per-member secret');
r = await call('/api/signal/poll?token=' + token + '&peerId=' + guestId, 'GET', null, memberKey);
assert.ok(r.data.messages.some(x => x.kind === 'chat' && x.data.message === 'Hola grupo'));
assert.ok(r.data.messages.some(x => x.kind === 'chat' && x.data.message === 'Mensaje privado' && x.data.private === true));
r = await call('/api/room/member-heartbeat', 'POST', { token, peerId: guestId });
assert.equal(r.status, 403, 'unauthenticated heartbeat must be rejected');
r = await call('/api/room/member-heartbeat', 'POST', { token, peerId: guestId }, memberKey);
assert.equal(r.status, 200);
r = await call('/api/signal/send', 'POST', { token, from: guestId, to: hostId, kind: 'answer', data: { candidates: [] } });
assert.equal(r.status, 403, 'unauthenticated signals must be rejected');
r = await call('/api/signal/send', 'POST', { token, from: guestId, to: hostId, kind: 'answer', data: { candidates: [] } }, memberKey);
assert.equal(r.status, 200);
r = await call('/api/signal/send', 'POST', { token, from: guestId, to: hostId, kind: 'offer', data: { candidates: [] } }, memberKey);
assert.equal(r.status, 403, 'guest cannot create a host offer');
r = await call('/api/signal/send', 'POST', { token, from: hostId, to: guestId, kind: 'answer', data: { candidates: [] } }, hostKey);
assert.equal(r.status, 403, 'host cannot spoof a guest answer');
r = await call('/api/room/ban', 'POST', { token, hostId: 'bad-host', hostKey, peerId: guestId, reason: 'Prueba' });
assert.equal(r.status, 403);
r = await call('/api/room/ban', 'POST', { token, hostId, hostKey, peerId: guestId, reason: 'Prueba' });
assert.equal(r.status, 200);
r = await call('/api/signal/poll?token=' + token + '&peerId=' + guestId, 'GET', null, memberKey);
assert.ok(r.data.messages.some(x => x.kind === 'banned'));
r = await call('/api/room/join', 'POST', { token, peerId: guestId, name: 'Guest' });
assert.equal(r.status, 403); assert.equal(r.data.code, 'banned');
r = await call('/api/room/unban', 'POST', { token, hostId, hostKey, peerId: guestId });
assert.equal(r.status, 200);
r = await call('/api/room/join', 'POST', { token, peerId: guestId, name: 'Guest' });
assert.equal(r.status, 200, JSON.stringify(r.data)); memberKey = r.data.memberKey;
r = await call('/api/room/kick', 'POST', { token, hostId, hostKey, peerId: guestId, reason: 'Prueba de kick' });
assert.equal(r.status, 200);
r = await call('/api/signal/poll?token=' + token + '&peerId=' + guestId, 'GET', null, memberKey);
assert.ok(r.data.messages.some(x => x.kind === 'kicked'));
r = await call('/api/room/join', 'POST', { token, peerId: guestId, name: 'Guest' });
assert.equal(r.status, 200, 'kicked user should be allowed to rejoin after a fresh invite'); memberKey = r.data.memberKey;
r = await call('/api/room/heartbeat', 'POST', { token, hostId, hostKey, players: 2 });
assert.equal(r.status, 200);
r = await call('/api/room/member-heartbeat', 'POST', { token, peerId: guestId }, memberKey);
assert.equal(r.status, 200);
r = await call('/api/room/leave', 'POST', { token, peerId: guestId });
assert.equal(r.status, 404);
r = await call('/api/room/leave', 'POST', { token, peerId: guestId }, memberKey);
assert.equal(r.status, 200);
r = await call('/api/room/leave', 'POST', { token, hostId, hostKey });
assert.equal(r.status, 200);
r = await call('/api/rooms');
assert.equal(r.data.rooms.length, 0, 'closed host room is removed from public server browser');

// Separate room checks stale guest cleanup after the liveness lease expires.
const staleToken = 'QWER-TYUI-2345';
const staleGuest = 'stale000000000000000000000000001';
r = await call('/api/room/create', 'POST', { token: staleToken, hostId, hostKey, name: 'Stale test', map: 'gm_flatgrass', maxPlayers: 4, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201);
r = await call('/api/room/ready', 'POST', { token: staleToken, hostId, hostKey, ready: true }, hostKey);
assert.equal(r.status, 200);
r = await call('/api/room/join', 'POST', { token: staleToken, peerId: staleGuest, name: 'Stale guest' });
assert.equal(r.status, 200); const staleMemberKey = r.data.memberKey;
const staleObject = env.ROOMS.objects.get(staleToken);
const staleRoom = await staleObject.state.storage.get('room');
staleRoom.members[staleGuest].lastSeen = Date.now() - 120000;
await staleObject.state.storage.put('room', staleRoom);
r = await call('/api/room/members?token=' + staleToken + '&peerId=' + hostId, 'GET', null, hostKey);
assert.equal(r.data.members.length, 1);
r = await call('/api/signal/poll?token=' + staleToken + '&peerId=' + hostId, 'GET', null, hostKey);
assert.ok(r.data.messages.some(x => x.kind === 'member_left' && x.data.reason === 'timeout'));
r = await call('/api/signal/poll?token=' + staleToken + '&peerId=' + staleGuest, 'GET', null, staleMemberKey);
assert.equal(r.status, 200, 'expired member should receive revocation notice with the original key');

// Rooms do not require a separate password. The unguessable invitation token and
// authenticated member/host keys continue to control admission and room actions.
const noPasswordToken = 'ABCD-EFGH-JKLM';
const noPasswordHost = 'openhost0000000000000000000000001';
const noPasswordGuest = 'openguest000000000000000000000001';
r = await call('/api/room/create', 'POST', { token: noPasswordToken, hostId: noPasswordHost, hostKey,
  name: 'Open room', hostName: 'Owner', map: 'gm_construct', maxPlayers: 4, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201, 'room creation must not require a room password');
assert.equal(Object.prototype.hasOwnProperty.call(r.data.room, 'passwordProtected'), false, 'room metadata has no password flag');
r = await call('/api/room/ready', 'POST', { token: noPasswordToken, hostId: noPasswordHost, hostKey, ready: true }, hostKey);
assert.equal(r.status, 200);
r = await call('/api/rooms');
assert.equal(r.data.rooms.length, 0, 'private invite-only rooms are not shown in the public browser');
r = await call('/api/room/join', 'POST', { token: noPasswordToken, peerId: noPasswordGuest, name: 'Guest' });
assert.equal(r.status, 200, 'guest joins with invitation token and no separate password');
const noPasswordRoom = await env.ROOMS.objects.get(noPasswordToken).state.storage.get('room');
assert.equal(Object.prototype.hasOwnProperty.call(noPasswordRoom, 'passwordHash'), false, 'room storage does not persist room passwords');
assert.equal(Object.prototype.hasOwnProperty.call(noPasswordRoom, 'passwordSalt'), false, 'room storage does not persist password salts');

// Per-room/IP join request throttling stops repeated join attempts without asking for a password.
const joinLimitToken = 'QRST-UVWX-2345';
const joinLimitHost = 'joinlimithost0000000000000000001';
const joinLimitGuest = 'joinlimitguest00000000000000000001';
r = await call('/api/room/create', 'POST', { token: joinLimitToken, hostId: joinLimitHost, hostKey,
  name: 'Join limit', map: 'gm_construct', maxPlayers: 8, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201);
r = await call('/api/room/ready', 'POST', { token: joinLimitToken, hostId: joinLimitHost, hostKey, ready: true }, hostKey);
assert.equal(r.status, 200);
r = await call('/api/room/join', 'POST', { token: joinLimitToken, peerId: joinLimitGuest, name: 'Join once' }, '', '203.0.113.77');
assert.equal(r.status, 200);
for (let i = 0; i < 19; i++) {
  r = await call('/api/room/join', 'POST', { token: joinLimitToken, peerId: joinLimitGuest, name: 'Repeat' }, '', '203.0.113.77');
}
assert.equal(r.status, 409, 'duplicate member attempts are rejected while the request budget is available');
r = await call('/api/room/join', 'POST', { token: joinLimitToken, peerId: joinLimitGuest, name: 'Too many' }, '', '203.0.113.77');
assert.equal(r.status, 429, 'more than 20 join attempts in one minute from the same IP are throttled');
assert.equal(r.data.code, 'join_rate_limited');

// Requests larger than the documented JSON body cap are rejected before parsing.
const oversizedBody = 'x'.repeat(33 * 1024);
const oversizedReq = new Request(base + '/api/room/create', { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.99' }, body: oversizedBody });
const oversizedResponse = await worker.fetch(oversizedReq, env);
assert.equal(oversizedResponse.status, 413, 'JSON bodies over 32 KiB must be rejected at the Worker edge');

// Concurrent joins are serialized so the configured room capacity cannot be exceeded.
const raceToken = 'ZXCV-ASDF-5678';
const raceHost = 'racehost000000000000000000000001';
r = await call('/api/room/create', 'POST', { token: raceToken, hostId: raceHost, hostKey, name: 'Race test', map: 'gm_construct', maxPlayers: 2, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201);
r = await call('/api/room/ready', 'POST', { token: raceToken, hostId: raceHost, hostKey, ready: true }, hostKey);
assert.equal(r.status, 200);
const raceIds = ['raceguest00000000000000000000001', 'raceguest00000000000000000000002'];
const joins = await Promise.all(raceIds.map((id, i) => call('/api/room/join', 'POST', { token: raceToken, peerId: id, name: 'Race ' + i })));
assert.equal(joins.filter(x => x.status === 200).length, 1, 'only one guest may join a 2-player room');
assert.equal(joins.filter(x => x.status === 409).length, 1, 'second concurrent guest must see room_full');
r = await call('/api/room/members?token=' + raceToken + '&peerId=' + raceHost, 'GET', null, hostKey);
assert.equal(r.data.members.length, 2, 'capacity limit remains correct after concurrent joins');
const persistedState = env.ROOMS.objects.get(raceToken).state;
const restartedRoomObject = new GMODP2PRoom(persistedState, {});
const restartedResponse = await restartedRoomObject.fetch(new Request(base + '/api/room/members?token=' + raceToken + '&peerId=' + raceHost, { headers: { Authorization: 'Bearer ' + hostKey } }));
const restartedData = await restartedResponse.json();
assert.equal(restartedResponse.status, 200, 'room state must survive a class instance restart');
assert.equal(restartedData.members.length, 2);

// A host that stops heartbeating is treated as a closed game session.
// Guests get an explicit room_closed event, and stale tokens cannot accept joins.
const hostLostToken = 'HOST-LOST-5678';
const hostLostGuest = 'hostlostguest0000000000000000001';
r = await call('/api/room/create', 'POST', { token: hostLostToken, hostId, hostKey, name: 'Host lost test', map: 'gm_construct', maxPlayers: 4, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201);
r = await call('/api/room/ready', 'POST', { token: hostLostToken, hostId, hostKey, ready: true }, hostKey);
assert.equal(r.status, 200);
r = await call('/api/room/join', 'POST', { token: hostLostToken, peerId: hostLostGuest, name: 'Waiting Guest' });
assert.equal(r.status, 200);
const hostLostMemberKey = r.data.memberKey;
const hostLostObject = env.ROOMS.objects.get(hostLostToken);
const hostLostRoom = await hostLostObject.state.storage.get('room');
hostLostRoom.members[hostId].lastSeen = Date.now() - 60000;
await hostLostObject.state.storage.put('room', hostLostRoom);
r = await call('/api/room/member-heartbeat', 'POST', { token: hostLostToken, peerId: hostLostGuest }, hostLostMemberKey);
assert.equal(r.status, 410, 'guest heartbeat should discover expired host lease and closed room');
r = await call('/api/signal/poll?token=' + hostLostToken + '&peerId=' + hostLostGuest, 'GET', null, hostLostMemberKey);
assert.equal(r.status, 200);
assert.ok(r.data.messages.some(x => x.kind === 'room_closed'), 'guest must receive room_closed after host heartbeat expires');
const lateGuest = 'latejoin0000000000000000000000001';
r = await call('/api/room/join', 'POST', { token: hostLostToken, peerId: lateGuest, name: 'Late Guest' });
assert.equal(r.status, 404, 'closed room token must not accept new players');

console.log('PASS: public directory hides unready/private rooms, publishes ready public rooms, updates rename/player counts, removes closed/stale rooms and never exposes host credentials; Durable Object persistence; serialized capacity; per-peer bearer authorization; private keys never exposed in roster; role-limited signaling/chat/heartbeat; host-only moderation; kick/ban/unban; rejoin after kick; stale-member cleanup; explicit room close; automatic room closure after host/game heartbeat expiry; password-free invitation-token admission, per-IP join-attempt throttling, bounded JSON body parser, edge rate-limit bindings; authenticated binary WSS relay pairing and byte-preserving bidirectional forwarding; host-only live room rename and guest notification.');
