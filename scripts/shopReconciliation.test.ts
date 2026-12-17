import assert from "node:assert/strict"
import {ChildProcess, spawn} from "child_process"
import {readFileSync} from "fs"
import {createServer} from "net"
import {after, before, describe, it} from "node:test"
import {Contract, ContractFactory, Interface, JsonRpcProvider, toBeHex} from "ethers"
import {getShopData} from "./data/shop"
import type {DeploymentRegistry} from "./deploymentRegistry"
import {loadDeploymentRegistry} from "./deploymentRegistry"
import {waitForAnvilTransaction} from "./deploymentSimulation"
import {toRpcTransaction} from "./reconciliation"
import {forkOverrides, reconciliationReader} from "./reconciliationReader"
import type {ShopRecord} from "./shopReconciliation"
import {
  SHOP_RECONCILIATION_ABI,
  buildShopPlan,
  deferShopPlanForUpgrade,
  diffShop,
  hasShopStateGetter,
  readCurrentShop,
  verifyShopPostconditions,
} from "./shopReconciliation"

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      if (!address || typeof address === "string") return reject(new Error("Could not allocate Anvil port"))
      server.close((error) => (error ? reject(error) : resolve(address.port)))
    })
  })
}

async function waitForRpc(provider: JsonRpcProvider): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await provider.getBlockNumber()
      return
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  throw new Error("Anvil did not start")
}

async function currentBlock(provider: JsonRpcProvider): Promise<number> {
  return Number(await provider.send("eth_blockNumber", []))
}

