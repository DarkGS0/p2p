const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
  "Cache-Control": "no-store"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" }
  });
}

async function readJson(request) {
  try { return await request.json(); } catch { return null; }
}

function validToken(token) {
  return typeof token === "string" && /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(token);
}

function keyForRoom(token) { return `room:${token}`; }
function keyForSignals(token, peerId) { return `signal:${token}:${peerId}:`; }

async function readRoom(env, token) {
  if (!validToken(token)) return null;
  const raw = await env.DB.get(keyForRoom(token));
  if (!raw) return null;
  try {
    const room = JSON.parse(raw);
    if (Date.now() - room.updatedAt > 180000) return null;
    return room;
  } catch { return null; }
}

async function sendSignal(env, token, from, to, kind, data) {
  const id = crypto.randomUUID();
  const message = { id, from, to, kind, data, createdAt: Date.now() };
  await env.DB.put(keyForSignals(token, to) + id, JSON.stringify(message), { expirationTtl: 90 });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "GET" && path === "/api/health") {
      return json({ ok: true, service: "GMODP2P signaling", version: "0.1" });
    }

    if (request.method === "POST" && path === "/api/room/create") {
      const body = await readJson(request);
      if (!body || !validToken(body.token) || !body.hostId || !body.name || !body.map) return json({ ok: false, error: "Datos de sala no válidos." }, 400);
      const existing = await readRoom(env, body.token);
      if (existing) return json({ ok: false, error: "Ese token ya está en uso." }, 409);
      const room = {
        token: body.token,
        hostId: String(body.hostId),
        name: String(body.name).slice(0, 32),
        map: String(body.map).slice(0, 80),
        maxPlayers: Math.max(2, Math.min(16, Number(body.maxPlayers) || 8)),
        players: 1,
        port: Math.max(1, Math.min(65535, Number(body.port) || 27015)),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      await env.DB.put(keyForRoom(room.token), JSON.stringify(room), { expirationTtl: 180 });
      return json({ ok: true, room });
    }

    if (request.method === "GET" && path === "/api/rooms") {
      const listed = await env.DB.list({ prefix: "room:", limit: 100 });
      const rooms = [];
      for (const item of listed.keys) {
        const raw = await env.DB.get(item.name);
        if (!raw) continue;
        try {
          const room = JSON.parse(raw);
          if (Date.now() - room.updatedAt <= 180000) rooms.push(room);
        } catch { }
      }
      return json({ ok: true, rooms });
    }

    if (request.method === "POST" && path === "/api/room/join") {
      const body = await readJson(request);
      if (!body || !validToken(body.token) || !body.peerId) return json({ ok: false, error: "Token o jugador no válido." }, 400);
      const room = await readRoom(env, body.token);
      if (!room) return json({ ok: false, error: "La sala no existe o está desconectada." }, 404);
      if (room.hostId === String(body.peerId)) return json({ ok: false, error: "No puedes unirte a tu propia sala." }, 400);
      await sendSignal(env, body.token, String(body.peerId), room.hostId, "join", { name: String(body.name || "Jugador").slice(0, 32) });
      return json({ ok: true, hostId: room.hostId, room });
    }

    if (request.method === "POST" && path === "/api/signal/send") {
      const body = await readJson(request);
      if (!body || !validToken(body.token) || !body.from || !body.to || !body.kind) return json({ ok: false, error: "Señal no válida." }, 400);
      const room = await readRoom(env, body.token);
      if (!room) return json({ ok: false, error: "La sala ya no está disponible." }, 404);
      await sendSignal(env, body.token, String(body.from), String(body.to), String(body.kind), body.data || {});
      return json({ ok: true });
    }

    if (request.method === "GET" && path === "/api/signal/poll") {
      const token = url.searchParams.get("token") || "";
      const peerId = url.searchParams.get("peerId") || "";
      if (!validToken(token) || !peerId) return json({ ok: false, error: "Parámetros no válidos." }, 400);
      const prefix = keyForSignals(token, peerId);
      const listed = await env.DB.list({ prefix, limit: 100 });
      const messages = [];
      for (const item of listed.keys) {
        const raw = await env.DB.get(item.name);
        if (!raw) continue;
        try { messages.push(JSON.parse(raw)); } catch { }
        await env.DB.delete(item.name);
      }
      return json({ ok: true, messages });
    }

    if (request.method === "POST" && path === "/api/room/heartbeat") {
      const body = await readJson(request);
      if (!body || !validToken(body.token) || !body.hostId) return json({ ok: false, error: "Datos no válidos." }, 400);
      const room = await readRoom(env, body.token);
      if (!room || room.hostId !== String(body.hostId)) return json({ ok: false, error: "Sala no encontrada." }, 404);
      room.players = Math.max(1, Math.min(room.maxPlayers, Number(body.players) || 1));
      room.updatedAt = Date.now();
      await env.DB.put(keyForRoom(room.token), JSON.stringify(room), { expirationTtl: 180 });
      return json({ ok: true });
    }

    if (request.method === "POST" && path === "/api/room/leave") {
      const body = await readJson(request);
      if (!body || !validToken(body.token) || !body.hostId) return json({ ok: false, error: "Datos no válidos." }, 400);
      const room = await readRoom(env, body.token);
      if (room && room.hostId === String(body.hostId)) {
        await env.DB.delete(keyForRoom(body.token));
        const listed = await env.DB.list({ prefix: `signal:${body.token}:`, limit: 1000 });
        for (const item of listed.keys) await env.DB.delete(item.name);
      }
      return json({ ok: true });
    }

    return json({ ok: false, error: "Ruta no encontrada." }, 404);
  }
};
