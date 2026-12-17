import assert from "node:assert/strict"
import {it} from "node:test"
import {AbiCoder, getAddress, id, Interface, keccak256, parseEther} from "ethers"
import {ActivityType, activityPointsCalculations} from "./data/activityPointsCalculations"
import {allBlackMarketItems, blackMarketCollection} from "./data/blackMarketItems"
import {loadDeploymentRegistry, type DeploymentRegistry} from "./deploymentRegistry"
import type {GameDataAdapter, GameDataContext, GameDataSnapshot} from "./gameDataAdapter"
import {
  adminAdapters,
  createManagedAdminAdapters,
  createManagedEventAdapters,
  type PromotionManifestEntry,
  type SupporterPackManifestEntry,
} from "./gameDataAdmin"
import {adaptersFor} from "./gameDataReconciliation"

const live = loadDeploymentRegistry("sonic-live")
const beta = loadDeploymentRegistry("sonic-beta")

function adapter(domain: string, adapters = adminAdapters) {
  const found = adapters.find((candidate) => candidate.domain === domain)
  assert.ok(found, domain)
  return found
}

function context(deployment: DeploymentRegistry, read: GameDataContext["read"]): GameDataContext {
  return {
    deployment,
    read,
    scan: async () => assert.fail("Unexpected scan"),
    map: (rows, fn) => Promise.all(rows.map(fn)),
  }
}

function mutation(adapter: GameDataAdapter, ctx: GameDataContext, snapshot: GameDataSnapshot, key: string) {
  const before = snapshot.current[key] ?? null
  const after = snapshot.desired[key] ?? null
  assert.notEqual(before, after)
  return adapter.mutation(
    {key, action: before === null ? "add" : after === null ? "remove" : "update", before, after},
    ctx
  )
}

const supporterPackTuple =
  "(uint80 offeredPrice,uint16[] itemTokenIds,uint16[] itemQuantities,uint32 startTimestamp,uint96 brushToGive)"

const abi = new Interface([
  `function getSupporterPackOfferConfig(uint24 packId) view returns (bool configured,${supporterPackTuple} config)`,
  "function setSupporterPackOffer(uint24 packId,uint80 offeredPrice,bytes32 expectedConfigHash)",
  "function setGroupLimit(uint256 groupId,uint256 limit)",
  "function setFunctionGroup(address target,bytes4 selector,uint256 groupId)",
  "function getPointsCalculation(uint8 activityType) view returns ((uint8 use,uint16 base,uint16 multiplier,uint16 divider,uint64 maxPointsPerDay))",
  "function addPointsCalculation(uint8 activityType,uint8 calculation,uint16 base,uint16 multiplier,uint16 divider,uint64 maxPointsPerDay)",
  "function getShopCollection(uint256 eventId) view returns (uint16 acceptedItemId,(uint128 price,uint16 tokenId,uint16 amountPerPurchase,uint16 currentStock,uint16 stock,bool isActive)[] shopItems)",
  "function addShopItems((uint128 price,uint16 tokenId,uint16 amountPerPurchase,uint16 currentStock,uint16 stock,bool isActive)[] items,uint256 eventId)",
  "function setAcceptedItemId(uint256 eventId,uint16 itemId)",
  "function getGlobalEvent(uint256 eventId) view returns ((uint40 startTime,uint40 endTime,uint24 rewardItemTokenId,uint24 rewardItemAmountPerInput,uint24 inputItemTokenId,uint24 inputItemMaxAmount,uint24 totalInputAmount))",
  "function addGlobalEvents(uint256[] eventIds,(uint40 startTime,uint40 endTime,uint24 rewardItemTokenId,uint24 rewardItemAmountPerInput,uint24 inputItemTokenId,uint24 inputItemMaxAmount,uint24 totalInputAmount)[] events)",
])

function readResult(method: string, values: readonly unknown[]) {
  const result = abi.decodeFunctionResult(method, abi.encodeFunctionResult(method, values))
  return result.length === 1 ? result[0] : result
}

function assertCall(call: ReturnType<GameDataAdapter["mutation"]>, method: string, args: readonly unknown[]) {
  assert.deepEqual(call, {method, args})
  assert.notEqual(abi.encodeFunctionData(method, args), "0x")
}

