import {
  abimethod,
  Application,
  arc4,
  Contract,
  Global,
  GlobalState,
  itxn,
  loggedAssert,
  op,
  Txn,
  uint64,
  urange,
} from '@algorandfoundation/algorand-typescript'
import { RandomnessBeacon } from '../contract.algo'
import { IRandomnessBeaconRequester, Randomness } from '../types.algo'

/** LocalNet fixture only: creates many requests on a chosen round from its own balance. Never deploy as a requester. */
export class LoadCaller extends Contract implements IRandomnessBeaconRequester {
  beaconApp = GlobalState<Application>({ key: 'beaconApp' })
  totalFulfilled = GlobalState<uint64>({ key: 'totalFulfilled', initialValue: 0 })
  rejectCallback = GlobalState<boolean>({ key: 'rejectCallback', initialValue: false })
  /* sha256 rounds each callback runs, about 40 opcodes apiece */
  callbackHashes = GlobalState<uint64>({ key: 'callbackHashes', initialValue: 0 })

  @abimethod({ onCreate: 'require' })
  createApplication(beaconApp: Application): void {
    this.beaconApp.value = beaconApp
  }

  configure(rejectCallback: boolean, callbackHashes: uint64): void {
    this.rejectCallback.value = rejectCallback
    this.callbackHashes.value = callbackHashes
  }

  /** Creates `count` requests on `round`, each paying the beacon `payment` microALGO; uses nonces from `nonce`. */
  requestMany(round: uint64, count: uint64, payment: uint64, nonce: uint64): void {
    for (const i of urange(count)) {
      arc4.abiCall<typeof RandomnessBeacon.prototype.createRequest>({
        appId: this.beaconApp.value,
        args: [
          new arc4.Address(Txn.sender),
          round,
          nonce + i,
          itxn.payment({ receiver: this.beaconApp.value.address, amount: payment, fee: 0 }),
        ],
        fee: 0,
      })
    }
  }

  cancel(requestId: uint64): uint64 {
    return arc4.abiCall<typeof RandomnessBeacon.prototype.cancelRequest>({
      appId: this.beaconApp.value,
      args: [requestId],
      fee: 0,
    }).returnValue
  }

  /** Spends opcode budget the rest of the group could have used, until at most `remaining` is left. */
  burn(remaining: uint64): void {
    while (Global.opcodeBudget > remaining) {}
  }

  fulfillRandomness(requestId: uint64, requesterAddress: arc4.Address, output: Randomness, _refund: uint64): void {
    loggedAssert(Global.callerApplicationId === this.beaconApp.value.id, 'UnauthorizedCallback')
    loggedAssert(!this.rejectCallback.value, 'TestCallbackRejected')
    let digest = output
    for (const _ of urange(this.callbackHashes.value)) digest = op.sha256(digest)
    loggedAssert(digest !== op.bzero(32), 'Unreachable')
    this.totalFulfilled.value += 1
  }
}
