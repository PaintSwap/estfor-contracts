import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {createServer} from "node:http"
import {it} from "node:test"
import {Interface, JsonRpcProvider, ZeroHash, toBeHex} from "ethers"
import {gameDataContext} from "./gameDataDiscovery"
import {reconciliationReader} from "./reconciliationReader"
import {withReconciliationRpc} from "./reconciliationRpc"

it("shares five calls per second between batches, backs off on throttling and never retries a broadcast", async (t) => {
  const starts: number[] = []
  const attempts: number[] = []
  const upstream = createServer(async (req, res) => {
    starts.push(performance.now())
    let body = ""
    for await (const chunk of req) body += chunk
    const {id} = JSON.parse(body)
    const first = !attempts.includes(id)
    attempts.push(id)
    if (id === 7 || (id === 6 && first)) {
      res.writeHead(429, {"retry-after": "1"}).end()
    } else if (id === 9 || (id === 8 && first)) {
      res.writeHead(500).end("upstream failure")
    } else if (id === 11 && first) {
      res.writeHead(500).end(JSON.stringify({id, jsonrpc: "2.0", error: {code: 3, message: "execution reverted"}}))
    } else res.end(JSON.stringify({id, jsonrpc: "2.0", result: String(id)}))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    upstream.close()
  })
  const addr = upstream.address()
  assert.ok(addr && typeof addr !== "string")
  const original = process.env.RECONCILIATION_RPC_CALLS_PER_SECOND
  delete process.env.RECONCILIATION_RPC_CALLS_PER_SECOND
  t.after(() => {
    if (original !== undefined) process.env.RECONCILIATION_RPC_CALLS_PER_SECOND = original
  })
  await withReconciliationRpc(`http://127.0.0.1:${addr.port}`, async (url) => {
    const request = async (...ids: number[]) => {
      const body = ids.map((id) => ({
        jsonrpc: "2.0",
        id,
        method: id === 7 || id === 9 ? "eth_sendRawTransaction" : "eth_call",
        params: [],
      }))
      return (await fetch(url, {method: "POST", body: JSON.stringify(body)})).json() as Promise<
        {result?: string; error?: unknown}[]
      >
    }
    const batches = await Promise.all([request(0, 1, 2), request(3, 4, 5)])
    assert.deepEqual(
      batches.flat().map((r) => r.result),
      ["0", "1", "2", "3", "4", "5"]
    )
    assert.equal((await request(6))[0].result, "6")
    assert.ok(starts[7] - starts[6] >= 990)
    assert.ok((await request(7))[0].error)
    assert.deepEqual(attempts.slice(6), [6, 6, 7])
    const [read, broadcast, sibling, revert] = await request(8, 9, 10, 11)
    assert.equal(read.result, "8")
    assert.ok(broadcast.error)
    assert.equal(sibling.result, "10")
    assert.ok(revert.error)
    assert.deepEqual(attempts.slice(9), [8, 9, 10, 11, 8])
    assert.ok(starts[13] - starts[9] >= 990)
    for (let i = 5; i < starts.length; i++) assert.ok(starts[i] - starts[i - 5] >= 1000)
  })
})

it("shares only successful fork reads at the same block hash and preserves each request ID", async (t) => {
  const received: number[] = []
  const upstream = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const {id} = JSON.parse(body)
    received.push(id)
    const response = id === 1 ? {error: {code: -32000, message: "missing state"}} : {result: toBeHex(id)}
    res.end(JSON.stringify({jsonrpc: "2.0", id, ...response}))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    upstream.close()
  })
  const addr = upstream.address()
  assert.ok(addr && typeof addr !== "string")
  await withReconciliationRpc(`http://127.0.0.1:${addr.port}`, async (url) => {
    const address = "0x1111111111111111111111111111111111111111"
    const block = {blockHash: toBeHex(42, 32)}
    const request = async (method: string, params: unknown[], ...ids: number[]) => {
      const body = ids.map((id) => ({jsonrpc: "2.0", id, method, params}))
      const replies = (await (await fetch(url, {method: "POST", body: JSON.stringify(body)})).json()) as {
        id: number
        result?: string
        error?: unknown
      }[]
      assert.deepEqual(
        replies.map((reply) => reply.id),
        ids
      )
      return replies
    }
    const slot = [address, "0x1", block]
    assert.ok((await request("eth_getStorageAt", slot, 1))[0].error)
    const pair = await request("eth_getStorageAt", slot, 2, 3)
    assert.deepEqual(
      pair.map((reply) => reply.result),
      ["0x02", "0x02"]
    )
    assert.equal((await request("eth_getStorageAt", slot, 4))[0].result, "0x02")
    await request("eth_getStorageAt", [address, "0x2", block], 5)
    await request("eth_getStorageAt", [address, "0x1", {blockHash: ZeroHash}], 6)
    await request("eth_getCode", [address, block], 7, 8)
    await request("eth_getBalance", [address, block], 9, 10)
    await request("eth_getTransactionCount", [address, block], 11, 12)
    assert.deepEqual(received, [1, 2, 5, 6, 7, 9, 11])

    await request("eth_getCode", [address, "latest"], 13, 14)
    await request("eth_getCode", [address, "0x2a"], 15, 16)
    await request("eth_getCode", [address, {...block, requireCanonical: true}], 17, 18)
    await request("eth_call", [{to: address}, block], 19, 20)
    assert.deepEqual(received.slice(7), [13, 14, 15, 16, 17, 18, 19, 20])
  })
})