it("resolves subsidy targets and limits from the selected deployment without clearing unlisted keys", async () => {
  const subsidy = adapter("session-subsidy-limits")
  const shop = "buy(address,uint16,uint256)"
  const shopSelector = id(shop).slice(0, 10)
  const brushSelector = id("approve(address,uint256)").slice(0, 10)
  for (const deployment of [live, beta]) {
    const address = getAddress(deployment.contracts.shop.address)
    const {brush} = deployment.externals
    const seen: string[] = []
    const ctx = context(deployment, async (contract, method, args = []) => {
      assert.equal(contract, "gameSubsidisationRegistry")
      if (method === "groupDailyLimits") return args[0] === 1 ? 1n : 0n
      assert.equal(method, "functionToLimitGroup")
      seen.push(`${args[0]}:${args[1]}`)
      return args[0] === address && args[1] === shopSelector ? 99n : 0n
    })
    const snapshot = await subsidy.read(ctx)
    assert.equal(seen.length, 91)
    const claim = id("claimTokens(uint256[])").slice(0, 10)
    assert.deepEqual(
      seen.filter((key) => key.endsWith(`:${claim}`)),
      [`${getAddress(deployment.contracts.orderbookV2.address)}:${claim}`]
    )
    assert.ok(seen.includes(`${getAddress(brush)}:${brushSelector}`))
    assert.ok(seen.includes(`${address}:${shopSelector}`))
    const key = `function:${address.toLowerCase()}:${shopSelector}`
    assertCall(mutation(subsidy, ctx, snapshot, key), "setFunctionGroup", [address, shopSelector, 3])
    if (deployment.profile === "beta") {
      assertCall(mutation(subsidy, ctx, snapshot, "group:1"), "setGroupLimit", [1, 10])
    } else {
      assert.equal(snapshot.current["group:1"], snapshot.desired["group:1"])
    }
    assert.match(
      String(subsidy.mutation({key: "group:999", action: "remove", before: "1", after: null}, ctx)),
      /not managed/
    )
  }
})

it("reads an unwrapped activity calculation and sets only the listed admin values", async () => {
  const activity = adapter("activity-point-calculations")
  const match = activityPointsCalculations[0]
  const drift = activityPointsCalculations[1]
  const missing = activityPointsCalculations[2]
  const readIds: unknown[] = []
  const ctx = context(live, async (contract, method, [id] = []) => {
    assert.equal(contract, "activityPoints")
    assert.equal(method, "getPointsCalculation")
    readIds.push(id)
    if (id === match[0]) return readResult(method, [match.slice(1)])
    if (id === drift[0]) return readResult(method, [[1, 9, 0, 0, 2n ** 63n]])
    return readResult(method, [[0, 0, 0, 0, 0]])
  })
  const snapshot = await activity.read(ctx)
  assert.equal(readIds.length, activityPointsCalculations.length)
  assert.ok(!readIds.includes(ActivityType.orderbook_evt_claimedtokens))
  assert.equal(snapshot.current[match[0]], snapshot.desired[match[0]])
  assert.ok(snapshot.current[drift[0]].includes((2n ** 63n).toString()))
  assertCall(mutation(activity, ctx, snapshot, String(drift[0])), "addPointsCalculation", drift)
  assertCall(mutation(activity, ctx, snapshot, String(missing[0])), "addPointsCalculation", missing)
  assert.match(String(activity.mutation({key: "30", action: "remove", before: "1", after: null}, ctx)), /not managed/)
})

it("ignores black-market runtime state and unlisted items, and blocks edits that reset stock", async () => {
  const market = adapter("black-market-collections")
  const {eventId, acceptedItemId} = blackMarketCollection
  const matching = allBlackMarketItems.find((item) => item.stock > 0)!
  const drift = allBlackMarketItems[0]
  const missing = allBlackMarketItems.find((item) => item.stock > 0 && item !== matching)!
  const unlisted = 65535
  const keyOf = ({tokenId}: {tokenId: number}) => `item:${tokenId}`
  const ctx = context(live, async (contract, method, args) => {
    assert.equal(contract, "blackMarketTrader")
    assert.equal(method, "getShopCollection")
    assert.deepEqual(args, [eventId])
    return readResult(method, [
      0,
      [
        {...drift, price: drift.price + 1n},
        {...matching, currentStock: 1, isActive: true},
        {...matching, tokenId: unlisted},
      ],
    ])
  })
  const snapshot = await market.read(ctx)
  assert.equal(snapshot.current[keyOf(matching)], snapshot.desired[keyOf(matching)])
  assert.equal(snapshot.current[`item:${unlisted}`], undefined)
  assertCall(mutation(market, ctx, snapshot, "acceptedItemId"), "setAcceptedItemId", [eventId, acceptedItemId])
  assert.match(String(mutation(market, ctx, snapshot, keyOf(drift))), /resets live stock/)
  assert.match(
    String(market.mutation({key: "acceptedItemId", action: "update", before: "1", after: "2"}, ctx)),
    /pending purchases/
  )
  assertCall(mutation(market, ctx, snapshot, keyOf(missing)), "addShopItems", [
    [{...missing, currentStock: 0, isActive: false}],
    eventId,
  ])
  assert.match(
    String(market.mutation({key: `item:${unlisted}`, action: "remove", before: "1", after: null}, ctx)),
    /not inferred/
  )
})

