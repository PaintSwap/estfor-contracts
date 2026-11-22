import assert from "node:assert/strict"
import {existsSync} from "node:fs"
import {mkdtemp, readdir, readFile, rm} from "node:fs/promises"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {it, type TestContext} from "node:test"
import {toQuantity, type JsonRpcProvider, type TransactionRequest} from "ethers"
import {getDesiredAvatars} from "./data/avatars"
import {allClanTiersBeta} from "./data/clans"
import {loadDeploymentRegistry, type ContractName, type DeploymentRegistry} from "./deploymentRegistry"
import {gameDataInterface} from "./gameDataAdapter"
import {writeGameDataDiff} from "./gameDataDiff"

const beta = loadDeploymentRegistry("sonic-beta")
const live = loadDeploymentRegistry("sonic-live")
const block = 81_234_567
const hash = `0x${"ab".repeat(32)}`
const changedHash = `0x${"cd".repeat(32)}`
const secret = "https://rpc.invalid/private-token"
const bounded = {timeout: 5_000}

type Response = (...args: bigint[]) => readonly unknown[]

function rpc(options: {deployment?: DeploymentRegistry; chainId?: number; genesis?: string; hashes?: string[]} = {}) {
  const deployment = options.deployment ?? beta
  const calls: Array<{contract: ContractName; method: string; args: bigint[]}> = []
  const reads: Array<{contract: ContractName; method: string; respond: Response}> = []
  let checks = 0
  const provider = {
    async send(method: string, args: unknown[]) {
      if (method === "eth_chainId") {
        assert.deepEqual(args, [])
        return toQuantity(options.chainId ?? deployment.chainId)
      }
      assert.equal(method, "eth_getBlockByNumber")
      if (args[0] === "0x0") {
        assert.deepEqual(args, ["0x0", false])
        return {number: "0x0", hash: options.genesis ?? deployment.networkFingerprint.genesisHash}
      }
      assert.deepEqual(args, [toQuantity(block), false])
      return {number: args[0], hash: options.hashes?.[checks++] ?? hash}
    },
    async call(tx: TransactionRequest) {
      assert.equal(tx.blockTag, block)
      assert.ok(tx.data)
      for (const {contract, method, respond} of reads) {
        if (tx.to !== deployment.contracts[contract].address) continue
        const abi = gameDataInterface(contract)
        const getter = abi.getFunction(method)!
        assert.equal(getter.stateMutability, "view")
        if (!tx.data.startsWith(getter.selector)) continue
        const args = Array.from(abi.decodeFunctionData(getter, tx.data)) as bigint[]
        calls.push({contract, method, args})
        return abi.encodeFunctionResult(getter, respond(...args))
      }
      assert.fail("Unexpected RPC call")
    },
  } as unknown as JsonRpcProvider
  return {
    deployment,
    provider,
    calls,
    on(contract: ContractName, method: string, respond: Response) {
      reads.push({contract, method, respond})
    },
  }
}

async function fixture(t: TestContext, options?: Parameters<typeof rpc>[0]) {
  const root = await mkdtemp(join(tmpdir(), "game-data-diff-"))
  t.after(() => rm(root, {recursive: true, force: true}))
  const output = join(root, "reports")
  const mockRpc = rpc(options)
  return {
    ...mockRpc,
    output,
    run: (domains: string[], requestedBlock = block) =>
      writeGameDataDiff({
        provider: mockRpc.provider,
        deployment: mockRpc.deployment,
        block: requestedBlock,
        domains,
        output,
      }),
    async json(file: string) {
      return JSON.parse(await readFile(join(output, `${file}.json`), "utf8"))
    },
  }
}

