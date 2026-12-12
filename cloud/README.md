# Khaoyu Note live relay

A tiny zero-dependency Node server that lets friends edit the same board live from anywhere:
presence cursors and board snapshots are relayed between everyone viewing the same board.

Board snapshots persist to disk (`RELAY_DATA_FILE`, default `cloud/relay-data.json`) and reload
on startup, so a relay restart keeps shared boards. Presence and sessions stay in memory.

**Chat:** The relay also relays board chat messages and persists recent chat (last 50 per board)
to the same data file.

## Run it anywhere

### Easiest: Host LAN from inside the app (desktop)

1. On the host PC, open Khaoyu → **Settings → Account → "Host LAN"**. This starts the bundled
   relay via Node.js on this PC and fills in your `http://<lan-ip>:8787` address.
2. Friends on the same Wi-Fi/LAN: install Khaoyu, paste that address into **Live sync server
   URL**, click **Join** / **Test connection**, then open the Share board link in the app.

Note: Host LAN needs Node.js LTS installed on the host PC; without it, use the script/Tailscale
path below. No cloud account or card needed on LAN.

### Tailscale (friends anywhere, free)

Run the relay on any PC in your Tailscale network — a spare laptop, a home PC, a friend's
machine — and expose it only to your tailnet. The relay PC must stay on, but it can be any spare
PC, not necessarily yours: friends keep editing while you are offline as long as that PC stays on.

1. Install [Tailscale](https://tailscale.com/download) on the relay PC and on each friend's PC,
   signed in to the same tailnet. Invite friends in the Tailscale admin console
   (Users → Invite).
2. On the relay PC, from this repo:

   - Windows: `cloud\start-tailscale.ps1`
   - macOS/Linux: `bash cloud/start-tailscale.sh`

   The script starts the relay (port 8787), runs `tailscale serve --bg 8787`, and prints your
   `https://machine.tailnet.ts.net` address. Or run the two commands yourself:

   ```bash
   node cloud/relay.mjs
   tailscale serve --bg 8787
   ```

3. In Khaoyu Note on the relay PC **and each friend's app**: **Settings → Account → Live sync
   server URL** → paste the printed `https://…ts.net` address everywhere.
4. Use the **Share** button as usual. Friends open the board link in the app and edit live,
   cursors included — from anywhere, even while you are offline.

`npm run relay` is a shortcut for `node cloud/relay.mjs`.

## Other hosts (same start command)

- **Render**: New Web Service from this repo, start command `node cloud/relay.mjs`
  (free instance needs a payment method on file; it also sleeps when idle).
- **Railway / Fly.io / any Node host**: start command `node cloud/relay.mjs`.

### Configure the app

In Khaoyu Note: **Settings → Account → Live sync server URL** → paste the relay URL.
Then use the **Share** button as usual; friends install/open Khaoyu Note and open the board
link in the app (not just the browser) to see the same live board, cursors included.

## Environment variables

| Var | Purpose |
| --- | --- |
| `PORT` | Port to listen on (hosts set this for you; default 8787) |
| `RELAY_DATA_FILE` | Where board snapshots persist on disk (default `relay-data.json` next to the relay; persists snapshots across restarts) |
| `RELAY_TOKEN` | Shared secret. When set, clients must send it (Account page has no field for this yet — use Google sign-in or leave unset and rely on the unguessable board links) |
| `GOOGLE_CLIENT_ID` | Enables "Sign in with Google" in the app |

## Google sign-in (optional)

1. Google Cloud Console → create/select a project → APIs & Services → Credentials.
2. Create an **OAuth client ID** (Web application).
3. Authorized JavaScript origins: add your relay URL and `http://localhost:1430`.
4. Set `GOOGLE_CLIENT_ID` in the relay's environment and redeploy/restart.
5. In the app: Settings → Account → set the relay URL → **Sign in with Google**.

Sessions are in-memory tokens issued after Google verifies the ID token on the relay.