it("registers reviewed release adapters only for the Sonic beta deployment and profile", () => {
  const domains = ["global-events", "promotions", "shop-supporter-packs"]
  const releaseDomainsFor = (deployment: DeploymentRegistry) =>
    adaptersFor(deployment)
      .map(({domain}) => domain)
      .filter((domain) => domains.includes(domain))
      .sort()

  assert.deepEqual(releaseDomainsFor(beta), domains)
  assert.deepEqual(releaseDomainsFor(live), [])
  assert.deepEqual(releaseDomainsFor({...live, deploymentId: beta.deploymentId}), [])
  assert.deepEqual(releaseDomainsFor({...live, profile: beta.profile}), [])
})

it("requires explicit deployment and ID opt-in for event releases and preserves contribution state", async () => {
  assert.ok(
    adminAdapters.every(({domain}) => !["global-events", "promotions", "shop-supporter-packs"].includes(domain))
  )
  const target = {deploymentId: live.deploymentId, profile: live.profile}
  assert.deepEqual(createManagedEventAdapters(target), [])
  assert.deepEqual(createManagedEventAdapters({...target, globalEvents: []}), [])
  const {eventId, ...config} = {
    eventId: 2n ** 64n,
    startTime: 2_000_000_000,
    endTime: 2_000_000_100,
    rewardItemTokenId: 1,
    rewardItemAmountPerInput: 1,
    inputItemTokenId: 2,
    inputItemMaxAmount: 100,
  }
  const row = {eventId, ...config}
  const events = adapter("global-events", createManagedEventAdapters({...target, globalEvents: [row]}))
  assert.throws(() => createManagedEventAdapters({...target, globalEvents: [row, row]}), /Duplicate/)
  const skip = context({...live, profile: beta.profile}, async () => assert.fail("Unexpected read for another profile"))
  assert.deepEqual(await events.read(skip), {desired: {}, current: {}})
  assert.match(
    String(events.mutation({key: String(eventId), action: "add", before: null, after: "1"}, skip)),
    /not opted in/
  )
  const key = String(eventId)
  const ctxFor = (startTime: number, inputItemMaxAmount: number, totalInputAmount: number) =>
    context(live, async (contract, method, args) => {
      assert.equal(contract, "globalEvent")
      assert.equal(method, "getGlobalEvent")
      assert.deepEqual(args, [eventId])
      return readResult(method, [{...config, startTime, inputItemMaxAmount, totalInputAmount}])
    })
  const matching = await events.read(ctxFor(config.startTime, 100, 75))
  assert.deepEqual(matching.current, matching.desired)
  const drift = ctxFor(config.startTime, 75, 75)
  assert.match(String(mutation(events, drift, await events.read(drift), key)), /contributions/)
  const missing = ctxFor(0, 0, 0)
  assertCall(mutation(events, missing, await events.read(missing), key), "addGlobalEvents", [
    [eventId],
    [{...config, totalInputAmount: 0}],
  ])
})

it("compares a promotion manifest against packed day and cost fields and only adds missing IDs", async () => {
  const input: PromotionManifestEntry = {
    promotion: 7,
    startTime: 2_000_000_000,
    endTime: 2_000_000_000 + 2 * 86_400,
    tokenCost: parseEther("3"),
    brushCostMissedDay: parseEther("4"),
    numDailyRandomItemsToPick: 0,
    minTotalXP: 10,
    redeemCodeLength: 0,
    adminOnly: false,
    promotionTiedToUser: false,
    promotionTiedToPlayer: true,
    promotionMustOwnPlayer: true,
    evolvedHeroOnly: true,
    isMultiday: true,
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
    guaranteedItemTokenIds: [1],
    guaranteedAmounts: [4],
    randomItemTokenIds: [],
    randomAmounts: [],
    questPrerequisiteId: 0,
  }
  const target = {deploymentId: live.deploymentId, profile: live.profile}
  const promotions = adapter("promotions", createManagedEventAdapters({...target, promotions: [input]}))
  const {endTime, tokenCost, brushCostMissedDay, ...fields} = input
  const result = Object.fromEntries(
    Object.entries({...fields, numDays: 2, tokenCost: 3, brushCostMissedDay: 40}).map(([key, value]) => [
      key,
      Array.isArray(value) ? value.map(BigInt) : typeof value === "number" ? BigInt(value) : value,
    ])
  )
  const ctxFor = (state: Record<string, unknown>) =>
    context(live, async (contract, method, args) => {
      assert.equal(contract, "promotions")
      assert.equal(method, "getActivePromotion")
      assert.deepEqual(args, [input.promotion])
      return state
    })
  const matching = await promotions.read(ctxFor(result))
  assert.deepEqual(matching.current, matching.desired)
  const drift = ctxFor({...result, numDays: 3n})
  assert.match(
    String(mutation(promotions, drift, await promotions.read(drift), String(input.promotion))),
    /player claims/
  )
  const missing = ctxFor({promotion: 0n})
  assert.deepEqual(mutation(promotions, missing, await promotions.read(missing), String(input.promotion)), {
    method: "addPromotions",
    args: [[input]],
  })
  assert.throws(() => createManagedEventAdapters({...target, promotions: [{...input, endTime: endTime + 1}]}), /dates/)
})

