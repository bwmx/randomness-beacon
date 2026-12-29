import { algos } from '@algorandfoundation/algokit-utils'
import { algorandFixture } from '@algorandfoundation/algokit-utils/testing'
import { generateAccount, secretKeyToMnemonic, type Account } from 'algosdk'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest'
import { RandomnessBeaconClient, RandomnessBeaconFactory } from '../artifacts/randomness_beacon/RandomnessBeaconClient'

const localnet = algorandFixture()
beforeEach(localnet.newScope)

const publicKey = Buffer.alloc(32, 1)
const limits = { maxPendingRequests: 7n, maxFutureRounds: 40n, staleRequestTimeout: 50n }
let tempDir: string
beforeAll(() => {
  tempDir = mkdtempSync(path.join(tmpdir(), 'beacon-deploy-'))
})
afterAll(() => rmSync(tempDir, { recursive: true, force: true }))

/** Runs the deployment scripts the way the workflows do, as separate processes that share nothing but the chain. */
function cli(account: Account, extraEnv: Record<string, string> = {}) {
  const outputFile = path.join(tempDir, account.addr.toString())
  const env = {
    ...process.env,
    ALGOD_SERVER: 'http://localhost',
    ALGOD_PORT: '4001',
    ALGOD_TOKEN: 'a'.repeat(64),
    INDEXER_SERVER: 'http://localhost',
    INDEXER_PORT: '8980',
    INDEXER_TOKEN: 'a'.repeat(64),
    DEPLOYER_ADDRESS: account.addr.toString(),
    VRF_KEYPAIR_PUBLIC_KEY: publicKey.toString('base64'),
    MAX_PENDING_REQUESTS: '7',
    MAX_FUTURE_ROUNDS: '40',
    STALE_REQUEST_TIMEOUT: '50',
    GITHUB_OUTPUT: '',
    ...extraEnv,
  }
  const run = (args: string[], overrides: Record<string, string>) => {
    const result = spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', ...args], {
      env: { ...env, ...overrides },
      encoding: 'utf8',
      timeout: 60_000,
    })
    expect(result.error).toBeUndefined()
    return result
  }
  return {
    /** `plan` and `verify` get no mnemonic: they must work without one. */
    check: (args: string[], overrides = {}) =>
      run(['smart_contracts/randomness_beacon/check-deployment.ts', ...args], overrides),
    deploy: (overrides = {}) => {
      rmSync(outputFile, { force: true })
      return run(['smart_contracts/index.ts', 'randomness_beacon'], {
        DEPLOYER_MNEMONIC: secretKeyToMnemonic(account.sk),
        GITHUB_OUTPUT: outputFile,
        ...overrides,
      })
    },
    /** What the last deploy handed to later workflow steps. */
    outputs: () =>
      Object.fromEntries(
        readFileSync(outputFile, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      ) as Record<'app_id' | 'operation' | 'tx_id', string>,
  }
}

const info = (address: Parameters<typeof localnet.context.algorand.account.getInformation>[0]) =>
  localnet.context.algorand.account.getInformation(address)
const createdApps = async (address: Account['addr']) => (await info(address)).createdApps?.length ?? 0

test('LocalNet deployment creates, reuses at once, and rejects changed creation settings', async () => {
  const { algorand, testAccount } = localnet.context
  const { deploy, outputs } = cli(testAccount)
  const created = deploy()
  expect(created.status, created.stderr).toBe(0)
  const appId = BigInt(created.stdout.match(/RandomnessBeacon app ID: (\d+) \(updatable\)/)![1])
  expect(outputs()).toMatchObject({ app_id: String(appId), operation: 'create' })
  const beacon = new RandomnessBeaconClient({ algorand, appId })
  const state = await beacon.state.global.getAll()
  expect(state.publicKey?.asByteArray()).toEqual(Uint8Array.from(publicKey))
  expect(state).toMatchObject(limits)
  expect((await info(beacon.appAddress)).balance.microAlgo).toBe(1_000_000n)

  // No wait here: the script itself must not act on an Indexer that lags algod.
  const repeated = deploy()
  expect(repeated.status, repeated.stderr).toBe(0)
  expect(outputs()).toEqual({ app_id: String(appId), operation: 'nothing', tx_id: '' })
  expect((await info(beacon.appAddress)).balance.microAlgo).toBe(1_000_000n)

  const mismatched = deploy({
    VRF_KEYPAIR_PUBLIC_KEY: Buffer.alloc(32, 2).toString('base64'),
    MAX_PENDING_REQUESTS: '8',
    MAX_FUTURE_ROUNDS: '41',
    STALE_REQUEST_TIMEOUT: '51',
  })
  expect(mismatched.status).toBe(1)
  expect(mismatched.stderr).toContain(
    `Beacon ${appId} configuration mismatch: publicKey, maxPendingRequests, maxFutureRounds, staleRequestTimeout`,
  )
  expect(await beacon.state.global.getAll()).toEqual(state)
  expect(await createdApps(testAccount.addr)).toBe(1)
}, 120_000)

