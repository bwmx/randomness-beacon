import { algos, AlgorandClient, microAlgos } from '@algorandfoundation/algokit-utils'
import { keyPairFromSeed, prove } from '@bwmx/algorand-vrf-utils-ts'
import { Address } from 'algosdk'
import { RandomnessBeaconFactory } from '../../artifacts/randomness_beacon/RandomnessBeaconClient'
import { LoadCallerFactory } from '../../artifacts/randomness_beacon/test-fixtures/LoadCallerClient'

/** Shared by the load tests and the benchmark: a fresh beacon and helpers to put many requests on one round. */

export const SEND = { populateAppCallResources: true, coverAppCallInnerTransactionFees: true, suppressLog: true }
/** Requests per requestMany call: its app, round box and request boxes must fit 8 resource references. */
const REQUESTS_PER_CALL = 4

type BeaconOptions = { capacity?: bigint; maxFutureRounds?: bigint; staleTimeout?: bigint; updatable?: boolean }

export async function createLoadSetup(algorand: AlgorandClient, sender: Address, options: BeaconOptions = {}) {
  const { capacity = 128n, maxFutureRounds = 1000n, staleTimeout = 1000n, updatable = false } = options
  const keys = keyPairFromSeed(Uint8Array.from({ length: 32 }, (_, i) => i))
  const { appClient: beacon } = await algorand.client
    .getTypedAppFactory(RandomnessBeaconFactory, { defaultSender: sender })
    .send.create.createApplication({
      args: [keys.publicKey, capacity, maxFutureRounds, staleTimeout],
      deployTimeParams: { UPDATABLE: updatable ? 1 : 0 },
      suppressLog: true,
    })
  await algorand.send.payment({ sender, receiver: beacon.appAddress, amount: algos(0.1), suppressLog: true })
  const costs = await beacon.getCosts()
  const { algod } = algorand.client

  let callers = 0
  /** A requester app holding enough to pay for `requests` requests. */
  async function newCaller(requests: number) {
    const note = `load-caller-${callers++}` // identical transactions in one block would share an ID
    const { appClient } = await algorand.client
      .getTypedAppFactory(LoadCallerFactory, { defaultSender: sender })
      .send.create.createApplication({ args: { beaconApp: beacon.appId }, note, suppressLog: true })
    const amount = microAlgos(100_000n + BigInt(requests) * (costs.fees + costs.boxMbr))
    await algorand.send.payment({ sender, receiver: appClient.appAddress, amount, note, suppressLog: true })
    return appClient
  }
  type Caller = Awaited<ReturnType<typeof newCaller>>

  const lastRound = async () => (await algod.status().do()).lastRound

  /** Puts `count` requests per caller on `round`, in as few groups as fit. */
  async function requestOn(round: bigint, callers: Caller[], count: number) {
    const payment = costs.fees + costs.boxMbr
    const calls = callers.flatMap((caller) =>
      Array.from({ length: Math.ceil(count / REQUESTS_PER_CALL) }, (_, i) => ({
        caller,
        size: Math.min(REQUESTS_PER_CALL, count - i * REQUESTS_PER_CALL),
      })),
    )
    for (let i = 0; i < calls.length; i += 16) {
      const group = algorand.newGroup()
      for (const [j, { caller, size }] of calls.slice(i, i + 16).entries()) {
        group.addAppCallMethodCall(
          await caller.params.requestMany({
            args: { round, count: size, payment },
            maxFee: microAlgos(1_000 * (2 * size + 1)),
            note: `load-${i + j}`,
          }),
        )
      }
      await group.send(SEND)
    }
  }

  /** Dev-mode LocalNet makes one block per transaction: ticks until `round` is committed. */
  async function advanceTo(round: bigint) {
    let last = await lastRound()
    while (last < round) {
      const note = `load-tick-${last}`
      await algorand.send.payment({ sender, receiver: sender, amount: algos(0), note, suppressLog: true })
      last = await lastRound()
    }
    return last
  }

  /** submitProof parameters landing in the next block. */
  async function proofCall(round: bigint) {
    const last = await advanceTo(round)
    const { block } = await algod.block(round).headerOnly(true).do()
    return {
      args: { round, proof: prove(keys.secretKey, block.header.seed).proof },
      firstValidRound: last + 1n,
      validityWindow: 10n,
      maxFee: microAlgos(costs.fees),
    }
  }

  const pendingIds = async () =>
    [...(await beacon.state.box.requests.getMap()).keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))

  return { algorand, beacon, keys, costs, newCaller, requestOn, advanceTo, lastRound, proofCall, pendingIds }
}
export type LoadSetup = Awaited<ReturnType<typeof createLoadSetup>>
