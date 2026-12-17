import assert from "node:assert/strict"
import {spawn} from "node:child_process"
import {readFileSync} from "node:fs"
import {createServer} from "node:net"
import {resolve} from "node:path"
import {it} from "node:test"
import {setTimeout as delay} from "node:timers/promises"
import {Contract, ContractFactory, JsonRpcProvider, ZeroAddress, type InterfaceAbi} from "ethers"
import {allBlackMarketItems, blackMarketCollection} from "./data/blackMarketItems"
import {cosmeticInfos, cosmeticTokenIds} from "./data/cosmetics"
import {loadDeploymentRegistry} from "./deploymentRegistry"
import {gameDataContext, gameDataInterface, type GameDataContext} from "./gameDataAdapter"
import {
  adaptersFor,
  buildGameDataPlan,
  DEFAULT_GAME_DATA_LIMITS,
  diffGameData,
  verifyGameData,
} from "./gameDataReconciliation"
import {toRpcTransaction, type ReconciliationOperation} from "./reconciliation"

const deployment = loadDeploymentRegistry("sonic-live")

function adapterFor(domain: string) {
  const adapter = adaptersFor(deployment).find((candidate) => candidate.domain === domain)
  assert.ok(adapter, `Missing adapter for ${domain}`)
  return adapter
}

it("diffs additions, updates, and removals in key order and omits unchanged records", () => {
  assert.deepEqual(
    diffGameData({
      current: {stale: '"old"', same: "false", edited: "1"},
      desired: {same: "false", edited: "2", added: "0"},
    }),
    [
      {key: "added", action: "add", before: null, after: "0"},
      {key: "edited", action: "update", before: "1", after: "2"},
      {key: "stale", action: "remove", before: '"old"', after: null},
    ]
  )
})

it("reports deferred scopes without making planning or verification RPC calls", async () => {
  let calls = 0
  const provider = {
    async call() {
      calls++
      throw new Error("Unexpected deferred RPC call")
    },
  } as unknown as JsonRpcProvider
  const ctx = gameDataContext(provider, deployment, 123)
  const plan = await buildGameDataPlan(ctx, true, DEFAULT_GAME_DATA_LIMITS)

  assert.ok(plan.domains.length > 0)
  assert.deepEqual(
    plan.domains,
    adaptersFor(deployment).map(({domain, scope}) => ({
      domain,
      scope,
      status: "deferred",
      currentHash: null,
      desiredHash: null,
      changes: [],
    }))
  )
  assert.deepEqual(plan.operations, [])
  assert.deepEqual(plan.blockedReasons, [])
  assert.equal(await verifyGameData(ctx, plan), 0)
  assert.equal(calls, 0)
})

it("shares a table read within an observation and reads fresh state at the next block", async () => {
  const blocks: number[] = []
  const provider = {
    async call({blockTag}: {blockTag: number}) {
      blocks.push(blockTag)
      return gameDataInterface("clans").encodeFunctionResult("getTierIds", [blockTag === 123 ? [1] : [1, 2]])
    },
  } as unknown as JsonRpcProvider
  const ctx = gameDataContext(provider, deployment, 123)
  const read = (context: GameDataContext) => context.read("clans", "getTierIds").then((ids) => [...ids])
  assert.deepEqual(await Promise.all([read(ctx), read(ctx)]), [[1n], [1n]])
  assert.deepEqual(await read(gameDataContext(provider, deployment, 124)), [1n, 2n])
  assert.deepEqual(blocks, [123, 124])
})

