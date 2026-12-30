/*
 * GMODP2P Signaling Worker - normal Worker, no KV, no Durable Objects.
 *
 * IMPORTANT:
 * State is kept only in this Worker isolate's memory. Cloudflare can start
 * another isolate, recycle this one, or route requests to another location.
 * Therefore this build is for API/UI testing only, not reliable public rooms.
 */

const ROOM_TTL_MS = 3 * 60 * 1000;
const SIGNAL_TTL_MS = 90 * 1000;
const MAX_ROOMS_PER_ISOLATE = 500;
const MAX_SIGNALS_PER_PEER = 64;
const MAX_BODY_BYTES = 16 * 1024;
const TOKEN_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;

// Volatile in-memory state: deliberately no env.DB / KV / Durable Objects.
const rooms = new Map();
const signalQueues = new Map();

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Access-Control-Max-Age": "86400",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" }
  });
}

function error(message, status = 400, code = "bad_request") {
  return json({ ok: false, error: message, code }, status);
}

async function readJson(request) {
  const length = Number(request.headers.get("content-length") || 0);
  if (length > MAX_BODY_BYTES) return { tooLarge: true };
  const raw = await request.text();
  if (raw.length > MAX_BODY_BYTES) return { tooLarge: true };
  try { return JSON.parse(raw); } catch { return null; }
}

function cleanText(value, fallback, maxLength) {
  if (typeof value !== "string") return fallback;
  const result = value.trim().replace(/[\u0000-\u001f\u007f]/g, "");
  return (result || fallback).slice(0, maxLength);
}

function validToken(value) {
  return typeof value === "string" && TOKEN_RE.test(value);
}

function validPeerId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value);
}

function clampNumber(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}

function queueKey(token, peerId) {
  return `${token}:${peerId}`;
}

function cleanup() {
  const now = Date.now();
  for (const [token, room] of rooms) {
    if (now - room.updatedAt > ROOM_TTL_MS) {
      rooms.delete(token);
      for (const memberId of room.members) signalQueues.delete(queueKey(token, memberId));
    }
  }
  for (const [key, queue] of signalQueues) {
    const fresh = queue.filter(item => now - item.createdAt <= SIGNAL_TTL_MS);
    if (fresh.length) signalQueues.set(key, fresh);
    else signalQueues.delete(key);
  }
}

function getRoom(token) {
  if (!validToken(token)) return null;
  const room = rooms.get(token);
  if (!room) return null;
  if (Date.now() - room.updatedAt > ROOM_TTL_MS) {
    rooms.delete(token);
    return null;
  }
  return room;
}

function publicRoom(room) {
  return {
    token: room.token,
    hostId: room.hostId,
    name: room.name,
    map: room.map,
    maxPlayers: room.maxPlayers,
    players: room.members.size,
    port: room.port,
    createdAt: room.createdAt,
    updatedAt: room.updatedAt
  };
}

function enqueueSignal(token, from, to, kind, data) {
  const key = queueKey(token, to);
  const queue = signalQueues.get(key) || [];
  if (queue.length >= MAX_SIGNALS_PER_PEER) queue.shift();
  queue.push({
    id: crypto.randomUUID(),
    from,
    to,
    kind,
    data,
    createdAt: Date.now()
  });
  signalQueues.set(key, queue);
}

