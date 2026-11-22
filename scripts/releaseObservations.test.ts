import assert from "node:assert/strict"
import {it} from "node:test"
import type {JsonRpcProvider, TransactionRequest} from "ethers"
import {gameDataContext, gameDataInterface} from "./gameDataAdapter"
import {loadDeploymentRegistry, type ContractName} from "./deploymentRegistry"
import {observeReleaseDomain} from "./releaseObservations"

const live = loadDeploymentRegistry("sonic-live")
const beta = loadDeploymentRegistry("sonic-beta")
const blockTag = 81_234_567

function fixture(
  contract: ContractName,
  method: string,
  respond: (id: bigint) => readonly unknown[] | null,
  deployment = live
) {
  const abi = gameDataInterface(contract)
  const getter = abi.getFunction(method)
  assert.ok(getter)
  assert.equal(getter.stateMutability, "view")
  const ids: bigint[] = []
  const provider = {
    async call(tx: TransactionRequest) {
      assert.equal(tx.to, deployment.contracts[contract].address)
      assert.equal(tx.blockTag, blockTag)
      assert.ok(tx.data)
      const [id] = abi.decodeFunctionData(getter, tx.data)
      ids.push(id)
      const result = respond(id)
      return result === null ? "0x" : abi.encodeFunctionResult(getter, result)
    },
  } as unknown as JsonRpcProvider
  return {ctx: gameDataContext(provider, deployment, blockTag), ids}
}

it("reads the complete Solidity promotion ID range and includes expired stored configuration", async () => {
  const stored = {
    promotion: 11,
    startTime: 1_690_000_000,
    numDays: 10,
    numDailyRandomItemsToPick: 2,
    minTotalXP: 2 ** 40 - 1,
    tokenCost: 30,
    questPrerequisiteId: 42,
    redeemCodeLength: 8,
    adminOnly: false,
    promotionTiedToUser: true,
    promotionTiedToPlayer: false,
    promotionMustOwnPlayer: true,
    evolvedHeroOnly: true,
    isMultiday: true,
    brushCostMissedDay: 35,
    numDaysHitNeededForStreakBonus: 6,
    numDaysClaimablePeriodStreakBonus: 3,
    numRandomStreakBonusItemsToPick1: 1,
    numRandomStreakBonusItemsToPick2: 2,
    randomStreakBonusItemTokenIds1: [3, 2],
    randomStreakBonusAmounts1: [32, 21],
    randomStreakBonusItemTokenIds2: [4],
    randomStreakBonusAmounts2: [43],
    guaranteedStreakBonusItemTokenIds: [5],
    guaranteedStreakBonusAmounts: [54],
    guaranteedItemTokenIds: [6],
    guaranteedAmounts: [65],
    randomItemTokenIds: [7, 8],
    randomAmounts: [76, 2 ** 32 - 1],
  }
  const empty = Object.fromEntries(
    Object.entries(stored).map(([key, value]) => [
      key,
      Array.isArray(value) ? [] : typeof value === "boolean" ? false : 0,
    ])
  )
  const {ctx, ids} = fixture("promotions", "getActivePromotion", (id) => [id === 11n ? stored : empty])

  const result = await observeReleaseDomain("promotions", ctx)
  assert.deepEqual(ids, [1n, 2n, 3n, 4n, 5n, 6n, 7n, 8n, 9n, 10n, 11n])
  assert.match(result.scope, /All non-NONE Solidity Promotion IDs/)
  assert.deepEqual(result.records, {11: stored})
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

it("checks only the repository-derived global event ID and omits contributions and unset slots", async () => {
  const config = {
    startTime: 1_770_000_000,
    endTime: 0,
    rewardItemTokenId: 4,
    rewardItemAmountPerInput: 2,
    inputItemTokenId: 3,
    inputItemMaxAmount: 150_000,
  }
  const {ctx, ids} = fixture("globalEvent", "getGlobalEvent", () => [{...config, totalInputAmount: 123}])
  const result = await observeReleaseDomain("global-events", ctx)
  assert.deepEqual(ids, [1n])
  assert.match(result.scope, /scripts\/addGlobalEvents\.ts and scripts\/deployWinter26Release\.ts/)
  assert.match(result.scope, /Other IDs are not checked/)
  assert.deepEqual(result.records, {1: config})
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)

  const empty = fixture("globalEvent", "getGlobalEvent", () => [[0, 0, 0, 0, 0, 0, 0]])
  assert.deepEqual((await observeReleaseDomain("global-events", empty.ctx)).records, {})
  assert.deepEqual(empty.ids, [1n])
})

it("observes only supporter pack ID 1, preserves wide integers, and uses the configured flag", async () => {
  const config = {
    offeredPrice: 2n ** 80n - 1n,
    itemTokenIds: [4, 2],
    itemQuantities: [10, 20],
    startTimestamp: 1_770_000_000,
    brushToGive: 2n ** 96n - 1n,
  }
  const {ctx, ids} = fixture("shop", "getSupporterPackOfferConfig", () => [true, config], beta)
  const result = await observeReleaseDomain("shop-supporter-packs", ctx)
  assert.deepEqual(ids, [1n])
  assert.match(result.scope, /scripts\/deployWinter26Release\.ts/)
  assert.match(result.scope, /Other IDs are not checked/)
  assert.match(result.scope, /An unconfigured ID may have been used before/)
  assert.deepEqual(result.records, {
    1: {...config, offeredPrice: config.offeredPrice.toString(), brushToGive: config.brushToGive.toString()},
  })
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)

  const zero = {offeredPrice: 0, itemTokenIds: [], itemQuantities: [], startTimestamp: 0, brushToGive: 0}
  const disabled = fixture("shop", "getSupporterPackOfferConfig", () => [true, zero])
  assert.deepEqual((await observeReleaseDomain("shop-supporter-packs", disabled.ctx)).records, {
    1: {...zero, offeredPrice: "0", brushToGive: "0"},
  })
  const missing = fixture("shop", "getSupporterPackOfferConfig", () => [false, zero])
  assert.deepEqual((await observeReleaseDomain("shop-supporter-packs", missing.ctx)).records, {})
})

it("rejects unsupported domains without reads and does not turn unavailable getters into absent records", async () => {
  const {ctx, ids} = fixture("shop", "getSupporterPackOfferConfig", () => null)
  await assert.rejects(observeReleaseDomain("unknown", ctx), /Unsupported release observation domain: unknown/)
  assert.deepEqual(ids, [])
  await assert.rejects(observeReleaseDomain("shop-supporter-packs", ctx), {code: "BAD_DATA"})
  assert.deepEqual(ids, [1n])
})