it("overlaps independent reads but reports unavailable domains in review order", async () => {
  const ctx = gameDataContext({} as JsonRpcProvider, deployment, 123)
  const finished: string[] = []
  const adapters = ["first", "second"].map((domain) => ({
    domain,
    contract: "shop" as const,
    scope: "test",
    async read() {
      if (domain === "first") await new Promise<void>((resolve) => setImmediate(resolve))
      finished.push(domain)
      throw new Error("RPC details must not reach the review")
    },
  }))
  const plan = await buildGameDataPlan(ctx, false, DEFAULT_GAME_DATA_LIMITS, undefined, adapters)
  assert.deepEqual(finished, ["second", "first"])
  assert.deepEqual(
    plan.domains.map(({domain}) => domain),
    ["first", "second"]
  )
  assert.deepEqual(plan.blockedReasons, [
    "first: failed to read configured state at the observation block",
    "second: failed to read configured state at the observation block",
  ])
})

it("ignores out-of-scope black-market state and blocks an unsupported currency change", async () => {
  const adapter = adapterFor("black-market-collections")
  const {eventId, acceptedItemId} = blackMarketCollection
  const unlistedId = 65535
  assert.ok(allBlackMarketItems.every(({tokenId}) => tokenId !== unlistedId))
  const reads: unknown[] = []
  function context(currency: number, items = allBlackMarketItems): GameDataContext {
    return {
      deployment,
      async read(contract, method, args) {
        reads.push([contract, method, args])
        return [BigInt(currency), items]
      },
      async scan() {
        assert.fail("This domain should not scan for unmanaged records")
      },
      map: (rows, fn) => Promise.all(rows.map(fn)),
    }
  }

  const aligned = await buildGameDataPlan(context(acceptedItemId), false, DEFAULT_GAME_DATA_LIMITS, undefined, [
    adapter,
  ])
  const unmanaged = [
    ...allBlackMarketItems.map((item) => ({...item, currentStock: item.currentStock + 1, isActive: !item.isActive})),
    {...allBlackMarketItems[0], tokenId: unlistedId},
  ]
  const withUnmanaged = await buildGameDataPlan(
    context(acceptedItemId, unmanaged),
    false,
    DEFAULT_GAME_DATA_LIMITS,
    undefined,
    [adapter]
  )
  assert.deepEqual(withUnmanaged, aligned)
  assert.deepEqual(aligned.operations, [])
  assert.deepEqual(aligned.blockedReasons, [])
  assert.equal(aligned.domains[0].status, "available")
  assert.match(
    aligned.domains[0].scope,
    /repo-listed items.*excludes other items, collections, current stock, and activation/
  )
  assert.equal(aligned.domains[0].currentHash, aligned.domains[0].desiredHash)

  const otherCurrency = acceptedItemId === 1 ? 2 : 1
  const limits = {...DEFAULT_GAME_DATA_LIMITS, maxChanges: 0}
  const blocked = await buildGameDataPlan(context(otherCurrency, unmanaged), false, limits, undefined, [adapter])
  assert.deepEqual(blocked.domains[0].changes, [
    {key: "acceptedItemId", action: "update", before: String(otherCurrency), after: String(acceptedItemId)},
  ])
  assert.deepEqual(blocked.operations, [])
  assert.deepEqual(blocked.blockedReasons, [
    "black-market-collections/acceptedItemId: Changing an existing black-market currency affects pending purchases; review and apply separately",
    "1 game-data changes exceed limit 0",
  ])
  assert.deepEqual(
    reads,
    Array.from({length: 3}, () => ["blackMarketTrader", "getShopCollection", [eventId]])
  )
})

async function freePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const address = server.address()
      assert.ok(address && typeof address !== "string")
      server.close((error) => (error ? reject(error) : resolvePort(address.port)))
    })
  })
}

function artifact(name: string): {abi: InterfaceAbi; bytecode: {object: string}} {
  return JSON.parse(readFileSync(resolve(__dirname, "../out", `${name}.sol`, `${name}.json`), "utf8"))
}

