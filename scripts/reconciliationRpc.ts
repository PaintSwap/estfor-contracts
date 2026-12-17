import {randomUUID} from "node:crypto"
import {createServer} from "node:http"
import {setTimeout as delay} from "node:timers/promises"
import {Worker, parentPort, workerData} from "node:worker_threads"
import type {JsonRpcPayload} from "ethers"

// Cast and Forge run synchronously. Serve their RPC, Anvil fork misses and ethers reads
// from the same worker so a blocked main thread cannot stall the shared queue.
export async function withReconciliationRpc<T>(upstream: string, run: (url: string) => Promise<T>): Promise<T> {
  const rate = Number(process.env.RECONCILIATION_RPC_CALLS_PER_SECOND ?? 5)
  if (!Number.isSafeInteger(rate) || rate < 1)
    throw new Error("RECONCILIATION_RPC_CALLS_PER_SECOND must be a positive integer")
  const worker = new Worker(__filename, {
    workerData: {upstream, rate},
    execArgv: ["-r", "ts-node/register/transpile-only"],
  })
  try {
    const url = await new Promise<string>((resolve, reject) => {
      worker.once("error", reject)
      worker.once("message", resolve)
    })
    return await run(url)
  } finally {
    await worker.terminate()
  }
}

const forkReadArity = new Map([
  ["eth_getBalance", 2],
  ["eth_getTransactionCount", 2],
  ["eth_getCode", 2],
  ["eth_getStorageAt", 3],
])

// Anvil pins fork misses by hash. A canonicality check can change after a reorg.
function pinnedReadKey({method, params}: JsonRpcPayload): string | undefined {
  if (!Array.isArray(params) || params.length !== forkReadArity.get(method)) return
  const block = params[params.length - 1]
  if (typeof block?.blockHash !== "string" || !/^0x[0-9a-f]{64}$/i.test(block.blockHash)) return
  if (block.requireCanonical || block.blockNumber != null) return
  return JSON.stringify([method, params])
}

function serve({upstream, rate}: {upstream: string; rate: number}) {
  const path = `/${randomUUID()}`
  const pinnedReads = new Map<string, ReturnType<typeof forward>>()
  let queue = Promise.resolve()
  let nextStart = 0

  async function forward(call: JsonRpcPayload) {
    const read =
      /^(eth_(get.*|call|estimateGas|chainId|blockNumber|gasPrice|feeHistory|maxPriorityFeePerGas)|net_version|web3_clientVersion)$/.test(
        call.method
      )
    for (let attempt = 0; ; attempt++) {
      // Pace individual JSON-RPC calls, including retries. Never accumulate unused permits.
      let pending!: Promise<Response>
      let started!: number
      await (queue = queue.then(async () => {
        while (nextStart > performance.now()) await delay(Math.ceil(nextStart - performance.now()))
        started = performance.now()
        pending = fetch(upstream, {
          method: "POST",
          headers: {"content-type": "application/json"},
          body: JSON.stringify(call),
          // Leave room for four attempts inside ethers' five-minute request timeout.
          signal: AbortSignal.timeout(read ? 60_000 : 120_000),
          redirect: "error",
        })
        // Start the interval after fetch's cold startup, with 2% headroom for transport jitter.
        nextStart = performance.now() + 1020 / rate
      }))
      let wait = 1000 * 2 ** attempt
      let failure: string
      let retryable: boolean
      try {
        const response = await pending
        const body = await response.text()
        // Some nodes send a JSON-RPC revert with HTTP 500. Gateways can send plain text instead.
        let result
        try {
          result = JSON.parse(body)
        } catch (error) {
          if (response.ok) throw error
        }
        const reverted = result?.error?.code === 3 || /execution reverted/i.test(result?.error?.message)
        const throttled = response.status === 429 || result?.error?.code === 429 || result?.error?.code === -32005
        if (reverted || (response.ok && !throttled)) {
          if (result?.id !== call.id) throw new Error("Invalid upstream RPC response")
          return result
        }
        failure = response.ok ? "RPC rate limit exceeded" : `HTTP ${response.status}`
        retryable = throttled || [408, 500, 502, 503, 504].includes(response.status)
        const retry = response.headers.get("retry-after")
        const ms = retry && !/^\d+$/.test(retry) ? Date.parse(retry) - Date.now() : Number(retry) * 1000
        wait = Math.max(wait, ms || 0)
        if (throttled) nextStart = Math.max(nextStart, performance.now() + wait)
      } catch (error) {
        const code = (error as {cause?: NodeJS.ErrnoException}).cause?.code
        const timeout =
          (error instanceof Error && error.name === "TimeoutError") ||
          code === "ETIMEDOUT" ||
          code === "UND_ERR_CONNECT_TIMEOUT" ||
          code === "UND_ERR_HEADERS_TIMEOUT" ||
          code === "UND_ERR_BODY_TIMEOUT"
        retryable = timeout || code === "ECONNRESET" || code === "UND_ERR_SOCKET"
        if (!retryable) throw error
        failure = timeout ? "RPC timeout" : "RPC connection failure"
      }
      const message = `${failure} after ${Math.round(performance.now() - started)} ms (attempt ${attempt + 1})`
      if (!read || !retryable || attempt === 3 || wait > 60_000) {
        return {id: call.id, jsonrpc: "2.0", error: {code: -32000, message}}
      }
      console.warn(`${call.method}: ${message}; retrying in ${wait} ms`)
      await delay(wait)
    }
  }

  const server = createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== path) return res.writeHead(404).end()
    res.setHeader("content-type", "application/json")
    try {
      let body = ""
      for await (const chunk of req) body += chunk
      const payload = JSON.parse(body)
      const send = async (call: JsonRpcPayload) => {
        const key = pinnedReadKey(call)
        try {
          if (!key) return await forward(call)
          const pending = pinnedReads.get(key) ?? forward(call)
          pinnedReads.set(key, pending)
          const reply = await pending
          if (reply.error || typeof reply.result !== "string") pinnedReads.delete(key)
          return {...reply, id: call.id}
        } catch {
          if (key) pinnedReads.delete(key)
          return {id: call.id, jsonrpc: "2.0", error: {code: -32000, message: "Upstream RPC request failed"}}
        }
      }
      res.end(JSON.stringify(Array.isArray(payload) ? await Promise.all(payload.map(send)) : await send(payload)))
    } catch {
      res.writeHead(400).end()
    }
  })
  server.listen(0, "127.0.0.1", () => {
    const address = server.address()
    if (!address || typeof address === "string") throw new Error("Could not start reconciliation RPC")
    parentPort!.postMessage(`http://127.0.0.1:${address.port}${path}`)
  })
}

if (parentPort && require.main === module) serve(workerData)
