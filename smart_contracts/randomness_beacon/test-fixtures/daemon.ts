import { ChildProcess, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer, request as httpRequest } from 'node:http'
import { resolve } from 'node:path'
import { expect } from 'vitest'

export type Log = {
  msg: string
  time: number
  issue?: string
  code?: string
  requestId?: string
  lastRound?: number
  confirmedRound?: number
  level: number
  role: string
}

export type Fault = 'slow' | 'busy' | 'silent' | 'dropped' | 'answer lost'

/**
 * A proxy to LocalNet's algod that records request paths and can simulate an RPC outage, a remote node's latency, or
 * single requests going wrong: `faultAt` names the fault, if any, of the nth request.
 */
export async function algodProxy(latencyMs = 0) {
  const paths: string[] = []
  let outage = false
  let faultAt: (n: number) => Fault | undefined = () => undefined
  let faulty = 0
  const server = createServer((incoming, outgoing) => {
    paths.push(incoming.url!)
    if (outage) {
      outgoing.writeHead(503)
      outgoing.end('test RPC outage')
      return
    }
    const fault = faultAt(faulty++)
    if (fault === 'silent') return
    if (fault === 'dropped') {
      outgoing.destroy()
      return
    }
    if (fault === 'busy') {
      outgoing.writeHead(502)
      outgoing.end('test bad gateway')
      return
    }
    const upstream = httpRequest(
      { hostname: '127.0.0.1', port: 4001, path: incoming.url, method: incoming.method, headers: incoming.headers },
      (response) => {
        if (fault === 'answer lost') {
          outgoing.destroy()
          return
        }
        outgoing.writeHead(response.statusCode!, response.headers)
        response.pipe(outgoing)
      },
    )
    upstream.on('error', () => {
      outgoing.writeHead(502)
      outgoing.end()
    })
    setTimeout(() => incoming.pipe(upstream), latencyMs + (fault === 'slow' ? 1_500 : 0))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing test proxy port')
  return {
    port: String(address.port),
    paths,
    setOutage: (value: boolean) => {
      outage = value
    },
    setFaults: (faults: typeof faultAt) => {
      faultAt = faults
      faulty = 0
    },
    close: async () => {
      outage = false
      server.closeAllConnections()
      await new Promise<void>((done) => server.close(() => done()))
    },
  }
}

/** Spawns compiled daemons; `logs` collects every JSON log line, tagged with the daemon's ROLE. */
export function daemons() {
  const logs: Log[] = []
  const children: ChildProcess[] = []
  let diagnostic = ''
  const start = (env: Record<string, string>) => {
    const child = spawn(process.execPath, [resolve('daemon/dist/index.js')], {
      env: {
        ...process.env,
        ALGOD_SERVER: 'http://127.0.0.1',
        ALGOD_PORT: '4001',
        ALGOD_TOKEN: 'a'.repeat(64),
        LOG_LEVEL: 'info',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(child)
    let buffer = ''
    child.stdout!.on('data', (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop()!
      for (const line of lines) {
        diagnostic += line + '\n'
        try {
          logs.push({ ...JSON.parse(line), role: env.ROLE ?? 'both' })
        } catch {
          /* AlgoKit may also log plain text. */
        }
      }
    })
    child.stderr!.on('data', (chunk) => {
      diagnostic += chunk.toString()
    })
  }
  const waitFor = async (message: string, issue?: string) => {
    await expect
      .poll(() => logs.some((log) => log.msg.includes(message) && (!issue || log.issue === issue)), {
        timeout: 30_000,
        message: `Missing ${message}; daemon output: ${diagnostic}`,
      })
      .toBe(true)
  }
  const stop = async () => {
    for (const child of children.splice(0)) {
      if (child.exitCode !== null || child.signalCode) continue
      const exited = once(child, 'exit')
      const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000)
      child.kill('SIGTERM')
      try {
        expect(await exited).toEqual([0, null])
      } finally {
        clearTimeout(timeout)
      }
    }
  }
  return { logs, start, waitFor, stop }
}
