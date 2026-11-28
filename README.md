# Remote Localhost

Reach services running on **this PC's** `localhost` from an **Android phone running Termux**.
The phone listens on `127.0.0.1:1101`, `1102`, `1103`, … and every connection is relayed over a
single authenticated TCP tunnel back to a port on the PC.

```
Android app ──► 127.0.0.1:1101 ──┐
Android app ──► 127.0.0.1:1102 ──┼─► Termux client ──► tunnel  P C :8788 ──► 127.0.0.1:3000
Android app ──► 127.0.0.1:1103 ──┘                    (one connection, many channels)
```

Why this shape: Android refuses to open listening sockets on public interfaces for unprivileged
apps, but `127.0.0.1` is fair game — so the phone keeps its loopback ports and the PC does the
dialling. That also means the phone never needs the target service to be exposed on the LAN.
The one other Android rule: ports below `1024` are privileged, so a phone-side port must be
`1024` or higher (`1001` fails with `[Errno 13] Permission denied`).

The same tunnel can travel two ways, and the client picks automatically from what you give it:

| Transport | Phone command | Needs |
| --- | --- | --- |
| TCP (default) | `rlh` | same Wi-Fi, port 8788 reachable |
| WebSocket | `rlh --url "wss://host/tunnel?token=…"` | only HTTPS; works on mobile data — see [Cloudflare](#reach-it-from-another-network-wss) |

The project ships as two repositories:

| Repository | Contents | Who needs it |
| --- | --- | --- |
| [`remote-localhost`](https://github.com/chern744/remote-localhost) | host server, dashboard, firewall helper, installer, client source | the PC |
| [`remote-localhost-termux`](https://github.com/chern744/remote-localhost-termux) | `client.py`, `install.sh` — nothing else | the phone (clone it directly in Termux) |

## Requirements

- **PC:** Node.js 18+ (`node --version`)
- **Phone:** Termux (F-Droid or GitHub build) with Python 3 — `pkg install python`
- PC and phone on the same Wi-Fi / LAN — or [Cloudflare](#reach-it-from-another-network-wss)
  (optional `cloudflared.exe`) when they are not

## Quick start

**1. Start the controller on the PC**

```bat
start-server.cmd
```

or

```bash
npm start
```

The first run creates `config.json` with a random token and routes `1101 → 1101`, `1102 → 1102`,
`1103 → 1103` on `127.0.0.1`, then prints something like:

```
  Dashboard  http://192.168.1.105:8787/
  Tunnel     192.168.1.105:8788
  Token      82e1de74fed2b41d1446afb536e991bd
```

**2. Allow the two ports through the firewall** (PowerShell as Administrator, once)

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\windows-firewall.ps1
```

Windows classifies most Wi-Fi as *Public*, and rules scoped to Private/Domain do nothing there.
Check first, then pick one fix:

```powershell
.\scripts\windows-firewall.ps1 -Status          # no changes, no admin needed
.\scripts\windows-firewall.ps1 -IncludePublic   # allow the local subnet on Public Wi-Fi
.\scripts\windows-firewall.ps1 -SetPrivate      # or mark this Wi-Fi as Private instead
```

**3. Install the client on the phone** — copy the one-liner from the dashboard's
*Connect from Termux* panel, or run:

```bash
curl -fsSL "http://192.168.1.105:8787/install.sh?token=<token>" | bash
```

It installs `rlh` in `$PREFIX/bin`, downloads `client.py`, and saves the host/token in
`~/.config/rlh/config.json`. Add `... | bash -s -- --boot` to also create a Termux:Boot
autostart script (requires the Termux:Boot app).

Prefer a plain clone? The phone-only repository works on its own:

```bash
pkg install python git
git clone https://github.com/chern744/remote-localhost-termux
cd remote-localhost-termux
bash install.sh --host 192.168.1.105 --token <token>
```

The installer copies the local `client.py` when it finds one, so nothing is downloaded from the PC
except when you run it standalone.

**4. Run it**

```bash
rlh          # or: rlh --check  to test the connection and exit
```

Expected output:

```
[16:18:44] connected to 127.0.0.1:8788 (LAPTOP, win32)
[16:18:44] listening  127.0.0.1:1101  ->  127.0.0.1:1101
[16:18:44] listening  127.0.0.1:1102  ->  127.0.0.1:1102
[16:18:44] listening  127.0.0.1:1103  ->  127.0.0.1:1103
```

Now, **on the phone**, any app can hit `http://127.0.0.1:1101/` and reach the PC's localhost:1101.

## Reach it from another network (WSS)

The TCP tunnel needs the phone and the PC on the same network — no mobile data, no client-isolated
guest Wi-Fi, no CGNAT. In those cases put the server behind Cloudflare: the same tunnel frames then
travel inside a WebSocket over HTTPS on port 443, which every network allows.

**1. Get `cloudflared.exe`** from
[the releases page](https://github.com/cloudflare/cloudflared/releases/latest) and drop it next to
`start-server.cmd`.

**2. Start the tunnel** in a second window (keep it running with the server):

```bat
start-cloudflare.cmd
```

It prints the public hostname and the exact phone command:

```
  Public URL   https://hopes-mothers-metals-means.trycloudflare.com

  On the phone (works on mobile data, no LAN needed):
    rlh --url "wss://hopes-mothers-metals-means.trycloudflare.com/tunnel?token=…"
```

**3. Point the phone at it.** Run the command above, or install through the tunnel so the URL is
saved in `~/.config/rlh/config.json` (the installer then uses the WSS URL instead of host/port):

```bash
curl -fsSL "https://<tunnel-host>/install.sh?token=<token>" | bash
rlh --check
```

The dashboard shows the same command under *Through Cloudflare* while the tunnel is up, and
`node scripts/cloudflare.js --help` lists the launcher options (`--port`, `--binary`).

The launcher dials `http://127.0.0.1:<httpPort>`, not `localhost`: on Windows `localhost` resolves
to `::1` first, and the server listens on IPv4 only, so cloudflared would log
`dial tcp [::1]:8787: connectex: … actively refused` while the server was up and healthy.

Notes:

- Quick tunnels need no account, but the hostname is random, changes on every restart, and has no
  uptime guarantee. For a stable address, create a named tunnel with your own domain pointing at
  `http://localhost:8787` — the WSS path (`/tunnel`) is identical.
- The token still gates the tunnel and the API, but the dashboard page itself is public to anyone
  who knows the hostname. Put [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/applications/)
  in front of it if that matters.
- Everything is proxied through Cloudflare's edge twice, so throughput is upload-bandwidth bound
  (a 5 MB transfer measured ~575 KB/s on a home connection) and latency is a round trip away.
  The client's 15 s heartbeat keeps the WebSocket alive; it reconnects on its own after a drop.
- `ws://` works on the LAN as well — `rlh --url "ws://192.168.1.105:8787/tunnel?token=…"` — handy
  when 8788 is blocked but the dashboard port is not.

## Routes

A route is `android port → host:port on the PC`. Manage them in the dashboard
(`http://<pc-lan-ip>:8787/`, unlock with the token):

- **Expose** next to any port detected on the PC — picks the next free Android port.
- **Add mirror 1101–1110** — one route per port, so `1101`…`1110` behave exactly like the PC.
- Edit/remove any row; changes are pushed to connected phones instantly, no restart.

The Android port must be `1024` or higher: below that Android returns
`[Errno 13] Permission denied` to any app without root, and the dashboard marks such a row red.

Phones get the table from the server, so the PC stays the source of truth. `--route` on the
client overrides it when you want a one-off mapping.

## Termux client

```
rlh [options]

  --host <host>            server host or IP (from config)
  --url <ws-url>           WebSocket tunnel instead of host/port, e.g.
                           "wss://host/tunnel?token=…" (Cloudflare, any HTTPS proxy)
  --port <port>            tunnel port, default 8788
  --token <token>          auth token (from config)
  --config <file>          default ~/.config/rlh/config.json
  --bind <addr>            local bind address, default 127.0.0.1
  --name <name>            name shown in the dashboard
  --route 1101=3000        local mapping ANDROID=TARGET[@HOST]; repeatable,
  --route 1102=3000@10.0.0.5   overrides the server route table (ANDROID ≥ 1024)
  --check                  test the connection and exit
  --no-reconnect           exit when the tunnel drops
  -v, --verbose            log every relayed connection
  -h, --help / --version
```

Useful Termux habits: run `termux-wake-lock` before `rlh` so Android does not freeze the
process, and `--boot` for autostart after a reboot.

## Host server

```
node server/index.js [--config <file>] [--http-port 8787] [--tunnel-port 8788]
                     [--bind 0.0.0.0] [--open] [-h] [-v]
```

`config.json` (created on first run, `0600`, git-ignored):

```json
{
  "token": "82e1de74fed2b41d1446afb536e991bd",
  "httpPort": 8787,
  "tunnelPort": 8788,
  "bind": "0.0.0.0",
  "routes": [
    { "android": 1101, "host": "127.0.0.1", "target": 1101, "name": "localhost:1101" }
  ]
}
```

Three listeners: the dashboard on `httpPort`, the raw TCP tunnel on `tunnelPort`, and a WebSocket
endpoint on `httpPort` at `/tunnel` (HTTP `Upgrade`), so a proxy such as Cloudflare or nginx can
forward the tunnel over TLS. Frame handling lives in `server/ws.js` — no dependencies.

HTTP API (all under `/api`, send `x-auth-token: <token>` or `?token=<token>`):

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/status` | server info, routes, connected phones, listener state |
| GET | `/api/ports` | TCP ports listening on the PC, with process names |
| GET | `/api/events` | recent activity log |
| POST | `/api/routes` | add `{android, host, target, name}` |
| POST | `/api/routes/auto` | add a route on the next free Android port |
| POST | `/api/routes/mirror` | add `{from, to}` mirror routes |
| PATCH/DELETE | `/api/routes/:android` | edit or remove a route |
| POST | `/api/events/clear` | clear the log |
| POST | `/api/clients/:id/disconnect` | drop a phone (it reconnects) |

## Security

- Every tunnel and API request needs the token; comparisons are constant-time and the token is
  regenerated only if you delete `config.json`.
- The tunnel is a raw TCP relay, so **whatever the route points at is reachable by anyone
  holding the token**. Keep routes pointed at `127.0.0.1`, and treat the token like a password.
- Bind is `0.0.0.0` by default (that is what makes the phone able to connect). Use
  `--bind 127.0.0.1` when you only want a locally running client.
- Prefer a trusted network. The firewall script opens Private/Domain profiles for any source, and
  the Public profile only for `LocalSubnet` (or one address via `-PublicRemoteAddress`). On
  hostile Wi-Fi, put the PC behind a VPN or SSH tunnel instead.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| Dashboard loads but phone says `cannot connect` | run `.\scripts\windows-firewall.ps1 -Status`; if the Wi-Fi is Public, add `-IncludePublic`. Also make sure the router does not isolate wireless clients |
| Phone cannot connect at all, server console shows nothing | the server is not running (its window was closed) — check `netstat -ano \| findstr :8788`, restart `start-server.cmd` |
| Phone's IP is on another subnet than the PC | the firewall rule only covers `LocalSubnet`; pass the phone's address, e.g. `-IncludePublic -PublicRemoteAddress 10.0.0.23` |
| `connection rejected: invalid token` | token in `~/.config/rlh/config.json` is stale — re-run the installer |
| `cannot listen on 127.0.0.1:1001` | another app on the phone owns that port; pick a different Android port |
| `cannot listen on …: [Errno 13] Permission denied` | the Android port is below `1024`, which Android reserves for root — move the route to `1101` or higher in the dashboard (rows below 1024 are marked red) |
| Phone shows `listening`, but the request fails instantly | nothing is listening on the PC target port — check the route's target |
| `EADDRINUSE` on the PC at startup | change `httpPort`/`tunnelPort` in `config.json` |
| Tunnel drops when the screen sleeps | run `termux-wake-lock`, and allow Termux to run in the background |
| `cannot connect: [Errno 7] No address associated with hostname` | the host string has a stray `:port` or trailing `:` (often from pasting `ip:8787`); pass just the IP — `--host 192.168.1.105 --port 8788`. Current clients strip `http://`, `host:port` and a trailing `:` themselves |
| `connection rejected: the server rejected the WebSocket upgrade` | wrong token, or the proxy does not forward `/tunnel`; check that the URL still matches the running quick tunnel |
| `cloudflared.exe is missing` from `start-cloudflare.cmd` | download it from the releases page next to `start-server.cmd`, or point at it: `node scripts\cloudflare.js --binary "C:\tools\cloudflared.exe"` |
| cloudflared logs `Unable to reach the origin service … dial tcp [::1]:8787` | either the server window is closed, or the launcher predates the `127.0.0.1` origin fix — restart `start-cloudflare.cmd` so it dials IPv4 instead of `localhost` |
| Dashboard shows a `Public:` URL but the phone still fails | the quick tunnel restarted and the hostname changed — copy the fresh `rlh --url …` from the dashboard, or reinstall over the new URL |
| WSS drops after a while, then reconnects | quick tunnels and home routers drop idle paths and the PC may sleep; keep both console windows open and disable sleep. The client retries on its own |

## Verify without a phone

The Termux client runs fine on the PC against a throwaway loopback alias:

```bash
node -e "require('http').createServer((q,s)=>s.end('hello\n')).listen(1101,'127.0.0.1')"
node server/index.js
python termux/client.py --host 127.0.0.1 --port 8788 --token <token> --bind 127.0.0.2
curl http://127.0.0.2:1101/    # -> hello
```

`--bind 127.0.0.2` stands in for "the phone's loopback", so the fake service on the PC keeps
`127.0.0.1:1101` to itself.

The WebSocket transport can be exercised the same way — no Cloudflare needed:

```bash
python termux/client.py --url "ws://127.0.0.1:8787/tunnel?token=<token>" --bind 127.0.0.2 --check
```

`../scripts/cloudflare.js` is what `start-cloudflare.cmd` runs; it only needs `cloudflared` and
picks up `httpPort`/`token` from `config.json`.

Host parsing and route specs have unit tests (no server needed):

```bash
python -m unittest termux.test_client -v
```

## License

MIT — see [LICENSE](LICENSE).
