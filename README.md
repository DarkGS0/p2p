# GMODP2P Signaling Worker 1.1.2

Cloudflare Worker with one Durable Object per room. The Worker handles room creation/join, authorization, room rename, moderation, signaling, heartbeats, and the encrypted binary WebSocket fallback relay. UDP remains the primary game transport.

## No extra room password

There is no additional room-password field, password prompt, PBKDF2 room-password gate, or password lockout. Admission uses the unguessable invitation token and per-member/host bearer credentials.

## Security controls

- Edge rate limits: room create 10/minute/IP, room join 30/minute/IP, relay WebSocket upgrades 40/minute/IP.
- Durable Object join-attempt guard: 20 requests/minute/source IP per room; the IP is SHA-256 hashed before persistence.
- Streamed JSON body limit: 32 KiB.
- Existing authenticated WebSocket role checks, binary frame size limit, and per-socket packet/byte rate caps.
- Host-only room rename, kick, ban, unban, and close.

## Deploy

Run `npm test`, then `npx wrangler deploy`. The `wrangler.toml` file declares three Workers Rate Limiting bindings. The namespace IDs must be unique within the Cloudflare account. No Durable Object migration is needed.