it("reports pinned managed scope, aligned records, decoded values, and mutation blockers", bounded, async (t) => {
  const f = await fixture(t)
  const {byId, knownIds} = getDesiredAvatars()
  const aligned = byId.get(9)
  const edited = byId.get(10001)
  assert.ok(aligned)
  assert.ok(edited)
  f.on("playerNFT", "getAvatar", (id) => [
    id === 9n ? aligned : id === 10001n ? {...edited, imageURI: "old.jpg"} : ["", "", "", [0, 0]],
  ])
  f.on("clans", "getTierIds", () => {
    assert.ok(existsSync(join(f.output, "avatars.json")), "Publish the first domain before reading the next")
    assert.ok(!existsSync(join(f.output, "summary.json")))
    return [[1, 2, 4]]
  })
  f.on("clans", "getTier", (id) => [
    id === 1n ? allClanTiersBeta[0] : id === 2n ? {...allClanTiersBeta[1], price: 1n} : {...allClanTiersBeta[2], id: 4},
  ])

  const summary = await f.run(["avatars", "clan-tiers"])
  assert.equal(summary.status, "complete")
  assert.deepEqual(summary.observationBlock, {number: block, hash})
  assert.deepEqual(await f.json("summary"), summary)
  assert.deepEqual((await readdir(f.output)).sort(), ["avatars.json", "clan-tiers.json", "summary.json"])
  assert.deepEqual(
    f.calls
      .filter(({method}) => method === "getAvatar")
      .map(({args: [id]}) => Number(id))
      .sort((a, b) => a - b),
    [...knownIds].sort((a, b) => a - b)
  )

  const avatars = await f.json("avatars")
  assert.match(avatars.scope, /other IDs are not discoverable/)
  assert.deepEqual(avatars.observationBlock, summary.observationBlock)
  assert.deepEqual(avatars.counts, {
    current: 2,
    desired: byId.size,
    aligned: 1,
    add: byId.size - 2,
    update: 1,
    remove: 0,
    blocked: 0,
  })
  assert.equal(avatars.current[9].name, "Chimp")
  const avatarEdit = avatars.changes.find(({key}: {key: string}) => key === "10001")
  assert.ok(avatarEdit)
  assert.equal(avatarEdit.action, "update")
  assert.equal(avatarEdit.before.imageURI, "old.jpg")
  assert.equal(avatarEdit.after.name, "Archmage Felus")
  assert.equal(avatarEdit.after.imageURI, "10001.jpg")

  const tiers = await f.json("clan-tiers")
  assert.deepEqual(tiers.counts, {current: 3, desired: 3, aligned: 1, add: 1, update: 1, remove: 1, blocked: 1})
  assert.equal(tiers.changes[0].before.price, "1")
  assert.equal(tiers.changes[0].after.price, allClanTiersBeta[1].price.toString())
  assert.equal(tiers.changes[2].key, "4")
  assert.equal(tiers.changes[2].after, null)
  assert.equal(tiers.changes[2].blocker, "Clan tiers have no removal API.")
  assert.deepEqual(Object.keys(tiers.changes[0]), ["key", "action", "before", "after", "blocker"])
  for (const report of [avatars, tiers, summary]) {
    assert.equal(report.mode, "diagnostic-only")
    for (const field of ["operations", "planHash", "calldata", "data"]) assert.ok(!(field in report))
  }
})

const releaseDomains = ["promotions", "global-events", "supporter-packs"]

