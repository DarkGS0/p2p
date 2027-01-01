/*
 * GMODP2P signaling Worker, deployed as Worker "p2p".
 * One Durable Object per room provides persistent, serialized room state.
 * No KV or D1 database is used. Direct UDP is preferred; encrypted game datagrams use the binary WebSocket relay only as fallback.
 */

const VERSION = "1.2.0";
const ROOM_TTL_MS = 30 * 60 * 1000;
const HOST_IDLE_MS = 45 * 1000;
const MEMBER_IDLE_MS = 75 * 1000;
const CLOSED_GRACE_MS = 2 * 60 * 1000;
const SIGNAL_TTL_MS = 5 * 60 * 1000;
const MAX_BODY_BYTES = 32 * 1024;
const JOIN_ATTEMPTS_PER_MINUTE = 20;
const MAX_SIGNALS_PER_PEER = 128;
const MAX_CHAT_LENGTH = 700;
const TOKEN_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;
const PEER_RE = /^[A-Za-z0-9_-]{8,64}$/;
// The same Durable Object namespace hosts one reserved instance for the public
// server directory. Its ID is not a valid room token and is never exposed as a
// routable public endpoint.
const PUBLIC_DIRECTORY_ID = "__GP2P_PUBLIC_SERVER_DIRECTORY_V1__";
const PUBLIC_DIRECTORY_STALE_MS = HOST_IDLE_MS + 30000;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" }
  });
}
function fail(message, status = 400, code = "bad_request") {
  return json({ ok: false, error: message, code }, status);
}
function clean(value, fallback, max) {
  if (typeof value !== "string") return fallback;
  const text = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  return (text || fallback).slice(0, max);
}
function validToken(value) { return typeof value === "string" && TOKEN_RE.test(value); }
function validPeer(value) { return typeof value === "string" && PEER_RE.test(value); }
function clamp(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
}
async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY_BYTES) return { tooLarge: true };
  if (!request.body) return null;
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.byteLength;
      if (total > MAX_BODY_BYTES) {
        // Do not await cancellation: the request may have a tee'd body clone,
        // and cancellation can wait for the other branch to finish reading.
        try { const cancelled = reader.cancel(); if (cancelled && cancelled.catch) cancelled.catch(() => {}); } catch (_) {}
        return { tooLarge: true };
      }
      chunks.push(part.value);
    }
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch (_) { return null; }
}
async function sha256Hex(text) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes)).map(x => x.toString(16).padStart(2, "0")).join("");
}
function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function bearerKey(request) {
  const header = request.headers.get("Authorization") || "";
  return header.startsWith("Bearer ") ? header.slice(7) : "";
}
function newSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let raw = "";
  for (const b of bytes) raw += String.fromCharCode(b);
  return btoa(raw).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}