describe("Shop reconciliation", function () {
  let child: ChildProcess
  let provider: JsonRpcProvider
  let rpcUrl: string
  let fixture: Contract
  let deployment: DeploymentRegistry

  before(async function () {
    const port = await freePort()
    rpcUrl = `http://127.0.0.1:${port}`
    child = spawn("anvil", ["--port", String(port), "--silent"])
    provider = new JsonRpcProvider(rpcUrl, 31337, {staticNetwork: true})
    await waitForRpc(provider)
    const signer = await provider.getSigner(0)
    const artifact = JSON.parse(
      readFileSync("out/ShopReconciliationFixture.sol/ShopReconciliationFixture.json", "utf8")
    ) as {abi: object[]; bytecode: {object: string}}
    fixture = (await new ContractFactory(artifact.abi, artifact.bytecode.object, signer).deploy(
      await signer.getAddress()
    )) as unknown as Contract
    await fixture.waitForDeployment()
    const receipt = await fixture.deploymentTransaction()!.wait()
    const base = loadDeploymentRegistry("sonic-live")
    deployment = {
      ...base,
      chainId: 31337,
      deploymentBlock: receipt!.blockNumber,
      authority: {...base.authority, address: await signer.getAddress()},
      contracts: {...base.contracts, shop: {...base.contracts.shop, address: await fixture.getAddress()}},
    }
  })

  after(function () {
    provider.destroy()
    child.kill("SIGTERM")
  })

  it("keeps the reconciliation ABI aligned with the Shop artifact", function () {
    const artifact = JSON.parse(readFileSync("out/Shop.sol/Shop.json", "utf8")) as {abi: object[]}
    const actual = new Interface(artifact.abi)
    const expected = new Interface(SHOP_RECONCILIATION_ABI)
    for (const name of [
      "getShopItemStates",
      "addBuyableItems",
      "editItems",
      "removeItems",
      "addUnsellableItems",
      "removeUnsellableItems",
    ]) {
      assert.equal(actual.getFunction(name)!.selector, expected.getFunction(name)!.selector, name)
    }
  })

  it("reads all 64 Shop pages in bounded parallel batches at one block, preserving token order", async function () {
    const abi = new Interface(SHOP_RECONCILIATION_ABI)
    let active = 0,
      peak = 0
    const starts: number[] = []
    const reader = {
      async call({data, blockTag}: {data: string; blockTag: number}) {
        assert.equal(blockTag, 123)
        const [start, end] = abi.decodeFunctionData("getShopItemStates", data).map(Number)
        assert.equal(end - start, 1024)
        starts.push(start)
        peak = Math.max(peak, ++active)
        // Complete later pages first so completion order cannot determine record order.
        await new Promise((resolve) => setTimeout(resolve, start % 8192 === 0 ? 4 : 1))
        active--
        return abi.encodeFunctionResult("getShopItemStates", [[[start, 1n, false]]])
      },
    } as unknown as JsonRpcProvider
    const rows = await readCurrentShop(reader, deployment, 123)
    const expected = Array.from({length: 64}, (_, i) => i * 1024)
    assert.deepEqual(starts, expected)
    assert.deepEqual(
      rows.map((row) => row.tokenId),
      expected
    )
    assert.equal(peak, 8)
  })

  it("detects getter support from deployed implementation code", function () {
    assert.equal(hasShopStateGetter("0x6000f53eceb26000"), true)
    assert.equal(hasShopStateGetter("0x6000123456786000"), false)
  })

  it("does not read postconditions while Shop reconciliation is deferred for its getter upgrade", async function () {
    let rpcCalls = 0
    const unexpectedProvider = {
      async send() {
        rpcCalls++
        throw new Error("deferred Shop verification made an RPC request")
      },
      async call() {
        rpcCalls++
        throw new Error("deferred Shop verification made an RPC request")
      },
    } as unknown as JsonRpcProvider

    await verifyShopPostconditions(unexpectedProvider, deferShopPlanForUpgrade(deployment), 123)
    assert.equal(rpcCalls, 0)
  })

  it("classifies missing, changed, stale, and unchanged records exactly", function () {
    const desired = getShopData("live")
    const prices = new Map(desired.buyableItems.map(({tokenId, price}) => [tokenId, price]))
    const unsellable = new Set(desired.unsellableItemIds)
    const desiredRecords: ShopRecord[] = [...new Set([...prices.keys(), ...unsellable])]
      .sort((a, b) => a - b)
      .map((tokenId) => ({
        tokenId,
        price: (prices.get(tokenId) ?? 0n).toString(),
        unsellable: unsellable.has(tokenId),
      }))
    const staleId = Array.from({length: 65_536}, (_, id) => id).find(
      (id) => !desired.buyableItems.some(({tokenId}) => tokenId === id) && !desired.unsellableItemIds.includes(id)
    )!
    const missingId = desired.buyableItems[0].tokenId
    const changedId = desired.buyableItems[1].tokenId
    const current = desiredRecords
      .filter(({tokenId}) => tokenId !== missingId)
      .map((record) =>
        record.tokenId === changedId ? {...record, price: (BigInt(record.price) + 1n).toString()} : record
      )
    current.push({tokenId: staleId, price: "1", unsellable: false})

    const plan = diffShop(deployment, current, {
      allowRemovals: true,
      maxRemovals: 10,
      maxAggregatePriceChange: 100_000n * 10n ** 18n,
    })
    assert.deepEqual(
      plan.changes.buyableItems.add.map(({tokenId}) => tokenId),
      [desired.buyableItems[0].tokenId]
    )
    assert.deepEqual(
      plan.changes.buyableItems.update.map(({tokenId}) => tokenId),
      [desired.buyableItems[1].tokenId]
    )
    assert.deepEqual(
      plan.changes.buyableItems.remove.map(({tokenId}) => tokenId),
      [staleId]
    )
    assert.equal(plan.changes.buyableItems.noOp.length, desired.buyableItems.length - 2)
    assert.deepEqual(plan.changes.unsellableItems, {
      add: [],
      remove: [],
      noOp: [...desired.unsellableItemIds].sort((a, b) => a - b),
    })
    const empty = diffShop(deployment, desiredRecords)
    assert.equal(empty.operations.length, 0)
    assert.equal(empty.blockedReasons.length, 0)
  })

  it("simulates on a pinned fork and reaches an empty second plan", async function () {
    const {buyableItems} = getShopData("live")
    const stale = Array.from({length: 65536}, (_, id) => id).find(
      (id) => !buyableItems.some(({tokenId}) => tokenId === id)
    )!
    // The overlay must clear a nonzero slot and retain an untouched price from the base block.
    await (await fixture.addBuyableItems([buyableItems[0], {tokenId: stale, price: 1n}])).wait()
    const block = await currentBlock(provider)
    const pinned = {number: block, hash: (await provider.getBlock(block))!.hash!}
    const options = {allowRemovals: true}
    const plan = await buildShopPlan(reconciliationReader(provider, pinned), deployment, block, options)
    assert.deepEqual(plan, await buildShopPlan(provider, deployment, block, options))
    assert.deepEqual(
      plan.changes.buyableItems.remove.map(({tokenId}) => tokenId),
      [stale]
    )
    const forkPort = await freePort()
    const forkChild = spawn("anvil", [
      "--fork-url",
      rpcUrl,
      "--fork-block-number",
      String(block),
      "--chain-id",
      "31337",
      "--accounts",
      "0",
      "--port",
      String(forkPort),
      "--silent",
    ])
    const forkProvider = new JsonRpcProvider(`http://127.0.0.1:${forkPort}`, 31337, {staticNetwork: true})
    try {
      await waitForRpc(forkProvider)
      await forkProvider.send("anvil_impersonateAccount", [plan.operations[0].caller])
      await forkProvider.send("anvil_setBalance", [plan.operations[0].caller, toBeHex(10n ** 20n)])
      for (const operation of plan.operations) {
        const transaction = toRpcTransaction(operation)
        await forkProvider.call(transaction)
        const transactionHash = await forkProvider.send("eth_sendTransaction", [transaction])
        assert.equal((await waitForAnvilTransaction(forkProvider, transactionHash)).status, 1, operation.id)
      }
      const reader = reconciliationReader(provider, pinned, await forkOverrides(forkProvider))
      await verifyShopPostconditions(reader, plan, block)
      await assert.rejects(verifyShopPostconditions(provider, plan, block), /postconditions failed/)
      const hash = await forkProvider.send("eth_sendTransaction", [
        {
          from: plan.operations[0].caller,
          to: plan.target,
          data: fixture.interface.encodeFunctionData("removeItems", [[buyableItems[0].tokenId]]),
        },
      ])
      assert.equal((await waitForAnvilTransaction(forkProvider, hash)).status, 1)
      const drift = reconciliationReader(provider, pinned, await forkOverrides(forkProvider))
      await assert.rejects(verifyShopPostconditions(drift, plan, block), /postconditions failed/)
    } finally {
      forkProvider.destroy()
      forkChild.kill("SIGTERM")
    }

    const first = plan.operations[0]
    const firstTransactionHash = await provider.send("eth_sendTransaction", [toRpcTransaction(first)])
    assert.equal((await waitForAnvilTransaction(provider, firstTransactionHash)).status, 1, first.id)
    const remainder = await buildShopPlan(provider, deployment, await currentBlock(provider))
    assert.ok(remainder.operations.length < plan.operations.length)
    assert.ok(!remainder.operations.some(({id}) => id === first.id))
    for (const operation of remainder.operations) {
      const transactionHash = await provider.send("eth_sendTransaction", [toRpcTransaction(operation)])
      assert.equal((await waitForAnvilTransaction(provider, transactionHash)).status, 1, operation.id)
    }
    const empty = await buildShopPlan(provider, deployment, await currentBlock(provider))
    assert.equal(empty.operations.length, 0)
    assert.equal(empty.blockedReasons.length, 0)
  })

  it("blocks excessive removal volume", function () {
    const desiredIds = new Set(getShopData("live").buyableItems.map(({tokenId}) => tokenId))
    const stale = Array.from({length: 65_536}, (_, tokenId) => tokenId)
      .filter((tokenId) => !desiredIds.has(tokenId))
      .slice(0, 11)
      .map((tokenId) => ({tokenId, price: "1", unsellable: false}))
    const plan = diffShop(deployment, stale, {allowRemovals: true, maxRemovals: 10})
    assert.ok(plan.blockedReasons.includes("Shop removal count 11 exceeds cap 10"))
  })
})
