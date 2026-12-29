import { RandomnessBeaconFactory } from '../artifacts/randomness_beacon/RandomnessBeaconClient'
import { BEACON_FUNDING, checkSettings, connect, findExisting, readSettings, setOutputs } from './deploy-config'

/**
 * Read-only checks around a deployment, needing DEPLOYER_ADDRESS but no mnemonic:
 * `plan` reports what deploying this build would do; `verify <app ID>` checks the deployed app against this build.
 */
export async function run([command, appIdArg]: string[]) {
  const settings = readSettings()
  const creator = process.env.DEPLOYER_ADDRESS?.trim()
  if (!creator) throw new Error('DEPLOYER_ADDRESS is required')
  const { algorand, appName, updatable } = await connect()
  const factory = algorand.client.getTypedAppFactory(RandomnessBeaconFactory, { defaultSender: creator })
  const build = await factory.appFactory.compile({ updatable })
  // Puya's own bytecode is the immutable build, so it catches an algod node that assembles something else.
  if (!updatable && !Buffer.from(factory.appSpec.byteCode!.approval, 'base64').equals(build.approvalProgram)) {
    throw new Error('algod assembled different bytes from the tested artifact')
  }
  const runsThisBuild = async (appId: bigint) => {
    const app = await algorand.app.getById(appId)
    return (
      Buffer.from(app.approvalProgram).equals(build.approvalProgram) &&
      Buffer.from(app.clearStateProgram).equals(build.clearStateProgram)
    )
  }

  if (command === 'plan') {
    const existing = await findExisting(algorand, creator, appName)
    if (existing && (await runsThisBuild(existing.appId))) {
      await checkSettings(factory.getAppClientById({ appId: existing.appId }), settings)
      setOutputs({ operation: 'nothing' })
      console.log(`No change: app ${existing.appId} already runs this build.`)
      return
    }
    if (existing && updatable) {
      setOutputs({ operation: 'update' })
      console.log(`Would UPDATE app ${existing.appId} in place.`)
      return
    }
    const { ints, bytes } = factory.appSpec.state.schema.global
    const pages = Math.ceil((build.approvalProgram.length + build.clearStateProgram.length) / 2048)
    // Creator min balance for the app, the beacon's own funding, and two transaction fees.
    const needed = BigInt(100_000 * pages + 28_500 * ints + 50_000 * bytes) + BEACON_FUNDING + 2_000n
    const { balance, minBalance } = await algorand.account.getInformation(creator)
    const spendable = balance.microAlgo - minBalance.microAlgo
    if (spendable < needed) {
      throw new Error(`Deployer ${creator} can spend ${spendable} microALGO; a new app needs ${needed}`)
    }
    setOutputs({ operation: 'create' })
    console.log(
      `Would CREATE a new app${existing ? ` replacing ${existing.appId}, which stays live and unchanged` : ''}. ` +
        `Cost: ${needed} of ${spendable} spendable microALGO.`,
    )
    return
  }

  if (command === 'verify' && /^[1-9]\d*$/.test(appIdArg ?? '')) {
    const appId = BigInt(appIdArg)
    const client = factory.getAppClientById({ appId })
    const actualCreator = (await algorand.app.getById(appId)).creator.toString()
    if (actualCreator !== creator) throw new Error(`App ${appId} was created by ${actualCreator}, not ${creator}`)
    if (!(await runsThisBuild(appId))) throw new Error(`App ${appId} does not run this build`)
    const state = await checkSettings(client, settings)
    const { balance } = await algorand.account.getInformation(client.appAddress)
    if (balance.microAlgo < BEACON_FUNDING) throw new Error(`App ${appId} holds only ${balance.microAlgo} microALGO`)
    // Executes the deployed program through its router; simulated, so it needs no signature and sends nothing.
    const { returns } = await client
      .newGroup()
      .getCosts({ args: [] })
      .manager({ args: [] })
      .pauser({ args: [] })
      .simulate({ skipSignatures: true })
    const [costs, manager, pauser] = returns
    if (!costs?.boxMbr) throw new Error(`App ${appId} did not answer getCosts()`)
    console.log(
      `Verified app ${appId}: ${updatable ? 'updatable' : 'immutable'}, manager ${manager}, pauser ${pauser}, ` +
        `${state.totalPendingRequests} pending, request cost ${costs.fees} + ${costs.boxMbr} microALGO.`,
    )
    return
  }
  throw new Error('Usage: check-deployment.ts plan | verify <app ID>')
}

if (require.main === module) {
  run(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
