# Randomness beacon daemon

Serves a deployed [randomness beacon](../README.md). On every new block it:

- **proves** the rounds that requests wait on, so the proof usually lands in the second block after the round (the _watcher_
  role, which needs the VRF key);
- **delivers** the requests of proven rounds to their apps (the _keeper_ role, which needs no key).

By default it does both and groups them, so requests are delivered in the same block as the proof. To keep the VRF key
away from callbacks, run `ROLE=watcher` on one host and `ROLE=keeper` on another.

To run it locally, follow the [quick start](../README.md#quick-start).

## Configuration

Set these in the environment, or in `daemon/.env` when using `pnpm run daemon:dev` or `daemon:start`:

| Variable                 | Required        | Description                                                                              |
| ------------------------ | --------------- | ---------------------------------------------------------------------------------------- |
| `ALGOD_SERVER`           | yes             | HTTP(S) URL of an algod node                                                             |
| `ALGOD_PORT`             |                 | Overrides the port in the URL                                                            |
| `ALGOD_TOKEN`            |                 | Omit for nodes without a token                                                           |
| `ALGOD_FALLBACK_SERVERS` |                 | More nodes on the same network, as comma-separated URLs                                  |
| `ALGOD_FALLBACK_TOKENS`  |                 | Their tokens in the same order, with an empty entry for a node without one               |
| `BEACON_APP_ID`          | yes             | The beacon to serve                                                                      |
| `MANAGER_MNEMONIC`       | yes             | Any funded account that has not been rekeyed. Despite the name, it needs no manager role |
| `VRF_PRIVATE_KEY`        | unless `keeper` | VRF secret key matching the beacon's public key                                          |
| `ROLE`                   |                 | `watcher`, `keeper` or `both` (default)                                                  |
| `LOG_LEVEL`              |                 | `trace`, `debug`, `info` (default), `warn`, `error` or `fatal`                           |

**Back up `VRF_PRIVATE_KEY`.** A beacon can't be given a new key, so losing it means deploying a new beacon.

The beacon reimburses proofs and deliveries, but the account pays the fees first. Keep more than 0.1 ALGO spendable.
Fees above the network minimum, as during congestion, are not reimbursed.

Use a node that allows at least 100 calls a second: a round with 512 requests needs that to be delivered without delay.
At about 30 a second it took one or two rounds longer, and at 5 a round with 128 requests was never delivered.

A fallback from a different provider is recommended. The daemon won't start if the nodes are on different networks. A
fallback that doesn't answer at startup isn't used until the next restart. `ALGOD_TOKEN` is never sent to fallbacks.

## Running as a service

The service files expect this repository at `/opt/randomness-beacon`. Build it there, then create the configuration:

```bash
pnpm install --frozen-lockfile
pnpm run build:all
sudo install -d -m 700 /etc/randomness-beacon
sudo install -m 600 daemon/.env.example /etc/randomness-beacon/daemon.env
```

Edit `/etc/randomness-beacon/daemon.env`, with the mnemonic in double quotes. To upgrade later, pull, rebuild and restart.

### Linux (systemd)

`beacon` must be able to read the checkout. If `node` isn't in `/usr/bin` or `/usr/local/bin`, put its full path in
`ExecStart`.

```bash
sudo useradd --system --no-create-home --shell /usr/sbin/nologin beacon
sudo cp daemon/deploy/randomness-beacon.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now randomness-beacon
journalctl -u randomness-beacon -f -o cat | pnpm exec pino-pretty
```

### macOS (launchd)

The plist expects Node at `/opt/homebrew/bin/node`. Change it if `command -v node` says otherwise.

```bash
sudo chown -R "$(whoami)" /etc/randomness-beacon
sudo install -d -m 700 -o "$(whoami)" /Library/Logs/randomness-beacon
sed "s/REPLACE_WITH_USER/$(whoami)/" daemon/deploy/io.github.bwmx.randomness-beacon.plist \
  | sudo tee /Library/LaunchDaemons/io.github.bwmx.randomness-beacon.plist >/dev/null
sudo launchctl bootstrap system /Library/LaunchDaemons/io.github.bwmx.randomness-beacon.plist
tail -f /Library/Logs/randomness-beacon/daemon.log | pnpm exec pino-pretty
```

Restart it with `sudo launchctl kickstart -k system/io.github.bwmx.randomness-beacon`, and remove it with
`sudo launchctl bootout system/io.github.bwmx.randomness-beacon`. To rotate the log, truncate it instead of moving it.

## Operating

- Run one watcher per beacon. Extra keepers are fine, but don't speed things up.
- Alert on the log messages below, and monitor the process separately: a stopped daemon logs nothing.
- A round can be proven for 990 rounds after it is committed. Delivery has no deadline once it is proven.
- The daemon never cancels or evicts requests.

| Log message or `issue`           | What to do                                                                                                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `balance`                        | Fund the account                                                                                                                                                     |
| `capacity`                       | All request slots are taken. Look for failing callbacks, and expire or evict stale requests                                                                          |
| `paused`                         | Check that the pause is intended                                                                                                                                     |
| `request:<id>`                   | The request is late; the message says why. Fix the cause, or have it expired or evicted once stale                                                                   |
| `Proof failed`, `Request failed` | Retried automatically. Repeated `Request failed` usually means the app's callback rejects or needs more fees. `code` holds the [beacon's error](../README.md#errors) |
| `Poll failed`                    | An algod read or the wait for a new block failed. Retried at the next block, or within about 5 s if no node answers. If it persists, check your nodes                |

An `issue` is logged when it starts and again as `Beacon health condition cleared` when it ends.

## Moving to a new beacon

A changed contract gets a new app ID, and the old app keeps running. To move without stranding requests:

1. Start a second daemon for the new app ID. Leave the old one running.
2. Point the requester apps at the new app ID.
3. When the old beacon's `totalPendingRequests` reaches 0, stop the old daemon.

Two beacons with the same VRF key produce the same VRF output for a round, so a proof on one reveals it for the other.
Keep both daemons healthy during the move, or give the new beacon its own key.