it("reviews, applies, and verifies cosmetic changes against pinned Anvil state", {timeout: 30_000}, async (t) => {
  const port = await freePort()
  const chainId = 31337
  const child = spawn(
    "anvil",
    ["--host", "127.0.0.1", "--port", String(port), "--chain-id", String(chainId), "--silent"],
    {
      stdio: "ignore",
    }
  )
  let spawnError: Error | undefined
  child.on("error", (error) => {
    spawnError = error
  })
  const provider = new JsonRpcProvider(`http://127.0.0.1:${port}`, chainId, {staticNetwork: true, cacheTimeout: -1})
  t.after(() => {
    provider.destroy()
    child.kill("SIGTERM")
  })
  for (let attempt = 0; ; attempt++) {
    if (spawnError) throw spawnError
    if (child.exitCode !== null) throw new Error(`Anvil exited during startup (${child.exitCode})`)
    try {
      await provider.getBlockNumber()
      break
    } catch (error) {
      if (attempt === 99) throw new Error(`Anvil did not start: ${String(error)}`)
      await delay(50)
    }
  }

  const signer = await provider.getSigner(0)
  const {abi, bytecode} = artifact("Cosmetics")
  const factory = new ContractFactory(abi, bytecode.object, signer)
  const implementation = await factory.deploy()
  await implementation.waitForDeployment()
  const {abi: proxyAbi, bytecode: proxyBytecode} = artifact("ERC1967Proxy")
  // The owner-only configuration methods do not call ItemNFT or PlayerNFT.
  const proxy = await new ContractFactory(proxyAbi, proxyBytecode.object, signer).deploy(
    await implementation.getAddress(),
    factory.interface.encodeFunctionData("initialize", [signer.address, ZeroAddress, ZeroAddress])
  )
  await proxy.waitForDeployment()
  const target = await proxy.getAddress()
  const cosmetics = new Contract(target, abi, signer)
  const local = {
    ...deployment,
    chainId,
    deploymentBlock: await provider.getBlockNumber(),
    authority: {...deployment.authority, address: signer.address},
    contracts: {...deployment.contracts, cosmetics: {...deployment.contracts.cosmetics, address: target}},
  }
  const adapter = adapterFor("cosmetics")
  const limits = {allowRemovals: true, maxRemovals: 1, maxChanges: 3}
  const contextAt = (block: number) => gameDataContext(provider, local, block)
  const [edited, missing, untouched] = cosmeticInfos
  const stale = {...missing, itemTokenId: 65535}
  assert.ok(!cosmeticTokenIds.includes(stale.itemTokenId))
  const seeded = [...cosmeticInfos.slice(2), {...edited, avatarId: edited.avatarId + 1}, stale]
  const setCosmetics = async (rows: typeof cosmeticInfos) => {
    const tx = await cosmetics.setCosmetics(
      rows.map(({itemTokenId}) => itemTokenId),
      rows
    )
    const receipt = await tx.wait()
    assert.equal(receipt.status, 1)
    return contextAt(receipt.blockNumber)
  }
  const apply = async (operation: ReconciliationOperation) => {
    const tx = await signer.sendTransaction(toRpcTransaction(operation))
    const receipt = await tx.wait()
    assert.equal(receipt?.status, 1)
    return contextAt(receipt.blockNumber)
  }

  const pinned = await setCosmetics(seeded)
  const planAt = (ctx: GameDataContext, selectedLimits = limits) =>
    buildGameDataPlan(ctx, false, selectedLimits, undefined, [adapter])
  const plan = await planAt(pinned)
  assert.deepEqual(plan.blockedReasons, [])
  assert.equal(plan.domains.length, 1)
  const [report] = plan.domains
  assert.equal(report.status, "available")
  assert.equal(report.domain, "cosmetics")
  assert.match(report.scope, /excludes equipped player cosmetics/)
  assert.notEqual(report.currentHash, report.desiredHash)
  assert.deepEqual(Object.fromEntries(report.changes.map(({key, action}) => [key, action])), {
    [missing.itemTokenId]: "add",
    [edited.itemTokenId]: "update",
    [stale.itemTokenId]: "remove",
  })
  const expectedCall = {
    [missing.itemTokenId]: factory.interface.encodeFunctionData("setCosmetics", [[missing.itemTokenId], [missing]]),
    [edited.itemTokenId]: factory.interface.encodeFunctionData("setCosmetics", [[edited.itemTokenId], [edited]]),
    [stale.itemTokenId]: factory.interface.encodeFunctionData("removeCosmeticItems", [[stale.itemTokenId]]),
  }
  assert.deepEqual(
    plan.operations.map(({domain, resource, action, caller, target, value, data, destructive, postcondition}) => ({
      domain,
      resource,
      action,
      caller,
      target,
      value,
      data,
      destructive,
      postcondition,
    })),
    report.changes.map(({key, action, after}) => ({
      domain: "cosmetics",
      resource: key,
      action,
      caller: signer.address,
      target,
      value: "0",
      data: expectedCall[Number(key)],
      destructive: action === "remove",
      postcondition: {key, expected: after},
    }))
  )
  assert.deepEqual((await planAt(pinned, {allowRemovals: false, maxRemovals: 0, maxChanges: 2})).blockedReasons, [
    "1 game-data removals require --allow-removals",
    "3 game-data changes exceed limit 2",
    "1 game-data removals exceed limit 0",
  ])
  await assert.rejects(verifyGameData(pinned, plan), /Game-data postcondition failed: cosmetics\//)

  const newer = await setCosmetics([{...edited, avatarId: edited.avatarId + 2}])
  const reviewed = await planAt(newer)
  assert.deepEqual(reviewed.blockedReasons, [])
  assert.equal(reviewed.domains[0].desiredHash, report.desiredHash)
  assert.notEqual(reviewed.domains[0].currentHash, report.currentHash)
  assert.deepEqual(await planAt(pinned), plan)
  assert.deepEqual(
    reviewed.operations.map(({data}) => data),
    plan.operations.map(({data}) => data)
  )
  assert.deepEqual(
    reviewed.operations.filter(({id}, index) => id !== plan.operations[index].id).map(({resource}) => resource),
    [String(edited.itemTokenId)]
  )

  const [first, ...remaining] = reviewed.operations
  let afterWrites = await apply(first)
  assert.equal(await verifyGameData(afterWrites, {...reviewed, operations: [first]}), 1)
  await assert.rejects(verifyGameData(afterWrites, reviewed), /Game-data postcondition failed: cosmetics\//)
  for (const operation of remaining) afterWrites = await apply(operation)
  assert.equal(await verifyGameData(afterWrites, reviewed), 3)
  const converged = await planAt(afterWrites)
  assert.deepEqual(converged.operations, [])
  assert.deepEqual(converged.blockedReasons, [])
  assert.deepEqual(converged.domains[0].changes, [])
  assert.equal(converged.domains[0].currentHash, reviewed.domains[0].desiredHash)

  // Both the point read and the paged scan must still see the original block after the writes.
  assert.equal(
    (await pinned.read("cosmetics", "getCosmetic", [edited.itemTokenId])).avatarId,
    BigInt(edited.avatarId + 1)
  )
  assert.equal(
    (await afterWrites.read("cosmetics", "getCosmetic", [edited.itemTokenId])).avatarId,
    BigInt(edited.avatarId)
  )
  assert.ok((await pinned.scan("cosmetics", "getCosmeticItemTokenIds")).includes(stale.itemTokenId))
  assert.ok(!(await afterWrites.scan("cosmetics", "getCosmeticItemTokenIds")).includes(stale.itemTokenId))

  const collateral = await setCosmetics([{...untouched, cosmeticPosition: edited.cosmeticPosition}])
  await assert.rejects(
    verifyGameData(collateral, reviewed),
    /Unexpected change to cosmetics outside the reviewed records/
  )
  assert.equal(await verifyGameData(afterWrites, reviewed), 3)
})
