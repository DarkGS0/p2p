# GMODP2P Signaling Worker (normal Worker)

Este paquete reemplaza el Worker anterior de `DarkGS0/p2p` que requería `env.DB` y un binding KV.

## Archivos

- `index.js`: Worker JavaScript.
- `wrangler.toml`: configuración sin KV, Durable Objects ni otros bindings.

## Despliegue desde Cloudflare Dashboard

1. Usa el Worker existente llamado `p2p`; no hace falta crear otro.
2. En **Edit code**, reemplaza el código con el contenido de `index.js`.
3. Guarda y despliega.
4. No crees bindings KV ni Durable Objects para esta versión.
5. Comprueba `https://p2p.networkrelayserver.workers.dev/api/health`.

Si usas GitHub + Workers Builds, sube `index.js` y `wrangler.toml` a la raíz de `DarkGS0/p2p`. El proyecto no requiere `npm install`; el comando de despliegue puede ser `npx wrangler deploy`.

## Endpoints

- `GET /api/health`
- `GET /api/info`
- `POST /api/room/create`
- `GET /api/rooms`
- `POST /api/room/join`
- `POST /api/signal/send`
- `GET /api/signal/poll?token=...&peerId=...`
- `POST /api/room/heartbeat`
- `POST /api/room/leave`
- `POST /api/room/peer-leave`

## Limitación importante de esta versión

Se pidió un Worker normal, sin KV y sin Durable Objects. Por eso el estado de las salas y las señales se guarda en memoria del isolate. Cloudflare puede reciclar un isolate, ejecutar varios isolates o enviar solicitudes de jugadores a isolates distintos. En consecuencia, la lista de salas y la señalización **no son confiables entre instancias** y pueden desaparecer. Esta versión sirve para comprobar rutas/API y conectar el launcher en pruebas controladas; no debe considerarse todavía el backend de producción para partidas públicas por Internet.

Para salas fiables compartidas por todos los jugadores hace falta algún almacenamiento/coordination compartido (por ejemplo Durable Objects, KV o un servicio externo). No se ha agregado ninguno en este paquete.