// Expected getter configuration from the reviewed comparison, independent of the manifest inputs.
const reviewedPromotion = {
  promotion: 6,
  startTime: 1_787_443_200,
  numDays: 21,
  numDailyRandomItemsToPick: 0,
  minTotalXP: 0,
  tokenCost: 0,
  questPrerequisiteId: 0,
  redeemCodeLength: 0,
  adminOnly: false,
  promotionTiedToUser: false,
  promotionTiedToPlayer: true,
  promotionMustOwnPlayer: true,
  evolvedHeroOnly: true,
  isMultiday: true,
  brushCostMissedDay: 0,
  numDaysHitNeededForStreakBonus: 0,
  numDaysClaimablePeriodStreakBonus: 0,
  numRandomStreakBonusItemsToPick1: 0,
  numRandomStreakBonusItemsToPick2: 0,
  randomStreakBonusItemTokenIds1: [],
  randomStreakBonusAmounts1: [],
  randomStreakBonusItemTokenIds2: [],
  randomStreakBonusAmounts2: [],
  guaranteedStreakBonusItemTokenIds: [],
  guaranteedStreakBonusAmounts: [],
  guaranteedItemTokenIds: [65480],
  guaranteedAmounts: [5],
  randomItemTokenIds: [],
  randomAmounts: [],
}
const reviewedEvent = {
  startTime: 1_769_126_400,
  endTime: 1_777_248_000,
  rewardItemTokenId: 65457,
  rewardItemAmountPerInput: 1,
  inputItemTokenId: 65458,
  inputItemMaxAmount: 150_000,
}
const reviewedPack = {
  offeredPrice: "1",
  itemTokenIds: [15712, 15968, 65451],
  itemQuantities: [1, 1, 1],
  startTimestamp: 1_768_670_998,
  brushToGive: "1",
}

it("aligns the three exact reviewed Sonic beta releases and reads only their IDs", bounded, async (t) => {
  const f = await fixture(t)
  f.on("promotions", "getActivePromotion", () => [reviewedPromotion])
  f.on("globalEvent", "getGlobalEvent", () => [{...reviewedEvent, totalInputAmount: 123}])
  f.on("shop", "getSupporterPackOfferConfig", () => [true, reviewedPack])

  const summary = await f.run(releaseDomains)
  assert.equal(summary.status, "complete")
  assert.equal(summary.deploymentId, "sonic-beta")
  assert.equal(summary.profile, "beta")
  assert.deepEqual(f.calls, [
    {contract: "promotions", method: "getActivePromotion", args: [6n]},
    {contract: "globalEvent", method: "getGlobalEvent", args: [1n]},
    {contract: "shop", method: "getSupporterPackOfferConfig", args: [1n]},
  ])
  for (const [domain, key, expected] of [
    ["promotions", "6", reviewedPromotion],
    ["global-events", "1", reviewedEvent],
    ["supporter-packs", "1", reviewedPack],
  ] as const) {
    const report = await f.json(domain)
    assert.equal(report.status, "available")
    assert.deepEqual(report.counts, {current: 1, desired: 1, aligned: 1, add: 0, update: 0, remove: 0, blocked: 0})
    assert.deepEqual(report.changes, [])
    for (const records of [report.current, report.desired]) {
      assert.deepEqual(Object.keys(records), [key])
      assert.deepEqual(JSON.parse(records[key]), expected)
    }
  }
})

it("keeps release domains observed-only on unmanifested Sonic live", bounded, async (t) => {
  const f = await fixture(t, {deployment: live})
  const pack = {...reviewedPack, offeredPrice: (2n ** 70n).toString()}
  const tuple = gameDataInterface("promotions").getFunction("getActivePromotion")!.outputs[0]
  const empty = tuple.components!.map(({type, baseType}) => (baseType === "array" ? [] : type === "bool" ? false : 0))
  f.on("promotions", "getActivePromotion", (id) => [id === 11n ? [11, 1_690_000_000, ...empty.slice(2)] : empty])
  f.on("globalEvent", "getGlobalEvent", () => [[1_770_000_000, 0, 4, 2, 3, 150_000, 123]])
  f.on("shop", "getSupporterPackOfferConfig", () => [true, pack])

  const summary = await f.run(releaseDomains)
  assert.equal(summary.status, "complete")
  assert.equal(summary.deploymentId, "sonic-live")
  assert.equal(summary.profile, "live")
  for (const domain of releaseDomains) {
    const report = await f.json(domain)
    assert.equal(report.status, "observed-only")
    assert.ok(report.scope)
    assert.equal(report.desired, null)
    assert.ok(!("changes" in report))
    assert.deepEqual(report.counts, {current: 1})
  }
  assert.equal((await f.json("promotions")).current[11].startTime, 1_690_000_000)
  assert.equal((await f.json("global-events")).current[1].inputItemMaxAmount, 150_000)
  assert.equal((await f.json("supporter-packs")).current[1].offeredPrice, pack.offeredPrice)
})

