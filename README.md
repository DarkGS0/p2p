# GP2P Worker 1.1.0 - Cloudflare deployment

This folder contains the updated Worker required by GP2P Alpha 1.2.0.

Replace the corresponding files in the Cloudflare Worker repository `DarkGS0/p2p` with these files, then run:

```sh
npm install
npm test
npx wrangler deploy
```

After deployment, `/api/health` must report `version: 1.1.0` and `gameTrafficRelayed: true`.

UDP remains the preferred path. The authenticated binary WSS relay is used only as fallback. Game packets are encrypted end-to-end by GP2P; the Worker forwards opaque encrypted bytes.
