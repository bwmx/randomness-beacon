import { AlgorandClient, microAlgo, prepareGroupForSending } from '@algorandfoundation/algokit-utils'
import { getABIDecodedValue } from '@algorandfoundation/algokit-utils/types/app-arc56'
import { init as initVrf, prove } from '@bwmx/algorand-vrf-utils-ts'
import { assignGroupID, encodeUint64, makeBasicAccountTransactionSigner } from 'algosdk'
import { setTimeout as sleep } from 'node:timers/promises'
import { connect, expired, retrying, transient } from './algod'
import { RandomnessBeaconClient, RandomnessRequest, RoundState } from './clients/RandomnessBeaconClient'
import { loadConfig } from './config'
import logger, { describe, errorCode, failedIndex } from './logger'
import {
  BEHIND_VALIDITY_WINDOW,
  canProve,
  chunk,
  MAX_DELIVERING_PROOF_ATTEMPTS,
  MAX_GROUP_SIZE,
  MAX_SEED_AGE,
  PROOF_VALIDITY_WINDOW,
  retryDelay,
  roundsToCheck,
} from './plan'

const LOW_BALANCE = microAlgo(100_000)
/**
 * How many requests' prepaid proof fees a proof may spend. One covers it at the minimum fee; more leaves room for
 * congestion. Simulating a group takes its maximum fees from our balance, so with 15 fulfillments this must stay within
 * LOW_BALANCE however many requests wait on the round.
 */
const MAX_PROOF_SHARES = 4
const SEND = { populateAppCallResources: true, coverAppCallInnerTransactionFees: true }
const REQUESTS_PREFIX = Buffer.from('requests')
const ROUNDS_PREFIX = Buffer.from('rounds')
const boxName = (prefix: Buffer, id: bigint) => Buffer.concat([prefix, encodeUint64(id)])
const isProven = (state?: RoundState) => !!state?.output.some((byte) => byte !== 0)
/** A round's box is deleted with its last request, which can happen before we read it. */
const absent = (err: unknown) => {
  if ((err as { response?: { status?: number } }).response?.status === 404) return undefined
  throw err
}

type Pending = [requestId: bigint, request: RandomnessRequest]
type ProofCall = {
  args: { round: bigint; proof: Uint8Array }
  maxFee: ReturnType<typeof microAlgo>
  firstValidRound: bigint
  validityWindow: bigint
}