it("uses the managed supporter-packs alias and blocks creating a missing beta pack", bounded, async (t) => {
  const f = await fixture(t)
  f.on("shop", "getSupporterPackOfferConfig", (id) => {
    assert.equal(id, 1n)
    return [false, [0, [], [], 0, 0]]
  })
  const summary = await f.run(["supporter-packs"])
  assert.equal(summary.status, "complete")
  const report = await f.json("supporter-packs")
  assert.equal(report.status, "available")
  assert.deepEqual(report.current, {})
  assert.deepEqual(report.counts, {current: 0, desired: 1, aligned: 0, add: 1, update: 0, remove: 0, blocked: 1})
  const [{key, action, before, after, blocker}] = report.changes
  assert.deepEqual({key, action, before}, {key: "1", action: "add", before: null})
  assert.deepEqual(JSON.parse(after), reviewedPack)
  assert.match(blocker, /cannot create inventory/)
})

it("redacts failed reads, writes no fabricated records, and continues with later domains", bounded, async (t) => {
  const f = await fixture(t)
  f.on("globalEvent", "getGlobalEvent", () => {
    throw new Error(secret)
  })
  f.on("clans", "getTierIds", () => [[1]])
  f.on("clans", "getTier", () => [allClanTiersBeta[0]])
  const summary = await f.run(["global-events", "clan-tiers"])
  assert.equal(summary.status, "partial")
  assert.deepEqual(
    summary.domains.map(({status}) => status),
    ["unreadable", "available"]
  )
  const report = await f.json("global-events")
  for (const field of ["current", "desired", "counts", "changes"]) assert.ok(!(field in report))
  assert.match(report.error, /Could not read or compare/)
  for (const file of ["global-events", "summary"]) {
    assert.ok(!(await readFile(join(f.output, `${file}.json`), "utf8")).includes(secret))
  }
})

it("rejects wrong chain identity, old blocks, and invalid domain selections before writing", bounded, async (t) => {
  const wrongChain = await fixture(t, {chainId: 1})
  const wrongGenesis = await fixture(t, {genesis: changedHash})
  await assert.rejects(wrongChain.run(["clan-tiers"]), /chain ID does not match/)
  await assert.rejects(wrongGenesis.run(["clan-tiers"]), /genesis hash does not match/)
  await assert.rejects(wrongChain.run(["clan-tiers"], beta.deploymentBlock - 1), /predates/)
  await assert.rejects(wrongChain.run(["../outside"]), /not a canonical/)
  await assert.rejects(wrongChain.run(["supporter-packs", "shop-supporter-packs"]), /distinct domains/)
  for (const f of [wrongChain, wrongGenesis]) {
    assert.ok(!existsSync(f.output))
    assert.deepEqual(f.calls, [])
  }
})

it("invalidates the run on a block hash change and refuses to reuse its directory", bounded, async (t) => {
  const f = await fixture(t, {hashes: [hash, hash, changedHash]})
  f.on("clans", "getTierIds", () => [[1]])
  f.on("clans", "getTier", () => [allClanTiersBeta[0]])
  f.on("globalEvent", "getGlobalEvent", () => [[1, 2, 3, 4, 5, 6, 7]])
  const summary = await f.run(["clan-tiers", "global-events", "supporter-packs"])
  assert.equal(summary.status, "invalidated")
  assert.match(summary.error!, /hash changed/)
  assert.deepEqual(
    summary.domains.map(({domain}) => domain),
    ["clan-tiers"]
  )
  assert.deepEqual((await readdir(f.output)).sort(), ["clan-tiers.json", "summary.json"])
  await assert.rejects(f.run(["clan-tiers"]), /does not already exist/)
  assert.deepEqual(await f.json("summary"), summary)
  assert.deepEqual(
    f.calls.map(({method}) => method),
    ["getTierIds", "getTier", "getGlobalEvent"]
  )
})
