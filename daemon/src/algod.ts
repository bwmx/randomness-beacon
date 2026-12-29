import { Algodv2 } from 'algosdk'
import { type BaseHTTPClient, type BaseHTTPClientResponse, URLTokenBaseHTTPClient } from 'algosdk/client'
import { setTimeout as sleep } from 'node:timers/promises'
import logger, { describe } from './logger'

/**
 * algod over one or more nodes, any of which may be slow, failing or behind. algokit's client has no timeouts (Node
 * waits five minutes for a silent server), does not retry dropped connections, and pauses for seconds between retries.
 */

/** One attempt is abandoned after this long; a healthy node answers in well under a second. */
const ATTEMPT_TIMEOUT_MS = 2_500
/** After this long without an answer, ask again without giving up on the first attempt. */
const HEDGE_MS = 700
/** Waiting for a block normally takes less than this; asking again costs nothing. */
const BLOCK_TIMEOUT_MS = 4_000
const MAX_ATTEMPTS = 6
/** How long `retrying` repeats a step: about one block. */
const RETRY_FOR_MS = 3_000
const RETRY_DELAY_MS = 300

const BLOCK_PATH = '/v2/status/wait-for-block-after/'
const SEND_PATH = '/v2/transactions'

export type Node = { server: string; port?: number; token: string }
type Response = BaseHTTPClientResponse
type Params = Record<string, string>
type Call = (node: URLTokenBaseHTTPClient, signal: AbortSignal) => Promise<Response>

/** An error's message and its causes'; algokit wraps algod's errors. */
const messages = (err: unknown): string =>
  err instanceof Error ? `${err.message} ${messages((err as { cause?: unknown }).cause)}` : ''

/** Nothing answered, or a server that is overloaded or rate limiting did. */
function unavailable(err: unknown): boolean {
  const { response, cause, name } = err as { response?: { status?: number }; cause?: unknown; name?: string }
  if (response?.status) return response.status >= 500 || response.status === 429 || response.status === 408
  return (
    (err instanceof TypeError && err.message === 'fetch failed') ||
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    (cause instanceof Error && unavailable(cause))
  )
}

/** How the ledger reports a transaction outside its validity window: the round, then the window's first and last. */
const DEAD = /txn dead: round (\d+) outside of (\d+)--(\d+)/

/** The chain has passed the transaction's validity window. Nothing is wrong with it: one with a new window can succeed. */
export function expired(err: unknown): boolean {
  const dead = DEAD.exec(messages(err))
  return !!dead && BigInt(dead[1]) > BigInt(dead[3])
}

/** The node is at fault (unavailable, or behind the round in question), not the request: repeating it can succeed. */
export function transient(err: unknown): boolean {
  const text = messages(err)
  // Simulation reports a round the node has not reached as the transaction failing, so check that first.
  const dead = DEAD.exec(text)
  if (dead) return BigInt(dead[1]) < BigInt(dead[2])
  if (/logic eval error|simulate in transaction/.test(text)) return false
  return /failed to retrieve information from the ledger|ledger does not have entry/.test(text) || unavailable(err)
}

/** Repeats an idempotent step for about a block while its failures are `retryable`. */
export async function retrying<T>(step: () => Promise<T>, retryable = transient): Promise<T> {
  const deadline = Date.now() + RETRY_FOR_MS
  for (;;) {
    try {
      return await step()
    } catch (err) {
      if (Date.now() >= deadline || !retryable(err)) throw err
      await sleep(RETRY_DELAY_MS)
    }
  }
}

class ResilientHttp implements BaseHTTPClient {
  /** Index of the node asked first: the one that last showed us a new block, so never one that is stuck. */
  private preferred = 0
  constructor(private readonly nodes: URLTokenBaseHTTPClient[]) {}

  /** Repeats `call` after a failure or a late answer, on the next node each time; the first answer wins. */
  private async hedged(call: Call): Promise<Response> {
    const done = new AbortController()
    try {
      return await new Promise<Response>((resolve, reject) => {
        let started = 0
        let failed = 0
        const attempt = () => {
          if (started >= MAX_ATTEMPTS || done.signal.aborted) return
          const node = this.nodes[(this.preferred + started++) % this.nodes.length]
          let hedge: NodeJS.Timeout | undefined = setTimeout(() => {
            hedge = undefined
            attempt()
          }, HEDGE_MS)
          call(node, AbortSignal.any([done.signal, AbortSignal.timeout(ATTEMPT_TIMEOUT_MS)])).then(
            (response) => {
              clearTimeout(hedge)
              resolve(response)
            },
            (err) => {
              if (unavailable(err) && ++failed < MAX_ATTEMPTS) {
                if (!hedge) return // its successor is already running
                clearTimeout(hedge)
                setTimeout(attempt, 50 * 2 ** failed)
              } else {
                clearTimeout(hedge)
                reject(err)
              }
            },
          )
        }
        attempt()
      })
    } finally {
      done.abort()
    }
  }

