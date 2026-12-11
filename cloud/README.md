# Khaoyu Note live relay

A tiny zero-dependency Node server that lets friends edit the same board live from anywhere:
presence cursors and board snapshots are relayed between everyone viewing the same board.

It is in-memory only. Restarting it forgets boards (clients re-share on their next save) and
signs sessions out. For anything beyond friends-and-family use, put it behind your own auth
(RELAY_TOKEN or Google sign-in below).

## Run it anywhere

Start command (everywhere): `node cloud/relay.mjs`

### Hugging Face Spaces (free, no card)

1. Sign up at huggingface.co with GitHub.
2. New Space → SDK: **Docker** → template: Blank.
3. In the Space files, upload `cloud/relay.mjs` (name it `relay.mjs` at the Space root) and
   `cloud/Dockerfile` (name it `Dockerfile` at the Space root).
4. Wait for the build to finish. Your relay URL looks like
   `https://your-name-your-space.hf.space`.

The free CPU Space sleeps after inactivity and wakes on the first visit. RAM is limited, which
is plenty for presence and board snapshots for a few friends.

### Render (free instance needs a payment method on file)

1. Push this repo to GitHub (already done for your fork).
2. render.com → New → Web Service → connect the repo.
3. Runtime: Node. Build command: leave empty (or `true`). Start command: `node cloud/relay.mjs`.
4. Deploy. Your relay URL looks like `https://khaoyu-relay.onrender.com`.

Railway and Fly.io work the same way (start command `node cloud/relay.mjs`).

### Configure the app

In Khaoyu Note: **Settings → Account → Live sync server URL** → paste the relay URL.
Then use the **Share** button as usual; friends open the board link in a browser and see the
same live board, cursors included. A free Render service sleeps when idle; the first data after
a sleep takes ~30s while it wakes.

## Environment variables

| Var | Purpose |
| --- | --- |
| `PORT` | Port to listen on (hosts set this for you) |
| `RELAY_TOKEN` | Shared secret. When set, clients must send it (Account page has no field for this yet — use Google sign-in or leave unset and rely on the unguessable board links) |
| `GOOGLE_CLIENT_ID` | Enables "Sign in with Google" in the app |

## Google sign-in (optional)

1. Google Cloud Console → create/select a project → APIs & Services → Credentials.
2. Create an **OAuth client ID** (Web application).
3. Authorized JavaScript origins: add your relay URL and `http://localhost:1430`.
4. Set `GOOGLE_CLIENT_ID` in the relay's environment and redeploy.
5. In the app: Settings → Account → set the relay URL → **Sign in with Google**.

Sessions are in-memory tokens issued after Google verifies the ID token on the relay.