test('release rehearsal: plan, deploy, verify, then the same release again changes nothing', async () => {
  const { algorand, testAccount } = localnet.context
  const { genesisHash } = await algorand.client.network()
  const { check, deploy, outputs } = cli(testAccount, { DEPLOY_IMMUTABLE: 'true', EXPECTED_GENESIS_HASH: genesisHash })
  const spendable = async () => {
    const { balance, minBalance } = await info(testAccount.addr)
    return balance.microAlgo - minBalance.microAlgo
  }

  const planned = check(['plan'])
  expect(planned.status, planned.stderr).toBe(0)
  const cost = BigInt(planned.stdout.match(/Would CREATE a new app\. Cost: (\d+) of/)![1])
  expect(await createdApps(testAccount.addr)).toBe(0)

  const before = await spendable()
  const created = deploy()
  expect(created.status, created.stderr).toBe(0)
  expect(before - (await spendable())).toBe(cost)
  const { app_id: appId, operation, tx_id: txId } = outputs()
  expect(operation).toBe('create')
  expect(txId).toMatch(/^[A-Z2-7]{52}$/)
  expect(created.stdout).toContain(`RandomnessBeacon app ID: ${appId} (immutable)`)

  const verified = check(['verify', appId])
  expect(verified.status, verified.stderr).toBe(0)
  expect(verified.stdout).toContain(`Verified app ${appId}: immutable, manager ${testAccount.addr}`)
  const beacon = new RandomnessBeaconClient({ algorand, appId: BigInt(appId), defaultSender: testAccount.addr })
  await expect(beacon.send.update.updateApplication({ args: [], updatable: true })).rejects.toThrow('ERR:NotUpdatable')

  const replanned = check(['plan'])
  expect(replanned.status, replanned.stderr).toBe(0)
  expect(replanned.stdout).toContain(`No change: app ${appId} already runs this build.`)
  const repeated = deploy()
  expect(repeated.status, repeated.stderr).toBe(0)
  expect(outputs()).toEqual({ app_id: appId, operation: 'nothing', tx_id: '' })
  expect((await info(beacon.appAddress)).balance.microAlgo).toBe(1_000_000n)

  // Changed settings can't reach an existing app, so the plan stops the release before it deploys.
  const changed = check(['plan'], { MAX_PENDING_REQUESTS: '8' })
  expect(changed.status).toBe(1)
  expect(changed.stderr).toContain(`Beacon ${appId} configuration mismatch: maxPendingRequests`)
  expect(await createdApps(testAccount.addr)).toBe(1)
}, 180_000)

test('a changed program gets a new app and leaves the old one untouched', async () => {
  const { algorand, testAccount } = localnet.context
  const { check, deploy, outputs } = cli(testAccount)
  // The updatable build differs from the immutable one, so it stands in for the previous release.
  const first = deploy()
  expect(first.status, first.stderr).toBe(0)
  const oldId = BigInt(outputs().app_id)
  const oldApp = await algorand.app.getById(oldId)

  const immutable = { DEPLOY_IMMUTABLE: 'true' }
  const planned = check(['plan'], immutable)
  expect(planned.status, planned.stderr).toBe(0)
  expect(planned.stdout).toContain(`Would CREATE a new app replacing ${oldId}, which stays live and unchanged.`)
  const second = deploy(immutable)
  expect(second.status, second.stderr).toBe(0)
  const newId = BigInt(outputs().app_id)
  expect(newId).toBeGreaterThan(oldId)
  expect(outputs().operation).toBe('create')
  expect(await algorand.app.getById(oldId)).toEqual(oldApp)

  expect(check(['verify', String(newId)], immutable).status).toBe(0)
  const wrongBuild = check(['verify', String(oldId)], immutable)
  expect(wrongBuild.status).toBe(1)
  expect(wrongBuild.stderr).toContain(`App ${oldId} does not run this build`)
}, 180_000)

test('a rerun funds an app whose funding payment failed', async () => {
  const { algorand, testAccount } = localnet.context
  const { check, deploy, outputs } = cli(testAccount, { DEPLOY_IMMUTABLE: 'true' })
  const { appClient } = await algorand.client
    .getTypedAppFactory(RandomnessBeaconFactory, { defaultSender: testAccount.addr })
    .deploy({
      updatable: false,
      createParams: {
        method: 'createApplication(byte[32],uint64,uint64,uint64)void',
        args: { publicKey, ...limits },
      },
    })
  const appId = String(appClient.appId)
  const unfunded = check(['verify', appId])
  expect(unfunded.status).toBe(1)
  expect(unfunded.stderr).toContain(`App ${appId} holds only 0 microALGO`)

  const repaired = deploy()
  expect(repaired.status, repaired.stderr).toBe(0)
  expect(outputs()).toMatchObject({ app_id: appId, operation: 'nothing' })
  expect((await info(appClient.appAddress)).balance.microAlgo).toBe(1_000_000n)
  expect(check(['verify', appId]).status).toBe(0)
}, 120_000)

test('wrong network, wrong deployer and an unfunded deployer all stop before anything is created', async () => {
  const { algorand, testAccount } = localnet.context
  const { check, deploy } = cli(testAccount, { DEPLOY_IMMUTABLE: 'true' })
  const stranger = generateAccount()

  const wrongNetwork = { EXPECTED_GENESIS_HASH: 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=' }
  for (const result of [check(['plan'], wrongNetwork), deploy(wrongNetwork)]) {
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Wrong network')
  }
  const wrongDeployer = deploy({ DEPLOYER_ADDRESS: stranger.addr.toString() })
  expect(wrongDeployer.status).toBe(1)
  expect(wrongDeployer.stderr).toContain(`but DEPLOYER_ADDRESS is ${stranger.addr}`)
  expect(await createdApps(testAccount.addr)).toBe(0)

  // Funded, but short of what a new app costs.
  await algorand.send.payment({ sender: testAccount.addr, receiver: stranger.addr, amount: algos(1) })
  const poor = cli(stranger, { DEPLOY_IMMUTABLE: 'true' }).check(['plan'])
  expect(poor.status).toBe(1)
  expect(poor.stderr).toMatch(/can spend 900000 microALGO; a new app needs \d+/)
}, 120_000)