it("registers only explicit supporter pack IDs and emits a guarded offer update with no inventory argument", async () => {
  const target = {deploymentId: live.deploymentId, profile: live.profile}
  assert.deepEqual(createManagedAdminAdapters(target), [])
  assert.deepEqual(createManagedAdminAdapters({...target, supporterPacks: []}), [])
  const pack: SupporterPackManifestEntry = {
    packId: 76,
    offeredPrice: 0n,
    itemTokenIds: [1, 2],
    itemQuantities: [2, 1],
    startTimestamp: 2_000_000_000,
    brushToGive: 2n ** 89n,
  }
  const globalEvents = [
    {
      eventId: 27n,
      startTime: 2_000_000_000,
      endTime: 0,
      rewardItemTokenId: 1,
      rewardItemAmountPerInput: 1,
      inputItemTokenId: 2,
      inputItemMaxAmount: 10,
    },
  ]
  const registered = createManagedAdminAdapters({...target, globalEvents, supporterPacks: [pack]})
  assert.deepEqual(
    registered.map(({domain}) => domain),
    ["global-events", "shop-supporter-packs"]
  )
  const packs = adapter("shop-supporter-packs", registered)
  const key = String(pack.packId)
  const beforePrice = 2n ** 79n
  const ctxFor = (configured: boolean, config: SupporterPackManifestEntry) =>
    context(live, async (contract, method, args) => {
      assert.equal(contract, "shop")
      assert.equal(method, "getSupporterPackOfferConfig")
      assert.deepEqual(args, [pack.packId])
      return readResult(method, [configured, config])
    })
  const offered = {...pack, offeredPrice: beforePrice}
  const ctx = ctxFor(true, offered)
  const snapshot = await packs.read(ctx)
  assert.deepEqual(Object.keys(snapshot.current), [key])
  assert.deepEqual(Object.keys(snapshot.desired), [key])
  assert.ok(snapshot.current[key].includes(String(beforePrice)))
  assert.ok(!snapshot.current[key].includes("amountRemaining"))
  const expectedHash = keccak256(
    AbiCoder.defaultAbiCoder().encode(
      [supporterPackTuple],
      [[beforePrice, offered.itemTokenIds, offered.itemQuantities, offered.startTimestamp, offered.brushToGive]]
    )
  )
  assertCall(mutation(packs, ctx, snapshot, key), "setSupporterPackOffer", [pack.packId, 0n, expectedHash])
  const disabled = await packs.read(ctxFor(true, pack))
  assert.deepEqual(disabled.current, disabled.desired)

  const repriced = adapter(
    "shop-supporter-packs",
    createManagedAdminAdapters({...target, supporterPacks: [{...pack, offeredPrice: beforePrice + 1n}]})
  )
  assertCall(mutation(repriced, ctx, await repriced.read(ctx), key), "setSupporterPackOffer", [
    pack.packId,
    beforePrice + 1n,
    expectedHash,
  ])

  const drift = ctxFor(true, {...offered, itemTokenIds: [2, 1]})
  assert.match(String(mutation(packs, drift, await packs.read(drift), key)), /do not match/)
  const unknown = ctxFor(false, {...pack, itemTokenIds: [], itemQuantities: [], startTimestamp: 0, brushToGive: 0n})
  assert.match(String(mutation(packs, unknown, await packs.read(unknown), key)), /never used/)
  assert.match(
    String(packs.mutation({key, action: "remove", before: snapshot.current[key], after: null}, ctx)),
    /zero offered price/
  )

  for (const deployment of [beta, {...live, deploymentId: "another-live"}]) {
    const other = context(deployment, async () => assert.fail("Unexpected read for a different deployment"))
    assert.deepEqual(await packs.read(other), {desired: {}, current: {}})
    assert.match(
      String(
        packs.mutation({key, action: "update", before: snapshot.current[key], after: snapshot.desired[key]}, other)
      ),
      /not opted in/
    )
  }
  assert.throws(
    () => createManagedAdminAdapters({...target, supporterPacks: [pack, pack]}),
    /Duplicate supporter pack ID/
  )
  assert.throws(
    () => createManagedAdminAdapters({...target, supporterPacks: [{...pack, offeredPrice: 2n ** 80n}]}),
    /Invalid supporter pack/
  )
})