export default {
  async fetch(request) {
    cleanup();

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && (path === "/" || path === "/api/health")) {
      return json({
        ok: true,
        service: "GMODP2P Signaling",
        version: "0.2.0",
        mode: "normal-worker-memory",
        storage: "none",
        persistent: false,
        note: "Estado temporal de prueba; no garantiza que todas las instancias compartan las salas."
      });
    }

    if (request.method === "GET" && path === "/api/info") {
      return json({
        ok: true,
        service: "GMODP2P Signaling",
        version: "0.2.0",
        endpoints: [
          "POST /api/room/create",
          "GET /api/rooms",
          "POST /api/room/join",
          "POST /api/signal/send",
          "GET /api/signal/poll?token=...&peerId=...",
          "POST /api/room/heartbeat",
          "POST /api/room/leave"
        ],
        storage: "volatile-isolate-memory",
        persistent: false
      });
    }

    if (request.method === "POST" && path === "/api/room/create") {
      const body = await readJson(request);
      if (body && body.tooLarge) return error("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeerId(body.hostId) ||
          typeof body.name !== "string" || typeof body.map !== "string") {
        return error("Datos de sala no válidos. Revisa token, hostId, name y map.");
      }
      if (rooms.has(body.token)) return error("Ese token ya está en uso.", 409, "room_exists");
      if (rooms.size >= MAX_ROOMS_PER_ISOLATE) return error("Este Worker alcanzó el límite temporal de salas.", 503, "capacity_reached");

      const now = Date.now();
      const room = {
        token: body.token,
        hostId: body.hostId,
        name: cleanText(body.name, "Partida de Garry's Mod", 32),
        map: cleanText(body.map, " desconocido ".trim(), 80),
        maxPlayers: clampNumber(body.maxPlayers, 8, 2, 16),
        port: clampNumber(body.port, 27015, 1, 65535),
        members: new Set([body.hostId]),
        createdAt: now,
        updatedAt: now
      };
      rooms.set(room.token, room);
      return json({ ok: true, room: publicRoom(room) }, 201);
    }

    if (request.method === "GET" && path === "/api/rooms") {
      const list = Array.from(rooms.values())
        .filter(room => Date.now() - room.updatedAt <= ROOM_TTL_MS)
        .map(publicRoom)
        .sort((a, b) => b.updatedAt - a.updatedAt);
      return json({ ok: true, rooms: list });
    }

    if (request.method === "POST" && path === "/api/room/join") {
      const body = await readJson(request);
      if (body && body.tooLarge) return error("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeerId(body.peerId)) {
        return error("Token o identificador de jugador no válido.");
      }
      const room = getRoom(body.token);
      if (!room) return error("La sala no existe o ya expiró.", 404, "room_not_found");
      if (room.members.has(body.peerId)) return error("Ese jugador ya está dentro de la sala.", 409, "already_joined");
      if (room.members.size >= room.maxPlayers) return error("La sala está llena.", 409, "room_full");

      room.members.add(body.peerId);
      room.updatedAt = Date.now();
      enqueueSignal(body.token, body.peerId, room.hostId, "join", {
        name: cleanText(body.name, "Jugador", 32)
      });
      return json({ ok: true, hostId: room.hostId, room: publicRoom(room) });
    }

    if (request.method === "POST" && path === "/api/signal/send") {
      const body = await readJson(request);
      if (body && body.tooLarge) return error("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeerId(body.from) ||
          !validPeerId(body.to) || typeof body.kind !== "string") {
        return error("Señal no válida.");
      }
      const room = getRoom(body.token);
      if (!room) return error("La sala ya no está disponible.", 404, "room_not_found");
      if (!room.members.has(body.from) || !room.members.has(body.to)) {
        return error("El emisor o destinatario no pertenece a esta sala.", 403, "not_room_member");
      }
      const kind = cleanText(body.kind, "signal", 32);
      const data = body.data === undefined ? {} : body.data;
      if (JSON.stringify(data).length > 10 * 1024) return error("El contenido de la señal es demasiado grande.", 413, "signal_too_large");
      enqueueSignal(body.token, body.from, body.to, kind, data);
      return json({ ok: true });
    }

    if (request.method === "GET" && path === "/api/signal/poll") {
      const token = url.searchParams.get("token") || "";
      const peerId = url.searchParams.get("peerId") || "";
      if (!validToken(token) || !validPeerId(peerId)) return error("Parámetros no válidos.");
      const room = getRoom(token);
      if (!room) return error("La sala ya no está disponible.", 404, "room_not_found");
      if (!room.members.has(peerId)) return error("El jugador no pertenece a esta sala.", 403, "not_room_member");

      const key = queueKey(token, peerId);
      const queue = signalQueues.get(key) || [];
      const now = Date.now();
      const messages = queue.filter(item => now - item.createdAt <= SIGNAL_TTL_MS);
      signalQueues.delete(key);
      return json({ ok: true, messages });
    }

    if (request.method === "POST" && path === "/api/room/heartbeat") {
      const body = await readJson(request);
      if (body && body.tooLarge) return error("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeerId(body.hostId)) return error("Datos de sala no válidos.");
      const room = getRoom(body.token);
      if (!room || room.hostId !== body.hostId) return error("Sala no encontrada o anfitrión incorrecto.", 404, "room_not_found");
      room.updatedAt = Date.now();
      return json({ ok: true, players: room.members.size });
    }

    if (request.method === "POST" && path === "/api/room/leave") {
      const body = await readJson(request);
      if (body && body.tooLarge) return error("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeerId(body.hostId)) return error("Datos de sala no válidos.");
      const room = getRoom(body.token);
      if (room && room.hostId === body.hostId) {
        rooms.delete(body.token);
        for (const memberId of room.members) signalQueues.delete(queueKey(body.token, memberId));
      }
      return json({ ok: true });
    }

    if (request.method === "POST" && path === "/api/room/peer-leave") {
      const body = await readJson(request);
      if (body && body.tooLarge) return error("La solicitud es demasiado grande.", 413, "body_too_large");
      if (!body || !validToken(body.token) || !validPeerId(body.peerId)) return error("Datos de jugador no válidos.");
      const room = getRoom(body.token);
      if (!room) return error("Sala no encontrada.", 404, "room_not_found");
      if (body.peerId === room.hostId) return error("El anfitrión debe cerrar la sala.", 400, "host_must_close");
      room.members.delete(body.peerId);
      room.updatedAt = Date.now();
      signalQueues.delete(queueKey(body.token, body.peerId));
      enqueueSignal(body.token, body.peerId, room.hostId, "leave", {});
      return json({ ok: true, players: room.members.size });
    }

    return error("Ruta no encontrada.", 404, "not_found");
  }
};