function publicMember(member) {
  return { id: member.id, name: member.name, status: member.status, isHost: !!member.isHost, joinedAt: member.joinedAt };
}
function publicRoom(room) {
  return {
    token: room.token,
    hostId: room.hostId,
    name: room.name,
    map: room.map,
    maxPlayers: room.maxPlayers,
    players: Object.keys(room.members).length,
    port: room.port,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    closed: !!room.closed
  };
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    const url = new URL(request.url);
    // Edge rate limits are checked before JSON parsing or Durable Object work.
    // The bindings are configured in wrangler.toml and remain effective on workers.dev.
    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    let rateBinding = null;
    if (url.pathname === "/api/room/create" && request.method === "POST") rateBinding = env && env.ROOM_CREATE_LIMIT;
    else if (url.pathname === "/api/room/join" && request.method === "POST") rateBinding = env && env.ROOM_JOIN_LIMIT;
    else if (url.pathname === "/api/relay" && request.method === "GET" && request.headers.get("Upgrade") === "websocket") rateBinding = env && env.RELAY_UPGRADE_LIMIT;
    if (rateBinding && typeof rateBinding.limit === "function") {
      const rateResult = await rateBinding.limit({ key: clientIp });
      if (!rateResult || rateResult.success !== true)
        return json({ ok: false, error: "Demasiadas solicitudes. Inténtalo más tarde.", code: "edge_rate_limited" }, 429);
    }
    if (request.method === "GET" && (url.pathname === "/" || url.pathname === "/api/health")) {
      const configured = !!(env && env.ROOMS);
      return json({ ok: true, service: "GMODP2P Signaling", version: VERSION,
        mode: configured ? "durable-object-per-room" : "misconfigured",
        storage: configured ? "cloudflare-durable-object-sqlite" : "unavailable",
        persistent: configured, gameTrafficRelayed: true, gameRelay: "websocket-binary-fallback", hostHeartbeatLeaseSeconds: HOST_IDLE_MS / 1000 });
    }
    if (request.method === "GET" && url.pathname === "/api/info") {
      return json({ ok: true, service: "GMODP2P Signaling", version: VERSION,
        endpoints: [
          "POST /api/room/create", "POST /api/room/ready", "POST /api/room/rename", "POST /api/room/join", "GET /api/rooms", "GET /api/room/members",
          "POST /api/room/heartbeat", "POST /api/room/member-heartbeat", "POST /api/room/peer-status", "POST /api/room/leave",
          "POST /api/room/kick", "POST /api/room/ban", "POST /api/room/unban",
          "GET /api/room/bans", "POST /api/signal/send", "GET /api/signal/poll",
          "POST /api/chat/send", "POST /api/chat/private", "GET /api/relay (WebSocket binary game fallback)"
        ], storage: env && env.ROOMS ? "durable-object-sqlite" : "unavailable", persistent: !!(env && env.ROOMS),
        gameTrafficRelayed: true, gameRelay: "websocket-binary-fallback", hostHeartbeatLeaseSeconds: HOST_IDLE_MS / 1000,
        note: "GET /api/rooms publica únicamente servidores públicos con el juego listo; las salas privadas siguen usando códigos de invitación. UDP directo es la ruta principal. Si no está disponible, /api/relay transporta datagramas binarios cifrados mediante WebSocket seguro. Hay límites de solicitudes en el borde, control de intentos de unión por IP y límites de tamaño y velocidad en el relay." });
    }
    if (request.method === "GET" && url.pathname === "/api/rooms") {
      if (!env || !env.ROOMS) return fail("Falta el binding Durable Object ROOMS.", 503, "missing_binding");
      const directoryId = env.ROOMS.idFromName(PUBLIC_DIRECTORY_ID);
      const directory = env.ROOMS.get(directoryId);
      return directory.fetch(new Request("https://gp2p-directory.internal/_directory/list", { method: "GET" }));
    }

    let token = url.searchParams.get("token") || "";
    if (!token && request.method === "POST") {
      const clone = request.clone();
      const body = await readJson(clone);
      if (body && body.tooLarge) return fail("La solicitud es demasiado grande.", 413, "body_too_large");
      token = body && typeof body.token === "string" ? body.token : "";
    }
    if (!validToken(token)) return fail("Token de sala no válido.", 400, "invalid_token");
    if (!env || !env.ROOMS) return fail("Falta el binding Durable Object ROOMS.", 503, "missing_binding");
    const id = env.ROOMS.idFromName(token);
    const stub = env.ROOMS.get(id);
    // Preserve the platform's WebSocket upgrade request; cloning it through a new
    // Request can strip upgrade semantics in some Workers runtimes.
    if (url.pathname === "/api/relay") return stub.fetch(request);
    return stub.fetch(new Request(request.url, request));
  }
};