it("reports the failed getter and HTTP status without exposing the endpoint or response body", async (t) => {
  let calls = 0
  const upstream = createServer((_req, res) => {
    calls++
    res.writeHead(403).end("private-response")
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  t.after(() => {
    upstream.close()
  })
  const addr = upstream.address()
  assert.ok(addr && typeof addr !== "string")
  await withReconciliationRpc(`http://127.0.0.1:${addr.port}/private-key`, async (url) => {
    const provider = new JsonRpcProvider(url, 146, {staticNetwork: true})
    t.after(() => provider.destroy())
    const reader = reconciliationReader(provider, {number: 123, hash: ZeroHash})
    const target = "0x1111111111111111111111111111111111111111"
    const ctx = gameDataContext(
      reader,
      target,
      123,
      new Interface(["function getImmutableTick(uint256) returns (uint128)"])
    )
    await assert.rejects(ctx.call("getImmutableTick", [17]), (error: Error) => {
      assert.match(error.message, /HTTP 403.*\d+ ms.*attempt 1/)
      assert.match(error.message, /getImmutableTick/)
      assert.ok(error.message.includes(target) && error.message.includes("123"))
      assert.doesNotMatch(error.message, /private|127\.0\.0\.1|state override/)
      return true
    })
    assert.equal(calls, 1)
  })
})

it("groups orderbook pairs, item pages and range scans without enlarging Shop or quest batches", async (t) => {
  const abi = new Interface(
    JSON.parse(readFileSync("out/ReconciliationReader.sol/ReconciliationReader.json", "utf8")).abi
  )
  const orderbook = new Interface(JSON.parse(readFileSync("out/OrderBook.sol/OrderBook.json", "utf8")).abi)
  const book = "0x1111111111111111111111111111111111111111"
  const shop = "0x2222222222222222222222222222222222222222"
  const batches: string[][] = []
  const provider = new JsonRpcProvider(undefined, 146, {staticNetwork: true})
  t.after(() => provider.destroy())
  provider.send = async (_method, params) => {
    assert.ok(Array.isArray(params))
    const [calls] = abi.decodeFunctionData("read", params[0].data)
    batches.push(calls.map((call: {target: string}) => call.target))
    const results = calls.map(({target, data}: {target: string; data: string}) => {
      if (target === shop) return [true, data]
      const {name, args} = orderbook.parseTransaction({data})!
      return [true, orderbook.encodeFunctionResult(name, name === "getImmutableTick" ? [args[0]] : [[args[0], 7]])]
    })
    return abi.encodeFunctionResult("read", [results])
  }
  const reader = reconciliationReader(provider, {number: 123, hash: ZeroHash})
  const ctx = gameDataContext(reader, book, 123, orderbook)
  const pages = Array.from({length: 5}, (_, i) =>
    reader.call({to: shop, blockTag: 123, data: toBeHex(i, 32), customData: "getShopItemStates"})
  )
  const ids = Array.from({length: 17}, (_, i) => 100 + i)
  const tokens = ids.flatMap((id) => [
    ctx.call("getImmutableTick", [id]),
    ctx.call("getTokenIdInfo", [id]).then((info) => info.minQuantity),
  ])
  assert.deepEqual(
    await Promise.all(tokens),
    ids.flatMap((id) => [BigInt(id), 7n])
  )
  assert.deepEqual(
    await Promise.all(pages),
    [0, 1, 2, 3, 4].map((i) => toBeHex(i, 32))
  )
  assert.deepEqual(
    batches.filter((batch) => batch.includes(book)).map((batch) => batch.length),
    [32, 2]
  )
  assert.ok(batches.every((batch) => !batch.includes(shop) || batch.length <= 4))

  batches.length = 0
  const getters = [
    ...Array(5).fill("getQuestIds"),
    ...Array(8).fill("getActionChoiceStates"),
    "getItemTokenIds",
    "getItems",
    ...Array(32).fill("getTokenURI"),
    ...Array(16).fill("functionToLimitGroup"),
  ]
  const inputs = getters.map((_, i) => toBeHex(i, 32))
  const reads = getters.map((customData, i) => reader.call({to: shop, blockTag: 123, data: inputs[i], customData}))
  assert.deepEqual(await Promise.all(reads), inputs)
  assert.deepEqual(
    batches.map((batch) => batch.length).sort((a, b) => a - b),
    [1, 1, 4, 8, 16, 33]
  )
})