  /** Asks every node and takes the first that has a newer block; if none does for a while, the current status. */
  private async nextBlock(path: string, query?: Params, headers?: Params): Promise<Response> {
    const after = BigInt(path.slice(BLOCK_PATH.length))
    const done = new AbortController()
    const follow = async (node: URLTokenBaseHTTPClient, index: number) => {
      for (let attempt = 1; ; attempt++) {
        try {
          const signal = AbortSignal.any([done.signal, AbortSignal.timeout(BLOCK_TIMEOUT_MS)])
          const response = await node.get(path, query, headers, { signal })
          const round = /"last-round":\s*(\d+)/.exec(new TextDecoder().decode(response.body))
          if (round && BigInt(round[1]) > after) {
            this.preferred = index
            return response
          }
        } catch (err) {
          if (done.signal.aborted || !unavailable(err)) throw err
        }
        if (attempt >= MAX_ATTEMPTS) throw new Error('No new block')
        await sleep(Math.min(100 * 2 ** attempt, 500))
      }
    }
    try {
      return await Promise.any(this.nodes.map(follow))
    } catch {
      // No blocks are being made, or no node answers: this tells which.
      return await this.hedged((node, signal) => node.get('/v2/status', undefined, headers, { signal }))
    } finally {
      done.abort()
    }
  }

  get(path: string, query?: Params, headers?: Params): Promise<Response> {
    if (path.startsWith(BLOCK_PATH)) return this.nextBlock(path, query, headers)
    return this.hedged((node, signal) => node.get(path, query, headers, { signal }))
  }

  async post(path: string, data: Uint8Array, query?: Params, headers?: Params): Promise<Response> {
    const post: Call = (node, signal) => node.post(path, data, query, headers, { signal })
    if (path !== SEND_PATH) return this.hedged(post)
    // Send through every node. Repeating the same signed bytes is safe, and a node that has them already says so.
    const send: Call = (node, signal) =>
      post(node, signal).catch((err) => {
        if (!/already in ledger/.test(messages(err))) throw err
        return { body: new TextEncoder().encode('{"txId":""}'), status: 200, headers: {} }
      })
    try {
      return await Promise.any(this.nodes.map((node) => new ResilientHttp([node]).hedged(send)))
    } catch (err) {
      // A node that ran the transactions knows more than one that could not.
      const { errors } = err as AggregateError
      throw errors.find((error) => !transient(error)) ?? errors[0]
    }
  }

  delete(): Promise<Response> {
    throw new Error('algod has nothing to delete')
  }
}

/**
 * Connects to the nodes that answer. Those must be on one network: the daemon follows whichever shows a block first, so
 * one on another network would mislead it. A node that cannot be checked is therefore left out until the next start.
 */
export async function connect(nodes: Node[]): Promise<Algodv2> {
  const clients = nodes.map(
    ({ server, port, token }) => new URLTokenBaseHTTPClient({ 'X-Algo-API-Token': token }, server, port),
  )
  const algodOver = (over: URLTokenBaseHTTPClient[]) => new Algodv2(new ResilientHttp(over), '')
  if (clients.length === 1) return algodOver(clients)
  const checks = await Promise.allSettled(
    clients.map(async (client) => {
      const { genesisHash } = await algodOver([client]).getTransactionParams().do()
      return Buffer.from(genesisHash!).toString('base64')
    }),
  )
  const answering = checks.flatMap((check, i) => (check.status === 'fulfilled' ? [clients[i]] : []))
  if (new Set(checks.flatMap((check) => (check.status === 'fulfilled' ? [check.value] : []))).size > 1) {
    throw new Error('ALGOD_SERVER and ALGOD_FALLBACK_SERVERS are on different networks')
  }
  checks.forEach((check, i) => {
    if (check.status === 'fulfilled') return
    const context = { node: new URL(nodes[i].server).host, error: describe(check.reason) }
    logger.warn(context, 'Node did not answer at startup; not using it until restarted')
  })
  if (!answering.length) throw new Error('No algod node answered')
  return algodOver(answering)
}