export class GMODP2PRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
    this.isPublicDirectory = false;
    try {
      this.isPublicDirectory = !!(state && state.id && env && env.ROOMS &&
        typeof state.id.equals === "function" && state.id.equals(env.ROOMS.idFromName(PUBLIC_DIRECTORY_ID)));
    } catch (_) { this.isPublicDirectory = false; }
    // Serialize room mutations across awaits. A Durable Object is single-threaded,
    // but separate requests can interleave while storage promises are pending.
    this.serial = Promise.resolve();
  }

  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/relay" && request.method === "GET") {
      const relayResult = this.serial.then(() => this.handleRelay(request));
      this.serial = relayResult.then(() => undefined, () => undefined);
      return relayResult;
    }
    const result = this.serial.then(() => this.handle(request));
    this.serial = result.then(() => undefined, () => undefined);
    return result;
  }

  async handleRelay(request) {
    const url = new URL(request.url);
    const peerId = url.searchParams.get("peerId") || "";
    const targetId = url.searchParams.get("targetId") || "";
    if (!validPeer(peerId) || !validPeer(targetId) || peerId === targetId)
      return fail("Identidad de relay no válida.", 400, "invalid_relay_peer");
    if (request.headers.get("Upgrade") !== "websocket")
      return fail("Se requiere WebSocket.", 426, "websocket_required");
    const room = await this.getRoom();
    if (!room || room.closed || !room.members[peerId] || !room.members[targetId])
      return fail("Los dos participantes deben seguir en la sala.", 403, "relay_membership_required");
    if (!(await this.peerAuthorized(room, peerId, request)))
      return fail("Credencial de relay incorrecta.", 403, "relay_auth_failed");
    const isHost = peerId === room.hostId;
    if ((isHost && targetId === room.hostId) || (!isHost && targetId !== room.hostId))
      return fail("Destino de relay no permitido.", 403, "relay_role_forbidden");
    const pairTag = "relay:" + room.hostId + ":" + (isHost ? targetId : peerId);
    const roleTag = pairTag + ":" + (isHost ? "host" : "guest");
    const pair = new WebSocketPair();
    const client = pair[0];
    const server = pair[1];
    this.state.acceptWebSocket(server, [pairTag, roleTag]);
    server.serializeAttachment({ peerId, targetId, isHost, openedAt: Date.now() });
    // A reconnect replaces only the previous socket for this exact peer pair/role.
    for (const old of this.state.getWebSockets(roleTag)) {
      if (old !== server) { try { old.close(4001, "replaced"); } catch (_) {} }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (!(message instanceof ArrayBuffer) && !ArrayBuffer.isView(message)) {
      try { ws.close(1003, "binary only"); } catch (_) {}
      return;
    }
    const bytes = message instanceof ArrayBuffer ? message.byteLength : message.byteLength;
    if (bytes < 30 || bytes > 2048) {
      try { ws.close(1009, "invalid packet size"); } catch (_) {}
      return;
    }
    const attachment = ws.deserializeAttachment ? ws.deserializeAttachment() : null;
    if (!attachment || !validPeer(attachment.peerId) || !validPeer(attachment.targetId)) {
      try { ws.close(1008, "invalid relay session"); } catch (_) {} return;
    }
    const pairTag = "relay:" + (attachment.isHost ? attachment.peerId : attachment.targetId) + ":" + (attachment.isHost ? attachment.targetId : attachment.peerId);
    const now = Date.now();
    if (!this._relayRates) this._relayRates = new WeakMap();
    let rate = this._relayRates.get(ws);
    if (!rate || now - rate.started >= 1000) rate = { started: now, packets: 0, bytes: 0 };
    rate.packets++;
    rate.bytes += bytes;
    this._relayRates.set(ws, rate);
    if (rate.packets > 120 || rate.bytes > 96 * 1024) {
      try { ws.close(1013, "relay rate limit"); } catch (_) {} return;
    }
    for (const other of this.state.getWebSockets(pairTag)) {
      if (other === ws || other.readyState !== 1) continue;
      try { other.send(message); } catch (_) { try { other.close(1011, "relay send failed"); } catch (_) {} }
    }
  }

  webSocketClose(ws) {
    try { ws.close(1000, "closed"); } catch (_) {}
  }
  webSocketError(ws) {
    try { ws.close(1011, "relay error"); } catch (_) {}
  }

  closePeerRelays(room, peerId) {
    if (!room || !peerId || typeof this.state.getWebSockets !== "function") return;
    const ids = Object.keys(room.members || {});
    for (const guestId of ids) {
      if (guestId === room.hostId) continue;
      if (peerId !== room.hostId && peerId !== guestId) continue;
      const tag = "relay:" + room.hostId + ":" + guestId;
      for (const ws of this.state.getWebSockets(tag)) {
        try { ws.close(1008, "room membership ended"); } catch (_) {}
      }
    }
  }

  closeAllRelays(room) {
    if (!room || typeof this.state.getWebSockets !== "function") return;
    for (const guestId of Object.keys(room.members || {})) {
      if (guestId === room.hostId) continue;
      const tag = "relay:" + room.hostId + ":" + guestId;
      for (const ws of this.state.getWebSockets(tag)) {
        try { ws.close(1001, "room closed"); } catch (_) {}
      }
    }
  }

  async getRoom() {
    const room = await this.state.storage.get("room");
    if (!room) return null;
    const now = Date.now();
    if (room.closed && now - room.closedAt > CLOSED_GRACE_MS) return null;
    const hostLastSeen = room.members && room.members[room.hostId] ? Number(room.members[room.hostId].lastSeen || room.updatedAt) : Number(room.updatedAt || 0);
    // A room is bound to the host's live game process. If its heartbeat stops,
    // close it after a short lease and notify guests on their next poll.
    if (!room.closed && now - hostLastSeen > HOST_IDLE_MS) {
      const host = room.members && room.members[room.hostId];
      room.closed = true;
      room.closedAt = now;
      this.closeAllRelays(room);
      await this.broadcast(room, "room_closed", { reason: "El anfitrión se desconectó o cerró Garry's Mod." }, room.hostId, host ? host.name : "GMODP2P", room.hostId);
      await this.save(room);
      return room;
    }
    if (!room.closed) {
      let changed = false;
      for (const [peerId, member] of Object.entries(room.members)) {
        if (peerId === room.hostId) continue;
        if (now - Number(member.lastSeen || member.joinedAt || 0) <= MEMBER_IDLE_MS) continue;
        this.closePeerRelays(room, peerId);
        delete room.members[peerId];
        room.revoked[peerId] = { expiresAt: now + SIGNAL_TTL_MS, action: "disconnected", keyHash: member.keyHash };
        await this.broadcast(room, "member_left", { peerId, name: member.name, reason: "timeout" }, peerId, member.name, peerId);
        changed = true;
      }
      if (changed) await this.save(room);
    }
    return room;
  }

  async save(room) {
    room.updatedAt = Date.now();
    await this.state.storage.put("room", room);
    await this.syncPublicDirectory(room);
  }

  async syncPublicDirectory(room) {
    if (!this.env || !this.env.ROOMS || this.isPublicDirectory) return;
    const host = room && room.members && room.members[room.hostId];
    const shouldPublish = !!(room && room.isPublic && room.ready && !room.closed && host);
    const entry = shouldPublish ? {
      token: room.token,
      name: clean(room.name, "Garry's Mod Server", 48),
      map: clean(room.map, "gm_construct", 80),
      players: Object.keys(room.members || {}).length,
      maxPlayers: clamp(room.maxPlayers, 8, 2, 16),
      hostName: clean(host.name, "Host", 32),
      port: clamp(room.port, 27016, 1, 65535),
      updatedAt: Number(host.lastSeen || room.updatedAt || Date.now())
    } : { token: room ? room.token : "", remove: true };
    try {
      const id = this.env.ROOMS.idFromName(PUBLIC_DIRECTORY_ID);
      const directory = this.env.ROOMS.get(id);
      const response = await directory.fetch(new Request("https://gp2p-directory.internal/_directory/upsert", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(entry)
      }));
      if (!response.ok) console.warn("GP2P public directory update failed:", response.status);
    } catch (error) {
      // The room signaling/UDP path should continue during a temporary directory
      // outage. The next host heartbeat retries publication automatically.
      console.warn("GP2P public directory update failed:", String(error));
    }
  }

  async handlePublicDirectory(request) {
    const url = new URL(request.url);
    if (url.pathname === "/_directory/list" && request.method === "GET") {
      const stored = (await this.state.storage.get("publicRooms")) || {};
      const now = Date.now();
      let changed = false;
      for (const token of Object.keys(stored)) {
        const room = stored[token];
        // Full rooms remain visible so the browser can show that they are full.
        if (!room || now - Number(room.updatedAt || 0) > PUBLIC_DIRECTORY_STALE_MS) {
          delete stored[token]; changed = true;
        }
      }
      if (changed) await this.state.storage.put("publicRooms", stored);
      const rooms = Object.keys(stored).map(token => stored[token])
        .sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0)).slice(0, 100);
      return json({ ok: true, rooms, discovery: "public-ready-rooms", updatedAt: now });
    }
    if (url.pathname === "/_directory/upsert" && request.method === "POST") {
      const body = await readJson(request);
      if (!body || !validToken(body.token)) return fail("Datos del directorio no válidos.");
      const stored = (await this.state.storage.get("publicRooms")) || {};
      if (body.remove === true) delete stored[body.token];
      else {
        if (typeof body.name !== "string" || typeof body.map !== "string" ||
            !Number.isFinite(Number(body.players)) || !Number.isFinite(Number(body.maxPlayers)))
          return fail("Datos del servidor público no válidos.");
        const players = clamp(body.players, 1, 1, 16);
        const maxPlayers = clamp(body.maxPlayers, 8, 2, 16);
        stored[body.token] = {
          token: body.token,
          name: clean(body.name, "Garry's Mod Server", 48),
          map: clean(body.map, "gm_construct", 80),
          players, maxPlayers,
          hostName: clean(body.hostName, "Host", 32),
          port: clamp(body.port, 27016, 1, 65535),
          updatedAt: clamp(body.updatedAt, Date.now(), 1, 9007199254740991)
        };
      }
      await this.state.storage.put("publicRooms", stored);
      return json({ ok: true });
    }
    return fail("Ruta interna del directorio no encontrada.", 404, "not_found");
  }

  async enqueue(room, peerId, kind, data, from, fromName) {
    const key = "queue:" + peerId;
    const queue = (await this.state.storage.get(key)) || [];
    const now = Date.now();
    const fresh = queue.filter(item => now - item.createdAt <= SIGNAL_TTL_MS);
    if (fresh.length >= MAX_SIGNALS_PER_PEER) fresh.splice(0, fresh.length - MAX_SIGNALS_PER_PEER + 1);
    fresh.push({ id: crypto.randomUUID(), token: room.token, from: from || "system", fromName: fromName || "GMODP2P",
      to: peerId, kind, data: data || {}, createdAt: now });
    await this.state.storage.put(key, fresh);
  }

  async broadcast(room, kind, data, from, fromName, exceptId) {
    for (const memberId of Object.keys(room.members)) {
      if (memberId !== exceptId) await this.enqueue(room, memberId, kind, data, from, fromName);
    }
  }

  async hostAuthorized(room, body, request) {
    const hostId = body && body.hostId ? body.hostId : room.hostId;
    const suppliedKey = body && typeof body.hostKey === "string" ? body.hostKey : bearerKey(request);
    if (hostId !== room.hostId || typeof suppliedKey !== "string" || suppliedKey.length < 32) return false;
    const supplied = await sha256Hex(suppliedKey);
    return constantTimeEqual(supplied, room.hostKeyHash);
  }

  async peerAuthorized(room, peerId, request, revokedEntry) {
    const suppliedKey = bearerKey(request);
    if (typeof suppliedKey !== "string" || suppliedKey.length < 32) return false;
    if (peerId === room.hostId) return this.hostAuthorized(room, { hostId: peerId }, request);
    const member = room.members && room.members[peerId];
    const expected = member && member.keyHash ? member.keyHash : (revokedEntry && revokedEntry.keyHash ? revokedEntry.keyHash : "");
    if (!expected) return false;
    return constantTimeEqual(await sha256Hex(suppliedKey), expected);
  }

  async loadJoinGuard(ipHash) {
    const now = Date.now();
    const all = (await this.state.storage.get("joinGuard")) || {};
    const item = all[ipHash] || { attempts: [], blockedUntil: 0, lastAt: now };
    item.attempts = (item.attempts || []).filter(t => now - t < 60 * 1000);
    item.lastAt = now;
    if (item.blockedUntil && item.blockedUntil <= now) item.blockedUntil = 0;
    return { all, item, now };
  }

  async saveJoinGuard(ipHash, state) {
    state.all[ipHash] = state.item;
    const keys = Object.keys(state.all);
    if (keys.length > 256) {
      keys.sort((a, b) => Number(state.all[a].lastAt || 0) - Number(state.all[b].lastAt || 0));
      for (const key of keys.slice(0, keys.length - 256)) delete state.all[key];
    }
    await this.state.storage.put("joinGuard", state.all);
  }

  async guardJoinAttempt(ipHash) {
    const state = await this.loadJoinGuard(ipHash);
    if (state.item.blockedUntil > state.now) return { limited: true, retryAfter: Math.ceil((state.item.blockedUntil - state.now) / 1000) };
    if (state.item.attempts.length >= JOIN_ATTEMPTS_PER_MINUTE) {
      state.item.blockedUntil = state.now + 60 * 1000;
      await this.saveJoinGuard(ipHash, state);
      return { limited: true, retryAfter: 60 };
    }
    state.item.attempts.push(state.now);
    await this.saveJoinGuard(ipHash, state);
    return { limited: false };
  }


  async handle(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (this.isPublicDirectory) return this.handlePublicDirectory(request);

    if (path === "/api/room/create" && request.method === "POST") {
      const body = await readJson(request);
      if (body && body.tooLarge) return fail("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeer(body.hostId) ||
          typeof body.hostKey !== "string" || body.hostKey.length < 32 ||
          typeof body.name !== "string" || typeof body.map !== "string") return fail("Datos de sala no válidos.");
      const existing = await this.state.storage.get("room");
      const existingHostSeen = existing && existing.members && existing.members[existing.hostId] ? Number(existing.members[existing.hostId].lastSeen || existing.updatedAt) : Number(existing && existing.updatedAt || 0);
      if (existing && !existing.closed && Date.now() - existingHostSeen <= ROOM_TTL_MS) return fail("Ese código de sala ya está en uso.", 409, "room_exists");
      const now = Date.now();
      const hostName = clean(body.hostName || body.name, "Anfitrión", 32);
      const bans = {};
      if (Array.isArray(body.bannedPeerIds)) {
        for (const id of body.bannedPeerIds.slice(0, 512)) if (validPeer(id) && id !== body.hostId) bans[id] = { peerId: id, name: "Jugador", at: now, reason: "Bloqueo guardado por el anfitrión" };
      }
      const room = {
        token: body.token,
        hostId: body.hostId,
        hostKeyHash: await sha256Hex(body.hostKey),
        name: clean(body.name, "Partida de Garry's Mod", 48),
        map: clean(body.map, "gm_construct", 80),
        maxPlayers: clamp(body.maxPlayers, 8, 2, 16),
        port: clamp(body.port, 27016, 1, 65535),
        isPublic: body.isPublic === true,
        ready: false,
        members: { [body.hostId]: { id: body.hostId, name: hostName, status: "connected", isHost: true, keyHash: await sha256Hex(body.hostKey), joinedAt: now, lastSeen: now } },
        bans,
        revoked: {},
        createdAt: now,
        updatedAt: now,
        closed: false,
        closedAt: 0
      };
      await this.state.storage.put("room", room);
      return json({ ok: true, room: publicRoom(room) }, 201);
    }

    if (path === "/api/room/ready" && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room || room.closed || !(await this.hostAuthorized(room, body, request)))
        return fail("Acceso de anfitrión denegado o sala cerrada.", 403, "host_only");
      room.ready = body.ready === true;
      room.members[room.hostId].lastSeen = Date.now();
      await this.save(room);
      return json({ ok: true, ready: room.ready, public: !!room.isPublic });
    }


    if (path === "/api/room/rename" && request.method === "POST") {
      const body = await readJson(request);
      if (body && body.tooLarge) return fail("La solicitud es demasiado grande.", 413, "body_too_large");
      const room = await this.getRoom();
      if (!room || room.closed || !(await this.hostAuthorized(room, body, request)))
        return fail("Solo el anfitrión puede cambiar el nombre de la sala.", 403, "host_only");
      if (!body || typeof body.name !== "string" || !body.name.trim()) return fail("El nombre del servidor no puede estar vacío.");
      room.name = clean(body.name, room.name, 48);
      await this.save(room);
      const host = room.members[room.hostId];
      await this.broadcast(room, "room_renamed", { name: room.name }, room.hostId, host ? host.name : "Host", room.hostId);
      return json({ ok: true, name: room.name, room: publicRoom(room) });
    }

    if (path === "/api/room/join" && request.method === "POST") {
      const body = await readJson(request);
      if (body && body.tooLarge) return fail("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeer(body.peerId)) return fail("Token o identificador de jugador no válido.");
      const room = await this.getRoom();
      if (!room || room.closed) return fail("La sala no existe o está cerrada.", 404, "room_not_found");
      if (!room.ready) return fail("El servidor de Garry's Mod todavía se está iniciando.", 503, "room_not_ready");
      const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
      const ipHash = await sha256Hex(clientIp);
      const joinGuard = await this.guardJoinAttempt(ipHash);
      if (joinGuard.limited) return json({ ok: false, error: "Demasiados intentos. Inténtalo más tarde.", code: "join_rate_limited", retryAfter: joinGuard.retryAfter }, 429);
      if (room.bans[body.peerId]) return fail("El anfitrión te ha baneado de esta sala.", 403, "banned");
      if (room.members[body.peerId]) return fail("Ese jugador ya pertenece a la sala.", 409, "already_joined");
      if (Object.keys(room.members).length >= room.maxPlayers) return fail("La sala está llena.", 409, "room_full");
      delete room.revoked[body.peerId];
      await this.state.storage.delete("queue:" + body.peerId);
      const now = Date.now();
      const memberKey = newSecret();
      const member = { id: body.peerId, name: clean(body.name, "Jugador", 32), status: "connecting", isHost: false,
        keyHash: await sha256Hex(memberKey), joinedAt: now, lastSeen: now };
      room.members[body.peerId] = member;
      await this.save(room);
      await this.enqueue(room, room.hostId, "join", { name: member.name }, body.peerId, member.name);
      return json({ ok: true, hostId: room.hostId, room: publicRoom(room), member: publicMember(member), memberKey });
    }

    if (path === "/api/room/members" && request.method === "GET") {
      const token = url.searchParams.get("token") || "";
      const peerId = url.searchParams.get("peerId") || "";
      const room = await this.getRoom();
      if (!room || !room.members[peerId] || !(await this.peerAuthorized(room, peerId, request))) return fail("El jugador no pertenece a esta sala o su clave es incorrecta.", 403, "not_room_member");
      return json({ ok: true, room: publicRoom(room), members: Object.values(room.members).sort((a, b) => a.joinedAt - b.joinedAt).map(publicMember) });
    }

    if (path === "/api/room/bans" && request.method === "GET") {
      const room = await this.getRoom();
      const hostId = url.searchParams.get("hostId") || "";
      const hostKey = url.searchParams.get("hostKey") || "";
      if (!room || !(await this.hostAuthorized(room, { hostId, hostKey: hostKey || bearerKey(request) }, request))) return fail("Acceso de anfitrión denegado.", 403, "host_only");
      return json({ ok: true, bans: Object.values(room.bans) });
    }

    if (path === "/api/room/heartbeat" && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room || room.closed || !(await this.hostAuthorized(room, body, request))) return fail("Sala cerrada, no encontrada o clave de anfitrión incorrecta.", 403, "host_only");
      room.members[room.hostId].lastSeen = Date.now();
      await this.save(room);
      return json({ ok: true, players: Object.keys(room.members).length });
    }

    if (path === "/api/room/member-heartbeat" && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room || room.closed) return fail("La sala está cerrada porque terminó la partida del anfitrión.", 410, "room_closed");
      if (!body || !validPeer(body.peerId) || !room.members[body.peerId] || !(await this.peerAuthorized(room, body.peerId, request))) return fail("El jugador ya no pertenece a esta sala o su clave es incorrecta.", 403, "not_room_member");
      room.members[body.peerId].lastSeen = Date.now();
      await this.save(room);
      return json({ ok: true });
    }

    if (path === "/api/room/peer-status" && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room || room.closed || !(await this.hostAuthorized(room, body, request))) return fail("Acceso de anfitrión denegado o sala cerrada.", 403, "host_only");
      if (!validPeer(body.peerId) || !room.members[body.peerId]) return fail("Jugador no encontrado.", 404, "peer_not_found");
      const status = body.status === "connected" ? "connected" : "connecting";
      const old = room.members[body.peerId].status;
      room.members[body.peerId].status = status;
      room.members[body.peerId].lastSeen = Date.now();
      await this.save(room);
      if (status === "connected" && old !== "connected") {
        await this.broadcast(room, "member_joined", { peerId: body.peerId, name: room.members[body.peerId].name }, body.peerId, room.members[body.peerId].name, body.peerId);
      }
      return json({ ok: true, status });
    }

    if (path === "/api/signal/send" && request.method === "POST") {
      const body = await readJson(request);
      if (body && body.tooLarge) return fail("La solicitud es demasiado grande.", 413, "body_too_large");
      const room = await this.getRoom();
      if (!room || room.closed) return fail("La sala ya no está disponible.", 404, "room_not_found");
      if (!body || !validPeer(body.from) || !validPeer(body.to) || !room.members[body.from] || !room.members[body.to] || !(await this.peerAuthorized(room, body.from, request))) return fail("El emisor o destinatario no pertenece a esta sala o su clave es incorrecta.", 403, "not_room_member");
      const kind = clean(body.kind, "signal", 32);
      // Only the host may offer candidates; guests may only answer their own offer.
      // System events (join/leave/kick/ban/member status) are created by the Worker.
      if ((body.from === room.hostId && (kind !== "offer" || body.to === room.hostId)) ||
          (body.from !== room.hostId && (kind !== "answer" || body.to !== room.hostId)))
        return fail("Tipo de señal no permitido para este participante.", 403, "signal_role_forbidden");
      const data = body.data === undefined ? {} : body.data;
      if (JSON.stringify(data).length > 12 * 1024) return fail("La señal es demasiado grande.", 413, "signal_too_large");
      await this.enqueue(room, body.to, kind, data, body.from, room.members[body.from].name);
      await this.save(room);
      return json({ ok: true });
    }

    if (path === "/api/signal/poll" && request.method === "GET") {
      const peerId = url.searchParams.get("peerId") || "";
      const room = await this.getRoom();
      if (!room || (!room.members[peerId] && !room.revoked[peerId]) || !(await this.peerAuthorized(room, peerId, request, room.revoked[peerId]))) return fail("El jugador no pertenece a esta sala o su clave es incorrecta.", 403, "not_room_member");
      const key = "queue:" + peerId;
      const queue = (await this.state.storage.get(key)) || [];
      const now = Date.now();
      const messages = queue.filter(item => now - item.createdAt <= SIGNAL_TTL_MS);
      await this.state.storage.delete(key);
      if (room.revoked[peerId]) {
        delete room.revoked[peerId];
        await this.save(room);
      }
      return json({ ok: true, messages });
    }

    if ((path === "/api/chat/send" || path === "/api/chat/private") && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room || room.closed) return fail("La sala ya no está disponible.", 404, "room_not_found");
      if (!body || !room.members[body.peerId] || !(await this.peerAuthorized(room, body.peerId, request))) return fail("El jugador no pertenece a esta sala o su clave es incorrecta.", 403, "not_room_member");
      const message = clean(body.message, "", MAX_CHAT_LENGTH);
      if (!message) return fail("El mensaje está vacío.");
      const sender = room.members[body.peerId];
      sender.lastSeen = Date.now();
      const packet = { message, private: path === "/api/chat/private", timestamp: Date.now() };
      if (path === "/api/chat/private") {
        if (!validPeer(body.to) || !room.members[body.to] || body.to === body.peerId) return fail("Destinatario no válido.", 404, "peer_not_found");
        await this.enqueue(room, body.to, "chat", packet, body.peerId, sender.name);
      } else {
        await this.broadcast(room, "chat", packet, body.peerId, sender.name, body.peerId);
      }
      await this.save(room);
      return json({ ok: true, timestamp: packet.timestamp });
    }

    if ((path === "/api/room/kick" || path === "/api/room/ban") && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room || room.closed || !(await this.hostAuthorized(room, body, request))) return fail("La sala está cerrada o solo el anfitrión puede moderar.", 403, "host_only");
      if (!validPeer(body.peerId) || body.peerId === room.hostId || !room.members[body.peerId]) return fail("Jugador no válido o ya desconectado.", 404, "peer_not_found");
      const target = room.members[body.peerId];
      this.closePeerRelays(room, body.peerId);
      const isBan = path === "/api/room/ban";
      const reason = clean(body.reason, isBan ? "Baneado por el anfitrión" : "Expulsado por el anfitrión", 120);
      if (isBan) room.bans[body.peerId] = { peerId: body.peerId, name: target.name, at: Date.now(), reason };
      delete room.members[body.peerId];
      room.revoked[body.peerId] = { expiresAt: Date.now() + SIGNAL_TTL_MS, action: isBan ? "banned" : "kicked", keyHash: target.keyHash };
      await this.enqueue(room, body.peerId, isBan ? "banned" : "kicked", { reason, by: room.hostId }, room.hostId, room.members[room.hostId].name);
      await this.broadcast(room, "member_left", { peerId: body.peerId, name: target.name, reason: isBan ? "ban" : "kick" }, room.hostId, room.members[room.hostId].name, body.peerId);
      await this.save(room);
      return json({ ok: true, action: isBan ? "banned" : "kicked", players: Object.keys(room.members).length });
    }

    if (path === "/api/room/unban" && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room || room.closed || !(await this.hostAuthorized(room, body, request))) return fail("Acceso de anfitrión denegado o sala cerrada.", 403, "host_only");
      if (!validPeer(body.peerId)) return fail("Identificador no válido.");
      delete room.bans[body.peerId];
      await this.save(room);
      return json({ ok: true });
    }

    if (path === "/api/room/leave" && request.method === "POST") {
      const body = await readJson(request);
      const room = await this.getRoom();
      if (!room) return json({ ok: true, alreadyClosed: true });
      if (body && body.hostId === room.hostId) {
        if (!(await this.hostAuthorized(room, body, request))) return fail("Clave de anfitrión incorrecta.", 403, "host_only");
        if (room.closed) return json({ ok: true, alreadyClosed: true });
        room.closed = true;
        room.closedAt = Date.now();
        this.closeAllRelays(room);
        await this.broadcast(room, "room_closed", { reason: "El anfitrión cerró la sala." }, room.hostId, room.members[room.hostId].name, room.hostId);
        await this.save(room);
        return json({ ok: true, closed: true });
      }
      if (!body || !validPeer(body.peerId) || !room.members[body.peerId] || body.peerId === room.hostId || !(await this.peerAuthorized(room, body.peerId, request))) return fail("Jugador no válido o clave incorrecta.", 404, "peer_not_found");
      const member = room.members[body.peerId];
      this.closePeerRelays(room, body.peerId);
      delete room.members[body.peerId];
      room.revoked[body.peerId] = { expiresAt: Date.now() + SIGNAL_TTL_MS, action: "left", keyHash: member.keyHash };
      await this.broadcast(room, "member_left", { peerId: body.peerId, name: member.name }, body.peerId, member.name, body.peerId);
      await this.save(room);
      return json({ ok: true, players: Object.keys(room.members).length });
    }

    return fail("Ruta no encontrada.", 404, "not_found");
  }
}
