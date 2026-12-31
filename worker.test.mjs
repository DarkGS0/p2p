import worker, { GMODP2PRoom } from './index.js';
import assert from 'node:assert/strict';

class FakeStorage {
  constructor() { this.values = new Map(); }
  async get(k) { return this.values.get(k); }
  async put(k, v) { this.values.set(k, structuredClone(v)); }
  async delete(k) { return this.values.delete(k); }
}
class FakeNamespace {
  constructor() { this.objects = new Map(); }
  idFromName(name) { return name; }
  get(id) {
    if (!this.objects.has(id)) {
      const state = { storage: new FakeStorage() };
      this.objects.set(id, new GMODP2PRoom(state, {}));
    }
    const obj = this.objects.get(id);
    return { fetch: req => obj.fetch(req) };
  }
}
const env = { ROOMS: new FakeNamespace() };
const base = 'https://p2p.test';
async function call(path, method='GET', body=null, authKey='') {
  const headers = body ? { 'content-type': 'application/json' } : {};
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
r = await call('/api/room/create', 'POST', { token, hostId, hostKey, name: 'Host', map: 'gm_construct', maxPlayers: 8, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201, JSON.stringify(r.data));
r = await call('/api/room/join', 'POST', { token, peerId: guestId, name: 'Guest' });
assert.equal(r.status, 200, JSON.stringify(r.data));
let memberKey = r.data.memberKey;
r = await call('/api/info');
assert.equal(r.data.gameTrafficRelayed, true, 'Worker advertises encrypted WebSocket game fallback');
// The relay endpoint must reject ordinary HTTP requests instead of silently
// treating them as signaling or exposing a packet-forwarding endpoint.
r = await call('/api/relay?token=' + token + '&peerId=' + guestId + '&targetId=' + hostId);
assert.equal(r.status, 426, 'relay requires a real WebSocket upgrade');
assert.equal(typeof memberKey, 'string'); assert.ok(memberKey.length >= 40);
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

// Separate room checks stale guest cleanup after the liveness lease expires.
const staleToken = 'QWER-TYUI-2345';
const staleGuest = 'stale000000000000000000000000001';
r = await call('/api/room/create', 'POST', { token: staleToken, hostId, hostKey, name: 'Stale test', map: 'gm_flatgrass', maxPlayers: 4, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201);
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

// Concurrent joins are serialized so the configured room capacity cannot be exceeded.
const raceToken = 'ZXCV-ASDF-5678';
const raceHost = 'racehost000000000000000000000001';
r = await call('/api/room/create', 'POST', { token: raceToken, hostId: raceHost, hostKey, name: 'Race test', map: 'gm_construct', maxPlayers: 2, port: 27016, bannedPeerIds: [] });
assert.equal(r.status, 201);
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

console.log('PASS: Durable Object storage survives instance recreation; serialized capacity; per-peer bearer authorization; private keys never exposed in roster; role-limited signaling/chat/heartbeat; host-only moderation; kick/ban/unban; rejoin after kick; stale-member cleanup; explicit room close; automatic room closure after host/game heartbeat expiry.');
