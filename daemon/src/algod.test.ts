import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test, type TestContext } from 'node:test'
import { connect, expired, retrying, transient } from './algod'

type Handler = (request: IncomingMessage, response: ServerResponse, call: number) => void

/** A stand-in algod; `calls` lists the paths it was asked for. */
async function node(t: TestContext, handle: Handler) {
  const calls: string[] = []
  const server = createServer((request, response) => handle(request, response, calls.push(request.url!)))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { calls, config: { server: url, token: url } }
}
const reply = (response: ServerResponse, body: unknown, status = 200) => {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}
const status = (round: number) => ({ 'last-round': round, 'catchup-time': 0, 'last-version': '', 'next-version': '' })
const params = (genesis: number) => ({
  'consensus-version': '',
  fee: 0,
  'genesis-hash': Buffer.alloc(32, genesis).toString('base64'),
  'genesis-id': 'test',
  'last-round': 1,
  'min-fee': 1000,
})
const isParams = (request: IncomingMessage) => request.url === '/v2/transactions/params'

test('a dropped connection, an overloaded server and a silent one are all asked again', async (t) => {
  for (const fault of [
    (response: ServerResponse) => response.destroy(),
    (response: ServerResponse) => reply(response, { message: 'busy' }, 503),
    () => {}, // never answers
  ]) {
    const { calls, config } = await node(t, (_, response, call) =>
      call <= 2 ? fault(response) : reply(response, status(7)),
    )
    const algod = await connect([config])
    const started = Date.now()
    assert.equal((await algod.status().do()).lastRound, 7n)
    assert.equal(calls.length, 3)
    assert.ok(Date.now() - started < 2_500) // under a block
  }
})

test('gives up on a node that stays down, and repeats no request the node refused', async (t) => {
  const down = await node(t, (_, response) => response.destroy())
  const algod = await connect([down.config])
  await assert.rejects(algod.status().do(), (err) => transient(err))
  assert.equal(down.calls.length, 6)

  const refusing = await node(t, (_, response) => reply(response, { message: 'no such app' }, 404))
  await assert.rejects((await connect([refusing.config])).getApplicationByID(1).do(), /404/)
  assert.equal(refusing.calls.length, 1)
})

test('sending again transactions the node already has succeeds', async (t) => {
  const { calls, config } = await node(t, (_, response, call) => {
    if (call === 1) response.destroy() // accepted, but the answer was lost
    else reply(response, { message: 'TransactionPool.Remember: transaction already in ledger: ABC' }, 400)
  })
  await (await connect([config])).sendRawTransaction(new Uint8Array([1])).do()
  assert.deepEqual(calls, ['/v2/transactions', '/v2/transactions'])
})

test('uses every node: the first new block wins, transactions go to all, and a dead node costs little', async (t) => {
  const behind = await node(t, (request, response) => {
    if (isParams(request)) return reply(response, params(1))
    if (request.method === 'POST') return reply(response, { message: 'txn dead: round 9 outside of 10--20' }, 400)
    reply(response, status(5)) // stuck
  })
  let dead = false
  const good = await node(t, (request, response) => {
    if (dead) return response.destroy()
    if (isParams(request)) return reply(response, params(1))
    if (request.method === 'POST') return reply(response, { txId: 'ABC' })
    reply(response, status(9))
  })
  const algod = await connect([behind.config, good.config])
  assert.equal((await algod.statusAfterBlock(8).do()).lastRound, 9n)
  // The node that showed the block now answers reads, not the one that is stuck.
  assert.equal((await algod.status().do()).lastRound, 9n)
  await algod.sendRawTransaction(new Uint8Array([1])).do()
  for (const { calls } of [behind, good]) assert.ok(calls.includes('/v2/transactions'))
  dead = true
  assert.equal((await algod.status().do()).lastRound, 5n)
})

test('waiting for a block that never comes reports the current status, or that no node answers', async (t) => {
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort(new DOMException('', 'TimeoutError')))
  const quiet = await node(t, (_, response) => reply(response, status(5)))
  const algod = await connect([quiet.config])
  // Every attempt times out here, the status request included.
  await assert.rejects(algod.statusAfterBlock(5).do(), (err) => transient(err))
  t.mock.restoreAll()
  assert.equal((await algod.statusAfterBlock(5).do()).lastRound, 5n)
})

test('connect refuses nodes on different networks and leaves out one it cannot check', async (t) => {
  const answer = (genesis: number) => (request: IncomingMessage, response: ServerResponse) =>
    reply(response, isParams(request) ? params(genesis) : status(3))
  const [one, same, other] = [await node(t, answer(1)), await node(t, answer(1)), await node(t, answer(2))]
  await assert.rejects(connect([one.config, other.config]), /different networks/)

  const down = await node(t, (_, response) => response.destroy())
  const algod = await connect([down.config, one.config, same.config])
  const asked = down.calls.length
  assert.equal((await algod.statusAfterBlock(2).do()).lastRound, 3n)
  assert.equal(down.calls.length, asked)
  await assert.rejects(connect([down.config, down.config]), /No algod node answered/)
})

test("transient and expired tell the node's faults and late sends from the transaction's own", () => {
  const simulated = (message: string) =>
    Object.assign(new Error('Runtime error when executing Beacon'), {
      cause: new Error(`Error resolving execution info via simulate in transaction 0: ${message}`),
    })
  assert.equal(transient(simulated('txn dead: round 187 outside of 188--198')), true) // the node is behind
  assert.equal(transient(simulated('txn dead: round 199 outside of 188--198')), false) // too late
  assert.equal(expired(simulated('txn dead: round 199 outside of 188--198')), true)
  assert.equal(expired(simulated('txn dead: round 187 outside of 188--198')), false)
  assert.equal(expired(simulated('logic eval error: err opcode executed. "ERR:Paused"')), false)
  assert.equal(transient(simulated('logic eval error: err opcode executed. "ERR:Paused"')), false)
  assert.equal(transient(new Error('Transaction rejected: overspend')), false)
  const refused = Object.assign(new Error('failed to retrieve information from the ledger'), {
    response: { status: 404 },
  })
  assert.equal(transient(refused), true)
})

test('retrying repeats only retryable failures', async () => {
  let calls = 0
  const failing = (message: string) => async () => {
    if (++calls < 3) throw new Error(message)
    return calls
  }
  assert.equal(await retrying(failing('txn dead: round 1 outside of 2--5')), 3)
  calls = 0
  await assert.rejects(retrying(failing('ERR:RoundNotProven')), /RoundNotProven/)
  assert.equal(calls, 1)
  calls = 0
  assert.equal(await retrying(failing('ERR:RoundNotProven'), () => true), 3)
})
