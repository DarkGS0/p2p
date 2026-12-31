# GMODP2P Signaling Worker 1.0.1

Worker `p2p` con un Durable Object SQLite por sala. No requiere KV ni D1.

- Sala cerrada explícitamente cuando el anfitrión deja la partida.
- Lease de heartbeat del anfitrión: 45 segundos; al vencer, la primera consulta de un participante cierra la sala y encola `room_closed` para los invitados.
- Las salas cerradas rechazan nuevos joins, chat, señales y moderación.
- El Worker solo coordina; no retransmite paquetes de Garry's Mod.

Sube estos archivos a la raíz de `DarkGS0/p2p`: `index.js`, `wrangler.toml`, `package.json`, `worker.test.mjs`.

Workers Builds: `npm install` y `npx wrangler deploy`. El nombre Wrangler es `p2p`.

Pruebas locales: `npm test`. La persistencia real SQLite debe verificarse tras el despliegue en Cloudflare.
