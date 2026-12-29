import { AlgorandClient, indexer as indexerLookup, microAlgo } from '@algorandfoundation/algokit-utils'
import { appendFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { RandomnessBeaconClient, RandomnessBeaconFactory } from '../artifacts/randomness_beacon/RandomnessBeaconClient'

/** What the app account holds for itself: its min balance plus op-up headroom. */
export const BEACON_FUNDING = 1_000_000n

/** Reads a positive uint64 env var, falling back to `fallback` when unset. */
function envUint(name: string, fallback: bigint): bigint {
  const value = process.env[name]?.trim()
  if (value === undefined) return fallback
  if (!/^[1-9]\d*$/.test(value) || BigInt(value) > 0xffffffffffffffffn) {
    throw new Error(`${name} must be a positive uint64 (1–18446744073709551615)`)
  }
  return BigInt(value)
}

/** Creation settings from the environment, validated before any network access. */
export function readSettings() {
  const encodedKey = process.env.VRF_KEYPAIR_PUBLIC_KEY?.trim() ?? ''
  const publicKey = Buffer.from(encodedKey, 'base64')
  if (
    publicKey.length !== 32 ||
    ![publicKey.toString('base64'), publicKey.toString('base64').replace(/=$/, '')].includes(encodedKey)
  ) {
    throw new Error('VRF_KEYPAIR_PUBLIC_KEY must be a base64 32-byte VRF public key')
  }
  return {
    publicKey,
    limits: {
      maxPendingRequests: envUint('MAX_PENDING_REQUESTS', 128n),
      maxFutureRounds: envUint('MAX_FUTURE_ROUNDS', 100n),
      // A longer timeout delays cancellation after the block seed is no longer readable.
      staleRequestTimeout: envUint('STALE_REQUEST_TIMEOUT', 1000n),
    },
  }
}

/** Connects, refusing an unexpected network or an Indexer that could still miss this deployer's latest app. */
export async function connect() {
  const algorand = AlgorandClient.fromEnvironment()
  const { algod, indexer } = algorand.client
  const network = await algorand.client.network()
  const expected = process.env.EXPECTED_GENESIS_HASH?.trim()
  if (expected && network.genesisHash !== expected) {
    throw new Error(`Wrong network: ${network.genesisId} (${network.genesisHash}), expected ${expected}`)
  }
  const { lastRound } = await algod.status().do()
  for (let tries = 0; (await indexer.makeHealthCheck().do()).round < lastRound; tries++) {
    if (tries === 60) throw new Error(`Indexer has not reached round ${lastRound}; its app lookup may be stale`)
    await sleep(1000)
  }
  return {
    algorand,
    appName: process.env.BEACON_APP_NAME?.trim() || 'RandomnessBeacon',
    // DEPLOY_IMMUTABLE lets LocalNet rehearse a TestNet deployment. It can only make a deployment immutable.
    updatable: network.isLocalNet && process.env.DEPLOY_IMMUTABLE !== 'true',
  }
}

/** The live app AlgoKit would reuse. Throws if Indexer is missing an app that algod says this creator has. */
export async function findExisting(algorand: AlgorandClient, creator: string, appName: string) {
  const { algod, indexer } = algorand.client
  const { createdApps = [] } = await algod.accountInformation(creator).do()
  const newest = createdApps.reduce((max, { id }) => (id > max ? id : max), 0n)
  if (newest) {
    const indexed = await indexerLookup.lookupAccountCreatedApplicationByAddress(indexer, creator)
    if (!indexed.some(({ id }) => id === newest)) {
      throw new Error(`Indexer does not list app ${newest} for ${creator} yet; deploying now could duplicate it`)
    }
  }
  const { apps } = await algorand.appDeployer.getCreatorAppsByName(creator)
  const app = apps[appName]
  return app && !app.deleted ? app : undefined
}

/** Throws if the app's stored settings differ: creation settings never reconfigure an existing app. */
export async function checkSettings(
  appClient: RandomnessBeaconClient,
  { publicKey, limits }: ReturnType<typeof readSettings>,
) {
  const state = await appClient.state.global.getAll()
  const mismatches = Object.entries(limits)
    .filter(([name, value]) => state[name as keyof typeof limits] !== value)
    .map(([name]) => name)
  const storedKey = state.publicKey?.asByteArray()
  if (!storedKey || !publicKey.equals(storedKey)) mismatches.unshift('publicKey')
  if (mismatches.length) {
    throw new Error(
      `Beacon ${appClient.appId} configuration mismatch: ${mismatches.join(', ')}. ` +
        'Creation settings do not reconfigure an existing app; use its original settings or deploy a new beacon.',
    )
  }
  return state
}

/** Exposes values to later GitHub Actions steps; does nothing elsewhere. */
export function setOutputs(values: Record<string, unknown>) {
  if (!process.env.GITHUB_OUTPUT) return
  for (const [name, value] of Object.entries(values)) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`)
}

/**
 * Idempotently deploys the beacon for DEPLOYER (who becomes its manager).
 * Localnet deploys are updatable and update in place; elsewhere the app is immutable and a code change deploys a
 * new app instead (see TMPL_UPDATABLE in contract.algo.ts).
 */
export async function deploy() {
  console.log('=== Deploying RandomnessBeacon ===')
  const settings = readSettings()
  const { algorand, appName, updatable } = await connect()
  const deployer = await algorand.account.fromEnvironment('DEPLOYER')
  const expectedDeployer = process.env.DEPLOYER_ADDRESS?.trim()
  if (expectedDeployer && deployer.addr.toString() !== expectedDeployer) {
    throw new Error(`DEPLOYER_MNEMONIC is for ${deployer.addr}, but DEPLOYER_ADDRESS is ${expectedDeployer}`)
  }
  await findExisting(algorand, deployer.addr.toString(), appName) // deploy() reuses this lookup from its cache

  const factory = algorand.client.getTypedAppFactory(RandomnessBeaconFactory, {
    defaultSender: deployer.addr,
    version: process.env.DEPLOY_VERSION || undefined, // recorded in the creation transaction's note
  })
  const { appClient, result } = await factory.deploy({
    appName,
    updatable,
    onUpdate: updatable ? 'update' : 'append',
    onSchemaBreak: 'append',
    createParams: {
      method: 'createApplication(byte[32],uint64,uint64,uint64)void',
      args: { publicKey: settings.publicKey, ...settings.limits },
    },
    updateParams: { method: 'updateApplication', args: [] },
  })
  // Report the app before anything below can fail, so a half-finished deployment is never lost.
  const txId = 'transaction' in result ? result.transaction.txID() : ''
  setOutputs({ app_id: appClient.appId, operation: result.operationPerformed, tx_id: txId })
  console.log(`Operation: ${result.operationPerformed} ${txId}`)

  await checkSettings(appClient, settings)

  // Top up rather than fund only on creation, so a rerun repairs a deployment whose funding failed.
  const { balance } = await algorand.account.getInformation(appClient.appAddress)
  if (balance.microAlgo < BEACON_FUNDING) {
    await algorand.send.payment({
      amount: microAlgo(BEACON_FUNDING - balance.microAlgo),
      sender: deployer.addr,
      receiver: appClient.appAddress,
    })
  }
  console.log(`RandomnessBeacon app ID: ${appClient.appId} (${updatable ? 'updatable' : 'immutable'})`)
  return appClient
}