async function main(signal: AbortSignal) {
  const { algodConfig, algodFallbacks, beaconAppId, role, manager: relayer, vrfSecretKey, vrfPublicKey } = loadConfig()
  const proves = role !== 'keeper'
  const fulfills = role !== 'watcher'
  const algorand = AlgorandClient.fromClients({ algod: await connect([algodConfig, ...algodFallbacks]) })
  const { algod } = algorand.client
  const beacon = new RandomnessBeaconClient({
    algorand,
    appId: beaconAppId,
    defaultSender: relayer.addr,
    defaultSigner: makeBasicAccountTransactionSigner(relayer),
  })

  // Fail fast on misconfiguration that would otherwise make every transaction fail.
  const state = await beacon.state.global.getAll().catch((err) => {
    throw new Error(`Cannot read beacon ${beaconAppId} from ${algodConfig.server}: ${describe(err)}`)
  })
  if (vrfPublicKey) {
    await initVrf()
    const onChainKey = state.publicKey?.asByteArray()
    if (!onChainKey || !Buffer.from(onChainKey).equals(Buffer.from(vrfPublicKey))) {
      throw new Error(`VRF_PRIVATE_KEY does not match the public key of beacon ${beaconAppId}`)
    }
  }
  const staleTimeout = state.staleRequestTimeout!
  const { balance, minBalance } = await algorand.account.getInformation(relayer.addr)
  const spendable = microAlgo(balance.microAlgo - minBalance.microAlgo)
  logger.info(
    { beaconAppId, role, relayer: relayer.addr.toString(), spendable: spendable.toString(), staleTimeout },
    'Randomness beacon daemon started',
  )

  // The last committed round any node has shown us, and who is waiting for the next one.
  let tip = 0n
  let wake: (() => void)[] = []
  const nextBlock = (seen: bigint) =>
    tip > seen ? Promise.resolve() : new Promise<void>((resolve) => wake.push(resolve))
  function advance(round: bigint) {
    if (round <= tip) return
    tip = round
    for (const resolve of wake.splice(0)) resolve()
  }

  // Per-round/request retry backoff, so something that keeps failing is not retried (and logged) every block.
  const failures = new Map<string, { count: number; retryAt: bigint }>()
  let health = new Map<string, string>()

  // Boxes are decoded once: a request box never changes after creation, and a proven round stays proven until its
  // box is deleted. The request set is re-listed only when totalRequests or totalPendingRequests changes, and
  // unproven past rounds are re-read only when totalProofs does.
  const requests = new Map<bigint, RandomnessRequest>()
  const proven = new Set<bigint>()
  const checkedAt = new Map<bigint, bigint>() // unproven round -> totalProofs when its box was last read
  let listed = ''

  const backingOff = (key: string, lastRound: bigint) => lastRound < (failures.get(key)?.retryAt ?? 0n)
  function failed(key: string, lastRound: bigint, context: Record<string, unknown>, message: string, err: unknown) {
    const count = (failures.get(key)?.count ?? 0) + 1
    // The node, not the transaction, was at fault: try again at the next block.
    const retryAt = transient(err) ? tip + 1n : lastRound + retryDelay(count)
    failures.set(key, { count, retryAt })
    logger.error({ ...context, attempt: count, retryAt, code: errorCode(err), error: describe(err) }, message)
    logger.debug({ err }, `${message}: details`)
  }

  // Sends run in the background, so waiting for a confirmation never delays the next block's proof. Their rounds
  // and requests stay busy until they settle, so a later poll does not send them twice.
  const busy = new Set<string>()
  const inFlight = new Set<Promise<void>>()
  function start(keys: string[], task: () => Promise<void>) {
    for (const key of keys) busy.add(key)
    const sent = task()
      .catch((err) => logger.error({ keys, error: describe(err) }, 'Send failed'))
      .finally(() => {
        for (const key of keys) busy.delete(key)
        inFlight.delete(sent)
      })
    inFlight.add(sent)
  }

  // Never pay more than the requester prepaid: fulfillRequest pays us exactly its fees minus the proof fee.
  const fulfillCall = ([requestId, request]: Pending) => ({
    args: { requestId },
    maxFee: microAlgo(request.costs.fees - request.proofFee),
  })
  // IDs use all 64 bits: as JSON numbers, most log tools would round them.
  const requestContext = ([requestId, request]: Pending, lastRound: bigint) => ({
    requestId: String(requestId),
    requesterAppId: request.requesterAppId,
    round: request.round,
    lastRound,
  })
  function completed(pending: Pending, lastRound: bigint, txId: string, confirmedRound?: bigint) {
    requests.delete(pending[0]) // its box is gone; do not send it again before the next listing
    failures.delete(`request:${pending[0]}`)
    logger.info({ ...requestContext(pending, lastRound), txId, confirmedRound }, 'Request completed')
  }

  /**
   * Sends a group whose transactions may pay up to `maxFees`, in order. A group confirms atomically, so this looks up
   * one confirmation; algokit's own send looks up every transaction's twice, half of them one after another.
   */
  async function send(
    group: Pick<ReturnType<typeof beacon.newGroup>, 'composer'>,
    maxFees: ReturnType<typeof microAlgo>[],
    posted?: () => void,
  ) {
    const { atc, transactions } = await (await group.composer()).build()
    const suggestedParams = await algorand.getSuggestedParams()
    const context = { maxFees: new Map(maxFees.entries()), suggestedParams }
    const prepared = await retrying(() => prepareGroupForSending(atc, algod, SEND, context))
    const signed = await prepared.gatherSignatures()
    await retrying(() => algod.sendRawTransaction(signed).do())
    posted?.()
    const txIds = prepared.buildGroup().map(({ txn }) => txn.txID())
    return { txIds, confirmedRound: await confirm(signed, txIds[0], transactions[0].txn.lastValid) }
  }

  /**
   * The round `txId` confirmed in. A failed lookup says nothing about the transaction, so only its rejection or expiry
   * ends this. The same signed bytes are sent again at each block, in case the node that accepted them has lost them.
   */
  async function confirm(signed: Uint8Array[], txId: string, lastValid: bigint): Promise<bigint> {
    for (;;) {
      const seen = tip
      const info = await algod
        .pendingTransactionInformation(txId)
        .do()
        .catch(() => undefined)
      if (info?.confirmedRound) {
        advance(info.confirmedRound)
        return info.confirmedRound
      }
      if (info?.poolError) throw new Error(`Transaction rejected: ${info.poolError}`)
      if (seen > lastValid + 1n) throw new Error(`Transaction ${txId} not confirmed by round ${lastValid}`)
      // The main loop follows the chain; look again at each block, and after a while in case it is stuck.
      await Promise.race([nextBlock(seen), sleep(3_000)])
      if (tip > seen) {
        algod
          .sendRawTransaction(signed)
          .do()
          .catch((err) => logger.debug({ txId, error: describe(err) }, 'Not sent again'))
      }
    }
  }

  /** Fulfills up to 16 requests in one group; one failing callback fails the group, so then each is sent alone. */
  async function fulfillBatch(batch: Pending[], lastRound: bigint): Promise<void> {
    const calls = batch.map(fulfillCall)
    const group = beacon.newGroup()
    // A node that has not seen the proof yet must refuse this as too early rather than run it and fail.
    for (const call of calls) group.fulfillRequest({ ...call, firstValidRound: tip + 1n })
    try {
      const sent = await send(
        group,
        calls.map(({ maxFee }) => maxFee),
      )
      batch.forEach((pending, i) => completed(pending, lastRound, sent.txIds[i], sent.confirmedRound))
    } catch (err) {
      if (batch.length === 1) {
        const [pending] = batch
        if (errorCode(err) === 'ERR:UnknownRequest') {
          listed = '' // delivered, or about to be: only a new listing can tell
          logger.debug(requestContext(pending, lastRound), 'Request is gone or being fulfilled')
        } else failed(`request:${pending[0]}`, lastRound, requestContext(pending, lastRound), 'Request failed', err)
        return
      }
      const requestIds = batch.map(([id]) => String(id))
      logger.debug({ requestIds, lastRound, error: describe(err) }, 'Grouped fulfillment failed; sending each alone')
      await Promise.all(batch.map((pending) => fulfillBatch([pending], lastRound)))
    }
  }

  /**
   * Fulfills requests of a round whose proof is only pending: simulates them behind that proof, then sends them without
   * it once it is `posted`, so they can land in its block. Falls back to the usual path after the proof confirms.
   */
  async function fulfillBehind(
    proofCall: ProofCall,
    batch: Pending[],
    lastRound: bigint,
    posted: Promise<boolean>,
    confirmed: Promise<bigint | undefined>,
  ): Promise<void> {
    const roundBox = boxName(ROUNDS_PREFIX, proofCall.args.round)
    const calls = batch.map(fulfillCall)
    const afterProof = async (err: unknown) => {
      const requestIds = batch.map(([id]) => String(id))
      logger.debug(
        { requestIds, lastRound, error: describe(err) },
        'Fulfilling behind the proof failed; retrying after it',
      )
      if (await confirmed) await fulfillBatch(batch, lastRound)
    }
    // Fill the proof's references, so that everything the fulfillments touch is referenced by their own transactions.
    const group = beacon.newGroup().submitProof({ ...proofCall, boxReferences: Array(8).fill(roundBox) })
    calls.forEach((call, i) => {
      const own = boxName(REQUESTS_PREFIX, call.args.requestId)
      group.fulfillRequest({
        ...call,
        boxReferences: i ? [own] : [own, roundBox],
        firstValidRound: lastRound + 1n,
        validityWindow: BEHIND_VALIDITY_WINDOW,
      })
    })
    let txns
    try {
      const { atc } = await (await group.composer()).build()
      const suggestedParams = await algorand.getSuggestedParams()
      const maxFees = new Map([proofCall.maxFee, ...calls.map(({ maxFee }) => maxFee)].entries())
      const prepared = await retrying(() => prepareGroupForSending(atc, algod, SEND, { maxFees, suggestedParams }))
      txns = prepared
        .buildGroup()
        .slice(1)
        .map(({ txn }) => txn)
    } catch (err) {
      // Not the requests' fault: the node had a bad moment, the chain has passed their short validity window, or the
      // proof (transaction 0) has landed already.
      if (transient(err) || expired(err) || failedIndex(err) === 0) return afterProof(err)
      if (batch.length === 1) {
        const [pending] = batch
        failed(`request:${pending[0]}`, lastRound, requestContext(pending, lastRound), 'Request failed', err)
        return
      }
      await Promise.all(batch.map((pending) => fulfillBehind(proofCall, [pending], lastRound, posted, confirmed)))
      return
    }
    for (const txn of txns) txn.group = undefined
    assignGroupID(txns)
    const signed = txns.map((txn) => txn.signTxn(relayer.sk))
    if (!(await posted)) return
    try {
      // A node the proof has not reached yet refuses these; it has them both within moments.
      const early = (err: unknown) => transient(err) || errorCode(err) === 'ERR:RoundNotProven'
      await retrying(() => algod.sendRawTransaction(signed).do(), early)
      const confirmedRound = await confirm(signed, txns[0].txID(), lastRound + BEHIND_VALIDITY_WINDOW)
      batch.forEach((pending, i) => completed(pending, lastRound, txns[i].txID(), confirmedRound))
    } catch (err) {
      await afterProof(err)
    }
  }

  async function submitProof(round: bigint, waiting: Pending[], lastRound: bigint) {
    const key = `round:${round}`
    const context = { round, pending: waiting.length, lastRound }
    let onPosted: (sent: boolean) => void = () => {}
    let onConfirmed: (round?: bigint) => void = () => {}
    try {
      // Only the seed is needed; warm the suggested-params cache the send reads meanwhile.
      const [{ block }] = await Promise.all([
        retrying(() => algod.block(round).headerOnly(true).do()),
        algorand.getSuggestedParams(),
      ])
      const proofCall: ProofCall = {
        args: { round, proof: prove(vrfSecretKey!, block.header.seed).proof },
        maxFee: microAlgo(waiting.slice(0, MAX_PROOF_SHARES).reduce((sum, [, request]) => sum + request.proofFee, 0n)),
        // Land in the next block: the AVM reads the seed of a committed round below FirstValid.
        firstValidRound: lastRound + 1n,
        validityWindow: PROOF_VALIDITY_WINDOW,
      }
      // Deliver in the proof's own block. One failing callback fails the whole group: simulation names it, so retry
      // without its app's requests (they likely fail alike), then send the proof alone, so that failing apps cannot
      // hold it back one by one. Whatever does not fit or is dropped follows right behind it, in groups of its own.
      let batch = fulfills ? waiting.slice(0, MAX_GROUP_SIZE - 1) : []
      const posted = new Promise<boolean>((resolve) => (onPosted = resolve))
      const confirmed = new Promise<bigint | undefined>((resolve) => (onConfirmed = resolve))
      const behind = (requests: Pending[]) =>
        chunk(requests, MAX_GROUP_SIZE - 1).map((later) =>
          fulfillBehind(proofCall, later, lastRound, posted, confirmed),
        )
      const following = behind(fulfills ? waiting.slice(batch.length) : [])
      for (let attempt = 1; ; attempt++) {
        const group = beacon.newGroup().submitProof(proofCall)
        const calls = batch.map(fulfillCall)
        for (const call of calls) group.fulfillRequest(call)
        try {
          const { txIds, confirmedRound } = await send(
            group,
            [proofCall, ...calls].map(({ maxFee }) => maxFee),
            () => onPosted(true),
          )
          onConfirmed(confirmedRound)
          proven.add(round)
          failures.delete(key)
          logger.info({ ...context, txId: txIds[0], confirmedRound }, 'Proof submitted')
          batch.forEach((pending, i) => completed(pending, lastRound, txIds[i + 1], confirmedRound))
          break
        } catch (err) {
          if (!batch.length || transient(err)) throw err
          const at = attempt < MAX_DELIVERING_PROOF_ATTEMPTS ? failedIndex(err) : undefined
          const app = at ? batch[at - 1]?.[1].requesterAppId : undefined
          const dropped = batch.filter(([, request]) => app === undefined || request.requesterAppId === app)
          batch = batch.filter((pending) => !dropped.includes(pending))
          following.push(...behind(dropped))
          const requestIds = dropped.map(([id]) => String(id))
          logger.debug({ ...context, requestIds, error: describe(err) }, 'Grouped fulfillment failed; retrying without')
        }
      }
      await Promise.all(following)
    } catch (err) {
      onPosted(false)
      onConfirmed()
      // A node that was behind can hide a proof that did land; then the round only needs its fulfillments.
      if (errorCode(err) === 'ERR:RoundProven') proven.add(round)
      else failed(key, lastRound, context, 'Proof failed', err)
    }
  }

  /** Starts the proofs and fulfillments `waiting` needs that are neither in flight nor backing off. */
  function dispatch(waiting: Map<bigint, Pending[]>, lastRound: bigint) {
    if (signal.aborted) return
    const idle = (key: string) => !busy.has(key) && !backingOff(key, lastRound)
    const ready: Pending[] = []
    for (const [round, pending] of waiting) {
      // A request completed since `waiting` was read is no longer cached.
      if (proven.has(round)) ready.push(...pending.filter(([id]) => requests.has(id) && idle(`request:${id}`)))
      else if (proves && canProve(round, lastRound) && idle(`round:${round}`)) {
        // Its requests are delivered with the proof or right after it.
        const keys = [`round:${round}`, ...pending.map(([id]) => `request:${id}`)]
        start(keys, () => submitProof(round, pending, lastRound))
      }
    }
    if (!fulfills) return
    for (const batch of chunk(ready, MAX_GROUP_SIZE)) {
      start(
        batch.map(([id]) => `request:${id}`),
        () => fulfillBatch(batch, lastRound),
      )
    }
  }

  /** Requests by target round. */
  function byRound(select: (round: bigint) => boolean = () => true) {
    const rounds = new Map<bigint, Pending[]>()
    for (const [id, request] of requests)
      if (select(request.round)) rounds.set(request.round, [...(rounds.get(request.round) ?? []), [id, request]])
    return rounds
  }

  /** Every pending request, contents included, in one call: hosted nodes limit how many we may make. */
  async function listRequests() {
    const found = new Map<bigint, RandomnessRequest>()
    let next: string | undefined
    do {
      const page = await algod
        .getApplicationBoxes(beaconAppId)
        .prefix(REQUESTS_PREFIX)
        .include('values')
        .next(next)
        .do()
      for (const { name, value } of page.boxes) {
        const id = Buffer.from(name).readBigUInt64BE(REQUESTS_PREFIX.length)
        const decode = () =>
          getABIDecodedValue(value!, 'RandomnessRequest', beacon.appSpec.structs) as RandomnessRequest
        found.set(id, requests.get(id) ?? decode())
      }
      next = page.nextToken
    } while (next)
    return found
  }

  let seen = { requests: 0n, proofs: 0n }
  let refreshed = 0n
  async function refresh() {
    const lastRound = tip
    const [current, account] = await Promise.all([
      beacon.state.global.getAll(),
      algorand.account.getInformation(relayer.addr).catch(() => undefined), // only a warning needs it
    ])
    if (current.totalRequests! < seen.requests || current.totalProofs! < seen.proofs) {
      logger.debug({ lastRound }, 'Node is behind; keeping the state already read')
      return
    }
    seen = { requests: current.totalRequests!, proofs: current.totalProofs! }

    const listing = `${current.totalRequests}:${current.totalPendingRequests}`
    if (listing !== listed) {
      const found = current.totalPendingRequests ? await listRequests() : new Map<bigint, RandomnessRequest>()
      // Only a complete listing can tell that a request is gone; a node that is behind may not list a new one yet.
      const complete = BigInt(found.size) === current.totalPendingRequests
      if (complete) for (const id of requests.keys()) if (!found.has(id)) requests.delete(id)
      for (const [id, request] of found) requests.set(id, request)
      listed = complete ? listing : ''
    }
    const waiting = byRound()
    for (const round of proven) if (!waiting.has(round)) proven.delete(round)
    for (const round of checkedAt.keys()) if (!waiting.has(round)) checkedAt.delete(round)
    const totalProofs = current.totalProofs!
    await Promise.all(
      roundsToCheck(waiting.keys(), lastRound, proven, checkedAt, totalProofs).map(async (round) => {
        if (isProven(await beacon.state.box.rounds.value(round).catch(absent))) proven.add(round)
        else checkedAt.set(round, totalProofs)
      }),
    )

    const nextHealth = new Map<string, string>()
    // Only log health transitions; keep at most one entry per condition/current request.
    const warn = (issue: string, active: boolean, message: string, context: Record<string, unknown> = {}) => {
      if (!active) return
      nextHealth.set(issue, message)
      if (health.get(issue) !== message) logger.warn({ issue, beaconAppId, ...context }, message)
    }
    const available = account && account.balance.microAlgo - account.minBalance.microAlgo
    const low = available === undefined ? health.has('balance') : available < LOW_BALANCE.microAlgo
    warn('balance', low, 'Relayer balance is low; fund it to pay fees up front', { spendable: available })
    warn(
      'capacity',
      BigInt(requests.size) >= current.maxPendingRequests!,
      'Beacon capacity exhausted; resolve pending requests',
      { pending: requests.size, capacity: current.maxPendingRequests },
    )
    warn('paused', !!current.paused, 'Beacon is paused: no new requests, pending ones are still served')
    const warningWindow = staleTimeout < MAX_SEED_AGE ? staleTimeout : MAX_SEED_AGE
    for (const [requestId, request] of requests) {
      const age = lastRound - request.round
      warn(
        `request:${requestId}`,
        age > 0n && age >= warningWindow / 2n,
        proven.has(request.round)
          ? 'Request callback is failing; its round is proven, so it can only be fulfilled or, once stale, evicted'
          : age >= MAX_SEED_AGE
            ? 'Request cannot be served; invoke requester-app expiry when eligible'
            : age > staleTimeout
              ? 'Request can be cancelled; its round has not been proven'
              : 'Request is aging; investigate proof submission or requester-app expiry',
        {
          requestId: String(requestId),
          requesterAppId: request.requesterAppId,
          age,
          expiryAfterRound: request.round + staleTimeout,
        },
      )
    }
    for (const issue of health.keys()) {
      if (!nextHealth.has(issue)) logger.info({ issue, beaconAppId }, 'Beacon health condition cleared')
    }
    health = nextHealth
    for (const key of failures.keys()) {
      const [kind, id] = key.split(':')
      if (!(kind === 'round' ? waiting : requests).has(BigInt(id))) failures.delete(key)
    }
    logger.debug({ pending: requests.size, lastRound }, 'Polled')
    refreshed = lastRound
    dispatch(waiting, tip)
  }

  let pollFailures = 0
  function pollFailed(err: unknown) {
    pollFailures++
    logger.error({ error: describe(err), attempt: pollFailures }, 'Poll failed')
    logger.debug({ err }, 'Poll failure details')
  }

  // Refreshing runs beside the main loop, one at a time, so a slow read never delays the next block's proof.
  let refreshing = false
  async function poll() {
    if (refreshing) return // it goes on until it has caught up with `tip`
    refreshing = true
    for (let at = -1n; at < tip && !signal.aborted;) {
      at = tip
      try {
        await refresh()
        if (pollFailures) logger.info({ after: pollFailures }, 'Polling recovered')
        pollFailures = 0
      } catch (err) {
        pollFailed(err)
      }
    }
    refreshing = false
  }

  // Stop waiting for a block on shutdown.
  const stopped = new Promise<never>((_, reject) => signal.addEventListener('abort', reject, { once: true }))
  stopped.catch(() => {})
  let unreachable = 0
  while (!signal.aborted) {
    try {
      // Wakes as soon as the next block commits, or after a while if none does.
      const wait = tip && !unreachable ? algod.statusAfterBlock(tip).do() : algod.status().do()
      wait.catch(() => {})
      advance((await Promise.race([wait, stopped])).lastRound)
      unreachable = 0
      // Requests on rounds that committed since the last refresh are cached already: prove those first.
      const fresh = byRound((round) => round > refreshed && round <= tip)
      dispatch(fresh, tip)
      void poll()
    } catch (err) {
      if (signal.aborted) break
      pollFailed(err)
      // Each failure already took several attempts; add 0.5, 1, 2, 4 and then 5 s.
      await sleep(Math.min(250 * 2 ** ++unreachable, 5_000), undefined, { signal }).catch(() => {})
    }
  }
  // Transactions in flight still need the chain followed, to see them confirm or expire.
  const settled = Promise.all(inFlight)
  while (inFlight.size) {
    const next = algod.statusAfterBlock(tip).do()
    await Promise.race([settled, next.then(({ lastRound }) => advance(lastRound)).catch(() => sleep(500))])
  }
}

const controller = new AbortController()
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (controller.signal.aborted) {
      logger.warn({ signal }, 'Second signal, exiting immediately')
      process.exit(1)
    }
    logger.info({ signal }, 'Shutting down after in-flight transactions')
    controller.abort()
  })
}

main(controller.signal).then(
  () => {
    logger.info('Stopped')
    // An abandoned wait-for-block request would otherwise keep the process alive for up to a minute.
    process.exit()
  },
  (err) => {
    logger.fatal({ error: err instanceof Error ? err.message : String(err) }, 'Fatal error')
    logger.debug({ err }, 'Fatal error details')
    process.exitCode = 1
  },
)
