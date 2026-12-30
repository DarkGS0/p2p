Archivos para la raíz del repositorio GitHub `DarkGS0/p2p`.

1. Copia todos los archivos de esta carpeta a la raíz del repo (sobrescribe `index.js` y `wrangler.toml`).
2. Cloudflare Workers Builds: build command `npm install`.
3. Deploy command `npx wrangler deploy`.
4. Conserva el nombre del Worker `p2p`.
5. Al terminar, `/api/health` debe mostrar `persistent: true`.

El binding `ROOMS` está declarado en wrangler.toml. No crees KV ni D1 manualmente; el Worker usa un Durable Object con SQLite para persistir salas. El tráfico del juego no se retransmite por Cloudflare.
