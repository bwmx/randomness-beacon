import { algos, microAlgos, prepareGroupForSending } from '@algorandfoundation/algokit-utils'
import { algorandFixture } from '@algorandfoundation/algokit-utils/testing'
import { init as initVrf } from '@bwmx/algorand-vrf-utils-ts'
import { encodeUint64, secretKeyToMnemonic } from 'algosdk'
import { createHash } from 'node:crypto'
import { beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { RandomnessBeaconFactory } from '../artifacts/randomness_beacon/RandomnessBeaconClient'
import { algodProxy, daemons } from './test-fixtures/daemon'
import { createLoadSetup, errorText, failure, FULFILL_FEE, LoadSetup, PROOF_FEE, SEND } from './test-fixtures/harness'

describe('RandomnessBeacon edge cases and load on LocalNet', () => {
  const localnet = algorandFixture({ testAccountFunding: algos(200) })
  beforeAll(initVrf)
  beforeEach(localnet.newScope)

  const setupWith = (limits?: Parameters<typeof createLoadSetup>[2]) =>
    createLoadSetup(localnet.algorand, localnet.context.testAccount.addr, limits)
  const balance = async (address: Parameters<typeof localnet.algorand.account.getInformation>[0]) =>
    (await localnet.algorand.account.getInformation(address)).balance.microAlgo
  const fulfillCall = (requestId: bigint, maxFee = FULFILL_FEE) => ({
    args: { requestId },
    maxFee: microAlgos(maxFee),
  })
  const submitProof = async (setup: LoadSetup, round: bigint) =>
    setup.beacon.send.submitProof({ ...(await setup.proofCall(round)), ...SEND })
  const daemonEnv = async (setup: LoadSetup, initialFunds = algos(10)) => {
    const relayer = await localnet.context.generateAccount({ initialFunds, suppressLog: true })
    return {
      BEACON_APP_ID: setup.beacon.appId.toString(),
      MANAGER_MNEMONIC: secretKeyToMnemonic(relayer.sk),
      VRF_PRIVATE_KEY: Buffer.from(setup.keys.secretKey).toString('base64'),
    }
  }

  test('rejects a zero creation limit', async () => {
    const { algorand, testAccount } = localnet.context
    const factory = algorand.client.getTypedAppFactory(RandomnessBeaconFactory, { defaultSender: testAccount.addr })
    for (const [limits, code] of [
      [[0n, 1n, 1n], 'ZeroMaxPendingRequests'],
      [[1n, 0n, 1n], 'ZeroMaxFutureRounds'],
      [[1n, 1n, 0n], 'ZeroStaleTimeout'],
    ] as const) {
      // Sent without the factory, which replaces a failed creation's error with its own.
      const params = await factory.params.create.createApplication({
        args: [new Uint8Array(32), ...limits],
        deployTimeParams: { UPDATABLE: 0 },
      })
      const create = algorand.send.appCreateMethodCall(params)
      await expect(failure(create)).resolves.toContain(`ERR:${code}`)
    }
  })

  test('createRequest enforces its round window, price and app-only caller', async () => {
    const setup = await setupWith({ maxFutureRounds: 10n })
    const { beacon, costs } = setup
    const { testAccount, algorand } = localnet.context
    const caller = await setup.newCaller(4)
    const price = costs.fees + costs.boxMbr
    // A transaction executes in the block after the last committed one.
    const requestAt = async (offset: bigint, payment = price) =>
      failure(
        caller.send.requestMany({
          args: { round: (await setup.lastRound()) + 1n + offset, count: 1, payment, nonce: 0n },
          maxFee: algos(0.003),
          ...SEND,
        }),
      )
    await expect(requestAt(0n)).resolves.toContain('ERR:RoundNotFuture')
    await expect(requestAt(11n)).resolves.toContain('ERR:RoundTooFar')
    await expect(requestAt(5n, price - 1n)).resolves.toContain('ERR:InvalidPayment')
    expect(await beacon.state.global.totalPendingRequests()).toBe(0n)
    await expect(requestAt(1n)).resolves.toBe('call succeeded')
    await expect(requestAt(10n)).resolves.toBe('call succeeded')

    const direct = (receiver: typeof beacon.appAddress | typeof testAccount.addr) =>
      failure(
        (async () =>
          beacon.send.createRequest({
            args: {
              requesterAddress: testAccount.addr.toString(),
              round: (await setup.lastRound()) + 5n,
              nonce: 0n,
              costsPayment: algorand.createTransaction.payment({
                sender: testAccount.addr,
                receiver,
                amount: microAlgos(price),
              }),
            },
            populateAppCallResources: true,
          }))(),
      )
    await expect(direct(beacon.appAddress)).resolves.toContain('ERR:CallerNotApp')
    expect(await beacon.state.global.totalPendingRequests()).toBe(2n)
  })

  test('requests built from the same state all land, whatever order they arrive in', async () => {
    const setup = await setupWith()
    const { beacon, costs } = setup
    const { testAccount, algorand, algod } = localnet.context
    const callers = [await setup.newCaller(3), await setup.newCaller(1)]
    const round = (await setup.lastRound()) + 20n
    const payment = costs.fees + costs.boxMbr
    const build = async (caller: (typeof callers)[number], nonce: bigint) => {
      const maxFee = algos(0.003)
      const call = await caller.params.requestMany({ args: { round, count: 1, payment, nonce }, maxFee })
      const { atc } = await (await algorand.newGroup().addAppCallMethodCall(call)).build()
      const context = { maxFees: new Map([[0, maxFee]]), suggestedParams: await algorand.getSuggestedParams() }
      return prepareGroupForSending(atc, algod, SEND, context) // resolves the box references now
    }
    const [first, second, third, other] = [
      await build(callers[0], 0n),
      await build(callers[0], 1n),
      await build(callers[0], 2n ** 64n - 1n),
      await build(callers[1], 0n),
    ]
    for (const group of [third, other, first, second]) await group.execute(algod, 4)

    const idOf = (appId: bigint, nonce: bigint) =>
      createHash('sha256')
        .update(encodeUint64(appId))
        .update(testAccount.addr.publicKey)
        .update(encodeUint64(round))
        .update(encodeUint64(nonce))
        .digest()
        .readBigUInt64BE(0)
    const expected = [0n, 1n, 2n ** 64n - 1n].map((nonce) => idOf(callers[0].appId, nonce))
    expected.push(idOf(callers[1].appId, 0n))
    expect(new Set(await setup.pendingIds())).toEqual(new Set(expected))

    const repeated = callers[0].send.requestMany({
      args: { round, count: 1, payment, nonce: 1n },
      maxFee: algos(0.003),
      note: 'repeated',
      ...SEND,
    })
    await expect(failure(repeated)).resolves.toContain('ERR:DuplicateRequest')
    expect(await beacon.state.global.totalPendingRequests()).toBe(4n)
    expect(await beacon.state.global.totalRequests()).toBe(4n)
  })

  test('the app is deleted only by its manager, once nothing is pending, returning every microALGO', async () => {
    const setup = await setupWith()
    const { beacon } = setup
    const { generateAccount } = localnet.context
    const [stranger, manager] = await Promise.all(
      [1, 2].map(() => generateAccount({ initialFunds: algos(1), suppressLog: true })),
    )
    await beacon.send.updateManager({ args: { newManager: manager.addr.toString() } })
    const caller = await setup.newCaller(1)
    const round = (await setup.lastRound()) + 3n
    await setup.requestOn(round, [caller], 1)
    const remove = (sender: typeof manager) =>
      beacon.send.delete.deleteApplication({ sender: sender.addr, args: [], maxFee: algos(0.002), ...SEND })
    await expect(failure(remove(stranger))).resolves.toContain('ERR:NotManager')
    await expect(failure(remove(manager))).resolves.toContain('ERR:RequestsPending')
    await submitProof(setup, round)
    await expect(failure(remove(manager))).resolves.toContain('ERR:RequestsPending')
    const [id] = await setup.pendingIds()
    await beacon.send.fulfillRequest({ ...fulfillCall(id), ...SEND })
    const [held, before] = [await balance(beacon.appAddress), await balance(manager.addr)]
    await remove(manager)
    expect(await balance(manager.addr)).toBe(before + held - 2_000n)
    expect(await balance(beacon.appAddress)).toBe(0n)
  })

  test('an updatable beacon keeps its settings and serves requests made before the update', async () => {
    const { algorand, testAccount, generateAccount } = localnet.context
    const setup = await createLoadSetup(algorand, testAccount.addr, { updatable: true })
    const { beacon } = setup
    const stranger = await generateAccount({ initialFunds: algos(1), suppressLog: true })
    const caller = await setup.newCaller(2)
    const round = (await setup.lastRound()) + 5n
    await setup.requestOn(round, [caller], 2)
    const state = await beacon.state.global.getAll()
    const update = (sender: typeof stranger.addr, UPDATABLE: number) =>
      beacon.send.update.updateApplication({ sender, args: [], deployTimeParams: { UPDATABLE } })
    await expect(failure(update(stranger.addr, 1))).resolves.toContain('ERR:NotManager')
    // An update can also make the app immutable for good.
    await update(testAccount.addr, 0)
    expect(await beacon.state.global.getAll()).toEqual(state)
    await expect(failure(update(testAccount.addr, 1))).resolves.toContain('ERR:NotUpdatable')
    await submitProof(setup, round)
    for (const id of await setup.pendingIds()) await beacon.send.fulfillRequest({ ...fulfillCall(id), ...SEND })
    expect(await caller.state.global.totalFulfilled()).toBe(2n)
    expect(await balance(beacon.appAddress)).toBe(100_000n)
  })

  // vrf_verify needs 5,700 opcodes and submitProof a few more: topping up to barely 5,700 used to fail a valid proof
  // whenever the rest of its group left the pool within about 65 opcodes of that.
  test('a valid proof succeeds whatever opcode budget the rest of its group leaves', async () => {
    const setup = await setupWith()
    const caller = await setup.newCaller(1)
    const round = (await setup.lastRound()) + 3n
    await setup.requestOn(round, [caller], 1)
    const { args, firstValidRound, validityWindow } = await setup.proofCall(round)
    const staticFee = microAlgos(20_000)
    const failed: string[] = []
    const simulate = async (remaining: number) => {
      const { transactions } = await localnet.algorand.createTransaction.appCallMethodCall(
        await caller.params.burn({ args: { remaining }, staticFee }),
      )
      const group = setup.beacon.newGroup().addTransaction(transactions[0])
      group.submitProof({ args, firstValidRound, validityWindow, staticFee })
      await group
        .simulate({ skipSignatures: true, allowUnnamedResources: true })
        .catch((err) => failed.push(`${remaining}: ${errorText(err).slice(0, 80)}`))
    }
    // Every op-up adds 700, so 700 consecutive budgets cover every remainder; the burn loop's step is 5 opcodes.
    const budgets = Array.from({ length: 160 }, (_, i) => 100 + 5 * i)
    await Promise.all(
      [0, 1, 2, 3].map(async (n) => {
        for (let i = n; i < budgets.length; i += 4) await simulate(budgets[i])
      }),
    )
    expect(failed).toEqual([])
  }, 30_000)

  test('cancelling one request withdraws only its own proof fee from a shared round', async () => {
    const setup = await setupWith({ staleTimeout: 2n })
    const { beacon, costs } = setup
    const callers = [await setup.newCaller(2), await setup.newCaller(2)]
    const round = (await setup.lastRound()) + 3n
    await setup.requestOn(round, callers, 1)
    const requests = await beacon.state.box.requests.getMap()
    const idOf = (caller: (typeof callers)[number]) =>
      [...requests].find(([, request]) => request.requesterAppId === caller.appId)![0]
    await setup.advanceTo(round + 2n)
    const before = await balance(callers[0].appAddress)
    const cancelled = await callers[0].send.cancel({ args: [idOf(callers[0])], maxFee: algos(0.003), ...SEND })
    expect(cancelled.return).toBe(costs.fees + costs.boxMbr)
    expect(await balance(callers[0].appAddress)).toBe(before + costs.fees + costs.boxMbr)
    expect(await beacon.state.box.rounds.value(round)).toMatchObject({ pending: 1n, proofFees: PROOF_FEE })
    await submitProof(setup, round)
    await beacon.send.fulfillRequest({ ...fulfillCall(idOf(callers[1])), ...SEND })
    expect(await callers[1].state.global.totalFulfilled()).toBe(1n)
    expect((await beacon.state.box.rounds.getMap()).size).toBe(0)
    expect(await balance(beacon.appAddress)).toBe(100_000n)
  })

  test('a daemon holding 0.1 spendable ALGO serves a full 512-request round exactly once each, to the microALGO', async () => {
    const setup = await setupWith()
    const { beacon, costs } = setup
    const callers = await Promise.all(Array.from({ length: 8 }, () => setup.newCaller(64)))
    const round = (await setup.lastRound()) + 20n
    await setup.requestOn(round, callers, 64)
    expect(await beacon.state.global.totalPendingRequests()).toBe(512n)
    const { logs, start, waitFor, stop } = daemons()
    try {
      // The balance the daemon asks for: 0.1 ALGO on top of the account's minimum.
      start(await daemonEnv(setup, algos(0.2)))
      await waitFor('daemon started')
      await setup.advanceTo(round)
      await expect.poll(() => beacon.state.global.totalPendingRequests(), { timeout: 30_000, interval: 100 }).toBe(0n)
    } finally {
      await stop()
    }
    expect(await Promise.all(callers.map((caller) => caller.state.global.totalFulfilled()))).toEqual(
      callers.map(() => 64n),
    )
    const completed = logs.filter((log) => log.msg === 'Request completed').map((log) => String(log.requestId))
    expect(new Set(completed).size).toBe(512)
    expect(completed).toHaveLength(512)
    expect(logs.filter((log) => log.level >= 50)).toEqual([])
    // A proof grouped with 15 fulfillments needs no op-ups, so it cost 2 fees. The requests share the rest to the last
    // microALGO, though it does not divide evenly.
    const received = await Promise.all(callers.map(async (caller) => (await balance(caller.appAddress)) - 100_000n))
    expect(received.reduce((sum, amount) => sum + amount)).toBe(512n * (costs.boxMbr + PROOF_FEE) - 2_000n)
    expect(await balance(beacon.appAddress)).toBe(100_000n)
  }, 60_000)

  test('requesters whose callbacks always fail do not stop a daemon from serving the rest of the round', async () => {
    const setup = await setupWith()
    const { beacon } = setup
    const rejecting = await Promise.all(Array.from({ length: 6 }, () => setup.newCaller(1)))
    for (const caller of rejecting) await caller.send.configure({ args: { rejectCallback: true, callbackHashes: 0 } })
    const good = await setup.newCaller(20)
    const round = (await setup.lastRound()) + 6n
    await setup.requestOn(round, [...rejecting, good], 1)
    await setup.requestOn(round, [good], 19)
    const { logs, start, waitFor, stop } = daemons()
    try {
      start(await daemonEnv(setup))
      await waitFor('daemon started')
      await setup.advanceTo(round)
      await expect.poll(() => good.state.global.totalFulfilled(), { timeout: 30_000, interval: 100 }).toBe(20n)
      await expect.poll(() => logs.filter((log) => log.msg === 'Request failed').length).toBeGreaterThanOrEqual(6)
    } finally {
      await stop()
    }
    expect(await beacon.state.global.totalPendingRequests()).toBe(6n)
    expect(logs.filter((log) => log.msg === 'Proof failed')).toEqual([])
  }, 60_000)

  test('requests whose delivery misses its validity window are delivered later, not reported as failed', async () => {
    const setup = await setupWith()
    const caller = await setup.newCaller(20)
    const round = (await setup.lastRound()) + 6n
    await setup.requestOn(round, [caller], 20)
    const proxy = await algodProxy()
    const { logs, start, stop } = daemons()
    const logged = (msg: string) => logs.filter((log) => log.msg === msg)
    try {
      start({ ...(await daemonEnv(setup)), ALGOD_PORT: proxy.port, LOG_LEVEL: 'debug' })
      const before = await setup.advanceTo(round - 1n)
      await expect.poll(() => logged('Polled').some((log) => BigInt(log.lastRound!) >= before)).toBe(true)
      // The 5 requests that do not fit in the proof's group may land within 3 rounds. Pass those while algod is slow.
      proxy.setFaults(() => 'slow')
      await setup.advanceTo(round + 5n)
      proxy.setFaults(() => undefined)
      await expect.poll(() => caller.state.global.totalFulfilled(), { timeout: 30_000, interval: 100 }).toBe(20n)
      await expect.poll(() => logged('Request completed').length).toBe(20)
      expect(logged('Request failed')).toEqual([])
      // They did miss it.
      expect(logged('Fulfilling behind the proof failed; retrying after it')).not.toEqual([])
    } finally {
      await stop().finally(proxy.close)
    }
  }, 60_000)

  test('two competing daemons serve each request once, and both keep running', async () => {
    const setup = await setupWith()
    const caller = await setup.newCaller(40)
    const { logs, start, stop } = daemons()
    try {
      start(await daemonEnv(setup))
      start(await daemonEnv(setup))
      await expect.poll(() => logs.filter((log) => log.msg.includes('daemon started')).length).toBe(2)
      for (const total of [20n, 40n]) {
        const round = (await setup.lastRound()) + 4n
        await setup.requestOn(round, [caller], 20)
        await setup.advanceTo(round)
        await expect.poll(() => caller.state.global.totalFulfilled(), { timeout: 30_000, interval: 100 }).toBe(total)
      }
    } finally {
      // Also asserts that both daemons are still up and exit cleanly.
      await stop()
    }
    expect(await setup.beacon.state.global.totalPendingRequests()).toBe(0n)
    expect(await setup.beacon.state.global.totalProofs()).toBe(2n)
    expect(await balance(setup.beacon.appAddress)).toBe(100_000n)
  }, 60_000)

  test('a callback too heavy to share a proof group is still delivered', async () => {
    const setup = await setupWith()
    const caller = await setup.newCaller(12)
    // About 1,000 opcodes: more than one callback adds to its group, less than a fulfillment alone provides.
    await caller.send.configure({ args: { rejectCallback: false, callbackHashes: 20 } })
    const { logs, start, waitFor, stop } = daemons()
    try {
      start(await daemonEnv(setup))
      await waitFor('daemon started')
      const round = (await setup.lastRound()) + 5n
      await setup.requestOn(round, [caller], 12)
      await setup.advanceTo(round)
      await expect
        .poll(() => caller.state.global.totalFulfilled(), {
          timeout: 30_000,
          interval: 100,
          message: JSON.stringify(logs.filter((log) => log.level >= 40)),
        })
        .toBe(12n)
    } finally {
      await stop()
    }
    expect(await setup.beacon.state.global.totalPendingRequests()).toBe(0n)
  }, 60_000)

  test('a slow algod delays but does not duplicate or lose deliveries', async () => {
    const setup = await setupWith()
    const caller = await setup.newCaller(48)
    const proxy = await algodProxy(100)
    const { logs, start, waitFor, stop } = daemons()
    try {
      start({ ...(await daemonEnv(setup)), ALGOD_PORT: proxy.port })
      await waitFor('daemon started')
      // Three rounds back to back, faster than the daemon polls.
      const round = (await setup.lastRound()) + 6n
      for (const target of [round, round + 1n, round + 2n]) await setup.requestOn(target, [caller], 16)
      await setup.advanceTo(round + 2n)
      await expect.poll(() => caller.state.global.totalFulfilled(), { timeout: 30_000, interval: 100 }).toBe(48n)
      await expect.poll(() => logs.filter((log) => log.msg === 'Request completed').length).toBe(48)
    } finally {
      await stop().finally(proxy.close)
    }
    expect(logs.filter((log) => log.level >= 50)).toEqual([])
    expect(await setup.beacon.state.global.totalProofs()).toBe(3n)
  }, 60_000)

  /** Serves four rounds of 20 requests each while algod misbehaves; one failing round must not stop the rest. */
  async function serveThrough(env: Record<string, string>, misbehave: () => void) {
    const setup = await setupWith({ capacity: 200n })
    const caller = await setup.newCaller(80)
    const { logs, start, waitFor, stop } = daemons()
    try {
      start({ ...(await daemonEnv(setup)), ...env })
      await waitFor('daemon started')
      misbehave()
      for (let served = 20n; served <= 80n; served += 20n) {
        const round = (await setup.lastRound()) + 4n
        await setup.requestOn(round, [caller], 20)
        await setup.advanceTo(round)
        // LocalNet only makes blocks for transactions: keep them coming, as retries wait for the next one.
        await expect
          .poll(
            async () => {
              const fulfilled = await caller.state.global.totalFulfilled()
              if (fulfilled !== served) await setup.advanceTo((await setup.lastRound()) + 1n)
              return fulfilled
            },
            { timeout: 15_000, interval: 1_000, message: JSON.stringify(logs.filter((log) => log.level >= 40)) },
          )
          .toBe(served)
      }
    } finally {
      await stop()
    }
    expect(await setup.beacon.state.global.totalPendingRequests()).toBe(0n)
    expect(await setup.beacon.state.global.totalProofs()).toBe(4n)
    // Nothing was paid for twice: the beacon keeps only its own minimum balance.
    expect(await balance(setup.beacon.appAddress)).toBe(100_000n)
  }

  test.each(['slow', 'busy', 'silent', 'dropped', 'answer lost'] as const)(
    'a daemon keeps delivering while every fifth algod request is %s',
    async (fault) => {
      const proxy = await algodProxy()
      await serveThrough({ ALGOD_PORT: proxy.port }, () =>
        proxy.setFaults((n) => (n % 5 === 4 ? fault : undefined)),
      ).finally(proxy.close)
    },
    90_000,
  )

  test('a daemon carries on with its fallback node when the main one goes silent', async () => {
    const proxy = await algodProxy()
    await serveThrough(
      {
        ALGOD_PORT: proxy.port,
        ALGOD_FALLBACK_SERVERS: 'http://127.0.0.1:4001',
        ALGOD_FALLBACK_TOKENS: 'a'.repeat(64),
      },
      () => proxy.setFaults(() => 'silent'),
    ).finally(proxy.close)
  }, 90_000)
})
