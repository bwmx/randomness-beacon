# Randomness Beacon

Verifiable on-chain randomness for Algorand apps. Your app asks for randomness at a future round. When that round is
committed, the beacon's operator proves its block seed with a VRF key, the contract verifies the proof, and your app is
called back with 32 random bytes, usually two blocks later (about 5 seconds).

- **Contract**: [`smart_contracts/randomness_beacon`](smart_contracts/randomness_beacon/contract.algo.ts)
- **Daemon** that proves rounds and delivers requests: [`daemon`](daemon/README.md)

**Status: development preview. Do not use it with real funds.** It has not had an independent security review or a
soak test on a public network, and no license has been chosen yet.

## TestNet

<!-- testnet:start (written by the Deploy TestNet workflow; do not edit) -->

Not deployed yet.

<!-- testnet:end -->

To use it, follow [Integrating](#integrating).

## Quick start

Run a beacon on LocalNet. You need Node.js 22.12+, pnpm 12.6, Docker and the
[AlgoKit CLI](https://github.com/algorandfoundation/algokit-cli).

1. Build, start LocalNet and create a VRF keypair:

   ```bash
   pnpm install --frozen-lockfile
   pnpm run build:all
   algokit localnet start
   pnpm run generate-keypair
   cp .env.example .env
   cp daemon/.env.example daemon/.env
   ```

2. Put `VRF_KEYPAIR_PUBLIC_KEY` in `.env` and deploy. Leave `DEPLOYER_MNEMONIC` empty: LocalNet creates and funds an
   account for you.

   ```bash
   pnpm run deploy:ci
   ```

3. Get that account's mnemonic, using the creator address the deployment printed:

   ```bash
   algokit goal account export -w DEPLOYER -a <address>
   ```

4. In `daemon/.env`, set `BEACON_APP_ID` (printed by the deployment), `MANAGER_MNEMONIC` (in double quotes) and
   `VRF_PRIVATE_KEY`. Then start the daemon:

   ```bash
   pnpm run daemon:dev
   ```

`Randomness beacon daemon started` means it is ready to serve requests.

## Integrating

Start from [`example-caller.algo.ts`](smart_contracts/randomness_beacon/contracts/example-caller.algo.ts), a small
requester app that covers all four steps:

1. **Request.** Call `createRequest(requesterAddress, round, nonce, payment)` from your app in an inner transaction,
   paying the beacon at least `getCosts()`. It returns a request ID. Take the target round as an argument and have the
   caller pass one a few rounds ahead, such as the last round + 5. Computing it from `Global.round` works on LocalNet
   but fails on real networks with `invalid Box reference`, because the beacon's box for that round must be referenced
   in advance.

   The `nonce` tells apart requests by your app for the same address and round. Use 0 if there is only ever one, or have
   the caller pass a random number. Don't use a counter in your app's state: concurrent requests would then invalidate
   each other's box references. The request ID is the first 8 bytes, as a big-endian `uint64`, of
   `sha256(itob(yourAppId) ‖ requesterAddress ‖ itob(round) ‖ itob(nonce))`. IDs use all 64 bits, so don't handle them
   as JavaScript numbers.

2. **Receive.** Implement the callback. Check the caller and the request before using the output:

   ```ts
   public fulfillRandomness(requestId: uint64, requesterAddress: arc4.Address, output: bytes<32>, refund: uint64): void {
     loggedAssert(Global.callerApplicationId === this.beaconApp.value.id, 'UnauthorizedCallback')
     // Check requestId and requesterAddress against your own pending request, then store the output and the refund.
   }
   ```

3. **Expire.** If the round is never proven, call `cancelRequest(requestId)` from your app once `staleRequestTimeout`
   rounds have passed. It returns the full refund amount. Only your app can cancel, so let anyone trigger your method.
4. **Refund.** The beacon pays refunds to your app. Let users claim them separately, never inside the callback. The
   callback's `refund` is the exact amount, paid right after it returns: `boxMbr` plus any unspent proof fee.

What to get right:

- **Choose the round carefully.** Fix everything the outcome affects before the round's seed can be known. The contract
  only requires a future round. See
  [Algorand's guidance](https://dev.algorand.co/concepts/protocol/randomness/).
- **The callback must not fail.** A failing callback leaves the request pending. Once stale, anyone can evict it with
  `evictRequest`: your app gets neither the callback nor a refund.
- **The operator is trusted to deliver.** They cannot choose an output, but they can see it early or withhold it. Decide
  what your app does when a request expires.
- **Avoid modulo bias** when mapping the output to a range. For more than 32 bytes, hash it with a counter.

### Costs

At the 1,000 µALGO minimum fee a request costs 98,200 µALGO up front, plus your own transaction fees:

| Part      | µALGO  | What happens to it                                                                       |
| --------- | ------ | ---------------------------------------------------------------------------------------- |
| `boxMbr`  | 84,200 | Refunded to your app                                                                     |
| Proof fee | 10,000 | Requests on the same round share the proof's actual cost; the rest is refunded with it   |
| Delivery  | 4,000  | Paid to whoever delivers the request. Pay more up front if your callback needs more fees |

Use `getCosts()` rather than these figures. [BENCHMARKS.md](BENCHMARKS.md) has measured costs.

## How it works

1. `createRequest` stores the request. Its round must be at most `maxFutureRounds` ahead.
2. `submitProof(round, proof)` verifies a round's VRF proof once, for all of its requests. Anyone with a valid proof can
   send it and is reimbursed. Send at most one per transaction group, because two can exceed the opcode budget.
3. `fulfillRequest(requestId)` calls your app and pays the sender. Anyone can send it. The output is
   `sha256(vrfOutput ‖ itob(beaconAppId) ‖ itob(requestId) ‖ itob(requesterAppId) ‖ requesterAddress)`, so each request
   gets its own value and the order of delivery changes nothing.
4. A request left over after `staleRequestTimeout` can be cancelled by its app if the round is unproven, or evicted by
   anyone if it is proven. A proven request can't be cancelled, because its outcome is already public.

Nothing expires by itself, and a round can still be proven after the timeout. A proof must land within about 1,000
rounds of its target round, while the AVM can still read the seed.

To check a result yourself, verify the `submitProof` arguments against the round's block seed and the beacon's
`publicKey`, then recompute the hash above. Keep the events: finished requests are deleted.

### Roles

The deployer starts as both. The **manager** can transfer or give up its role, and delete the app once no requests are
pending. The **pauser** can stop new requests; pending ones are still served.

### Deployment settings

These are fixed at creation:

| Variable                 | Default            | Meaning                                                    |
| ------------------------ | ------------------ | ---------------------------------------------------------- |
| `VRF_KEYPAIR_PUBLIC_KEY` | required           | Base64 VRF public key                                      |
| `MAX_PENDING_REQUESTS`   | 128                | Open requests allowed, shared by every app                 |
| `MAX_FUTURE_ROUNDS`      | 100                | How far ahead a request can target                         |
| `STALE_REQUEST_TIMEOUT`  | 1000               | Rounds after the target before a request can be cleaned up |
| `BEACON_APP_NAME`        | `RandomnessBeacon` | Name used to find an existing deployment                   |

`pnpm run deploy:ci` reuses the deployer's existing app when nothing changed. LocalNet apps are updated in place.
Everywhere else apps are immutable, so a code change creates a new app ID. To deploy to another network, set the algod
and indexer variables and a funded `DEPLOYER_MNEMONIC` in `.env`. Set `EXPECTED_GENESIS_HASH` and `DEPLOYER_ADDRESS` too,
to stop a deployment to the wrong network or from the wrong account.

### Errors

The beacon logs `ERR:<code>` ([ARC-65](https://arc.algorand.foundation/ARCs/arc-0065)) before failing:

| Code                                                                | Meaning                                                |
| ------------------------------------------------------------------- | ------------------------------------------------------ |
| `Paused`                                                            | New requests are paused                                |
| `CapacityExhausted`                                                 | Too many requests are pending                          |
| `RoundNotFuture`, `RoundTooFar`                                     | The target round has passed, or is too far ahead       |
| `CallerNotApp`                                                      | Requests must come from an app, not an account         |
| `InvalidPayment`                                                    | The payment is below `getCosts()` or not to the beacon |
| `DuplicateRequest`                                                  | A pending request has the same address, round, nonce   |
| `UnknownRequest`                                                    | No pending request has this ID                         |
| `NotRequesterApp`                                                   | Only the app that made the request can cancel it       |
| `NotStale`                                                          | `staleRequestTimeout` has not passed yet               |
| `RoundProven`, `RoundNotProven`                                     | The round is already proven, or not proven yet         |
| `NoRequestsForRound`                                                | Nothing is waiting on this round                       |
| `SeedUnavailable`                                                   | The transaction's validity window can't read the seed  |
| `InvalidProof`                                                      | The proof doesn't match the seed and public key        |
| `NotManager`, `NotPauser`                                           | The sender lacks the role                              |
| `ZeroAddress`                                                       | A role can't be given to the zero address              |
| `NotUpdatable`                                                      | The app is immutable                                   |
| `RequestsPending`                                                   | The app can't be deleted while requests are pending    |
| `ZeroMaxPendingRequests`, `ZeroMaxFutureRounds`, `ZeroStaleTimeout` | A creation setting is zero                             |

## Development

```bash
pnpm run build:all
pnpm run test:all
pnpm run check-types:all
pnpm run lint
pnpm run format:check
pnpm run test:e2e   # needs LocalNet
pnpm run bench      # needs LocalNet; rewrites BENCHMARKS.md
```

The contracts in `test-fixtures` are for tests only. Pushing to `release` deploys to TestNet: see
[RELEASING.md](RELEASING.md).
