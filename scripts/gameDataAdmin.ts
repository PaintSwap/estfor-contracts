import {AbiCoder, getAddress, keccak256} from "ethers"
import {activityPointsCalculations} from "./data/activityPointsCalculations"
import {allBlackMarketItems, blackMarketCollection, type ShopItem} from "./data/blackMarketItems"
import {getSubsidyGroups} from "./data/groupSubsidyLimits"
import type {DeploymentRegistry} from "./deploymentRegistry"
import {canonicalValue, type GameDataAdapter, type GameDataCall} from "./gameDataAdapter"

type Uint = number | bigint
const uint = (value: Uint) => BigInt(value).toString()

function subsidyEntries(deployment: DeploymentRegistry) {
  const entries = new Map<string, {getter: string; args: readonly unknown[]; value: number; call: GameDataCall}>()
  const groups = getSubsidyGroups(deployment)
  for (const {groupId, limit} of groups) {
    const value = limit * (deployment.profile === "beta" ? 10 : 1)
    const args = [groupId]
    entries.set(`group:${groupId}`, {
      getter: "groupDailyLimits",
      args,
      value,
      call: {method: "setGroupLimit", args: [...args, value]},
    })
  }
  for (const {selectors} of groups) {
    for (const {contract, selector, groupId} of selectors) {
      const address = getAddress(contract)
      const key = `function:${address.toLowerCase()}:${selector}`
      const args = [address, selector]
      if (entries.has(key)) throw new Error(`Duplicate session subsidy assignment ${key}`)
      entries.set(key, {
        getter: "functionToLimitGroup",
        args,
        value: groupId,
        call: {method: "setFunctionGroup", args: [...args, groupId]},
      })
    }
  }
  return entries
}

const subsidyLimits: GameDataAdapter = {
  domain: "session-subsidy-limits",
  contract: "gameSubsidisationRegistry",
  scope:
    "Repo-defined group IDs and target selectors resolved from this deployment; unknown entries and usage are unmanaged",
  async read(ctx) {
    const entries = Array.from(subsidyEntries(ctx.deployment))
    const current: Record<string, string> = {}
    for (const [key, value] of await ctx.map(
      entries,
      async ([key, entry]) =>
        [key, uint(await ctx.read("gameSubsidisationRegistry", entry.getter, entry.args))] as const
    )) {
      if (value !== "0") current[key] = canonicalValue(value)
    }
    return {desired: Object.fromEntries(entries.map(([key, {value}]) => [key, canonicalValue(uint(value))])), current}
  },
  mutation(change, ctx) {
    if (change.action === "remove") return "Unlisted session subsidy assignments and limits are not managed"
    return subsidyEntries(ctx.deployment).get(change.key)?.call ?? `No canonical subsidy entry for ${change.key}`
  },
}

const activityRows = new Map(activityPointsCalculations.map((row) => [String(row[0]), row]))
function activityValue(use: Uint, base: Uint, multiplier: Uint, divider: Uint, maxPointsPerDay: Uint) {
  return canonicalValue({
    use: Number(use),
    base: Number(base),
    multiplier: Number(multiplier),
    divider: Number(divider),
    maxPointsPerDay: uint(maxPointsPerDay),
  })
}

const activityPoints: GameDataAdapter = {
  domain: "activity-point-calculations",
  contract: "activityPoints",
  scope: "Activity types listed in the activity points admin script; excludes unlisted types, boosts, and checkpoints",
  async read(ctx) {
    const desired: Record<string, string> = {}
    const current: Record<string, string> = {}
    for (const [key, want, have] of await ctx.map(
      activityPointsCalculations,
      async ([id, useWanted, baseWanted, multiplierWanted, dividerWanted, maxWanted]) => {
        const {use, base, multiplier, divider, maxPointsPerDay} = await ctx.read(
          "activityPoints",
          "getPointsCalculation",
          [id]
        )
        return [
          String(id),
          activityValue(useWanted, baseWanted, multiplierWanted, dividerWanted, maxWanted),
          Number(use) === 0 ? null : activityValue(use, base, multiplier, divider, maxPointsPerDay),
        ] as const
      }
    )) {
      desired[key] = want
      if (have !== null) current[key] = have
    }
    return {desired, current}
  },
  mutation(change) {
    if (change.action === "remove") return "Unlisted activity point calculations are not managed"
    const row = activityRows.get(change.key)
    return row ? {method: "addPointsCalculation", args: row} : `No canonical activity calculation for ${change.key}`
  },
}

function marketItemValue({price, amountPerPurchase, stock}: {price: Uint; amountPerPurchase: Uint; stock: Uint}) {
  return canonicalValue({price: uint(price), amountPerPurchase: Number(amountPerPurchase), stock: Number(stock)})
}

type OnchainMarketItem = {[K in keyof ShopItem]: ShopItem[K] extends boolean ? boolean : bigint}
const marketItems = new Map(allBlackMarketItems.map((item) => [`item:${item.tokenId}`, item]))
const {eventId: marketEventId, acceptedItemId: marketCurrency} = blackMarketCollection

const blackMarket: GameDataAdapter = {
  domain: "black-market-collections",
  contract: "blackMarketTrader",
  scope: `Accepted currency and repo-listed items in collection ${marketEventId}; excludes other items, collections, current stock, and activation`,
  async read(ctx) {
    const [acceptedItemId, items]: readonly [bigint, readonly OnchainMarketItem[]] = await ctx.read(
      "blackMarketTrader",
      "getShopCollection",
      [marketEventId]
    )
    const desired: Record<string, string> = {acceptedItemId: canonicalValue(marketCurrency)}
    const current: Record<string, string> = {}
    if (Number(acceptedItemId) !== 0) current.acceptedItemId = canonicalValue(Number(acceptedItemId))
    for (const [key, item] of marketItems) desired[key] = marketItemValue(item)
    for (const item of items) {
      const key = `item:${item.tokenId}`
      if (marketItems.has(key)) current[key] = marketItemValue(item)
    }
    return {desired, current}
  },
  mutation(change) {
    if (change.action === "remove") return "Black-market removals are not inferred from the catalog"
    if (change.key === "acceptedItemId") {
      if (change.action !== "add" || change.before !== null) {
        return "Changing an existing black-market currency affects pending purchases; review and apply separately"
      }
      return {method: "setAcceptedItemId", args: [marketEventId, marketCurrency]}
    }
    const item = marketItems.get(change.key)
    if (!item) return `No canonical black-market item for ${change.key}`
    if (change.action !== "add" || change.before !== null)
      return "editShopItems resets live stock; review and apply separately"
    return {method: "addShopItems", args: [[{...item, currentStock: 0, isActive: false}], marketEventId]}
  },
}

export const adminAdapters: GameDataAdapter[] = [subsidyLimits, activityPoints, blackMarket]

export interface GlobalEventManifestEntry {
  eventId: bigint
  startTime: number
  endTime: number
  rewardItemTokenId: number
  rewardItemAmountPerInput: number
  inputItemTokenId: number
  inputItemMaxAmount: number
}

export interface PromotionManifestEntry {
  promotion: number
  startTime: number
  endTime: number
  numDailyRandomItemsToPick: number
  minTotalXP: number
  tokenCost: bigint
  redeemCodeLength: number
  adminOnly: boolean
  promotionTiedToUser: boolean
  promotionTiedToPlayer: boolean
  promotionMustOwnPlayer: boolean
  evolvedHeroOnly: boolean
  isMultiday: boolean
  brushCostMissedDay: bigint
  numDaysHitNeededForStreakBonus: number
  numDaysClaimablePeriodStreakBonus: number
  numRandomStreakBonusItemsToPick1: number
  numRandomStreakBonusItemsToPick2: number
  randomStreakBonusItemTokenIds1: readonly number[]
  randomStreakBonusAmounts1: readonly number[]
  randomStreakBonusItemTokenIds2: readonly number[]
  randomStreakBonusAmounts2: readonly number[]
  guaranteedStreakBonusItemTokenIds: readonly number[]
  guaranteedStreakBonusAmounts: readonly number[]
  guaranteedItemTokenIds: readonly number[]
  guaranteedAmounts: readonly number[]
  randomItemTokenIds: readonly number[]
  randomAmounts: readonly number[]
  questPrerequisiteId: number
}

export interface ManagedEventManifest {
  deploymentId: string
  profile: DeploymentRegistry["profile"]
  globalEvents?: readonly GlobalEventManifestEntry[]
  promotions?: readonly PromotionManifestEntry[]
}

interface SupporterPackConfig {
  offeredPrice: bigint
  itemTokenIds: readonly number[]
  itemQuantities: readonly number[]
  startTimestamp: number
  brushToGive: bigint
}

export interface SupporterPackManifestEntry extends SupporterPackConfig {
  packId: number
}

export interface ManagedAdminManifest extends ManagedEventManifest {
  supporterPacks?: readonly SupporterPackManifestEntry[]
}

const DAY = 86_400
const ETHER = 10n ** 18n
const MISSED_DAY_COST_MULTIPLIER = 10n

function promotionStorage(input: PromotionManifestEntry) {
  const {endTime, tokenCost, brushCostMissedDay, ...fields} = input
  const numDays = (endTime - input.startTime) / DAY
  // Solidity Promotion ends at HOLIDAY10 (11). Do not use the package enum for on-chain IDs.
  if (
    !Number.isInteger(input.promotion) ||
    input.promotion <= 0 ||
    input.promotion > 11 ||
    !Number.isInteger(input.startTime) ||
    input.startTime <= 0 ||
    input.startTime >= 2 ** 40 ||
    !Number.isInteger(numDays) ||
    numDays <= 0 ||
    numDays > 255 ||
    endTime >= 2 ** 40 ||
    tokenCost < 0n ||
    tokenCost % ETHER !== 0n ||
    tokenCost / ETHER >= 2n ** 24n ||
    brushCostMissedDay < 0n ||
    brushCostMissedDay % ETHER !== 0n ||
    brushCostMissedDay > 25n * ETHER
  ) {
    throw new Error(`Invalid promotion ID, dates, or packed costs for promotion ${input.promotion}`)
  }
  return {
    ...fields,
    numDays,
    tokenCost: Number(tokenCost / ETHER),
    brushCostMissedDay: Number((brushCostMissedDay * MISSED_DAY_COST_MULTIPLIER) / ETHER),
  }
}

function globalEventConfig({
  startTime,
  endTime,
  rewardItemTokenId,
  rewardItemAmountPerInput,
  inputItemTokenId,
  inputItemMaxAmount,
}: {
  [K in Exclude<keyof GlobalEventManifestEntry, "eventId">]: Uint
}) {
  return {
    startTime: Number(startTime),
    endTime: Number(endTime),
    rewardItemTokenId: Number(rewardItemTokenId),
    rewardItemAmountPerInput: Number(rewardItemAmountPerInput),
    inputItemTokenId: Number(inputItemTokenId),
    inputItemMaxAmount: Number(inputItemMaxAmount),
  }
}

function manifestRows<T>(rows: readonly T[], keyOf: (row: T) => bigint | number) {
  const result = new Map<string, T>()
  for (const row of rows) {
    const key = String(keyOf(row))
    if (result.has(key)) throw new Error(`Duplicate managed event ID ${key}`)
    result.set(key, row)
  }
  return result
}

// Each release adapter owns only the IDs listed in its deployment's manifest.
// Use fresh IDs for releases: existing records may already have contributions or claims.
export function createManagedEventAdapters(manifest: ManagedEventManifest): GameDataAdapter[] {
  const {deploymentId, profile} = manifest
  const matches = (deployment: DeploymentRegistry) =>
    deployment.deploymentId === deploymentId && deployment.profile === profile
  const globalEvents = manifestRows(manifest.globalEvents ?? [], (row) => row.eventId)
  const promotions = manifestRows(structuredClone(manifest.promotions ?? []), (row) => row.promotion)
  const events = new Map(
    Array.from(globalEvents, ([key, row]) => {
      const config = globalEventConfig(row)
      if (
        row.eventId <= 0n ||
        row.eventId >= 2n ** 256n ||
        !Number.isInteger(config.startTime) ||
        config.startTime <= 0 ||
        config.startTime >= 2 ** 40 ||
        !Number.isInteger(config.endTime) ||
        config.endTime >= 2 ** 40 ||
        (config.endTime !== 0 && config.endTime <= config.startTime)
      ) {
        throw new Error(`Invalid global event ID or dates for event ${key}`)
      }
      return [key, {id: row.eventId, config}] as const
    })
  )
  const promotionRows = new Map(
    Array.from(promotions, ([key, input]) => [key, {input, storage: promotionStorage(input)}] as const)
  )
  const adapters: GameDataAdapter[] = []
  if (events.size)
    adapters.push({
      domain: "global-events",
      contract: "globalEvent",
      scope: `Explicit event IDs for ${deploymentId}/${profile}; excludes contributions and unlisted IDs`,
      async read(ctx) {
        if (!matches(ctx.deployment)) return {desired: {}, current: {}}
        const desired: Record<string, string> = {}
        const current: Record<string, string> = {}
        for (const [key, want, have] of await ctx.map(Array.from(events), async ([key, {id, config}]) => {
          const state = await ctx.read("globalEvent", "getGlobalEvent", [id])
          return [
            key,
            canonicalValue(config),
            Number(state.startTime) === 0 ? null : canonicalValue(globalEventConfig(state)),
          ] as const
        })) {
          desired[key] = want
          if (have !== null) current[key] = have
        }
        return {desired, current}
      },
      mutation(change, ctx) {
        const row = matches(ctx.deployment) ? events.get(change.key) : undefined
        if (!row) return `Global event ${change.key} is not opted in for this deployment`
        if (change.action !== "add" || change.before !== null)
          return "Existing global events may have contributions; review configuration changes separately"
        return {method: "addGlobalEvents", args: [[row.id], [{...row.config, totalInputAmount: 0}]]}
      },
    })
  if (promotionRows.size)
    adapters.push({
      domain: "promotions",
      contract: "promotions",
      scope: `Explicit promotion IDs for ${deploymentId}/${profile}; excludes player claims and unlisted IDs`,
      async read(ctx) {
        if (!matches(ctx.deployment)) return {desired: {}, current: {}}
        const desired: Record<string, string> = {}
        const current: Record<string, string> = {}
        for (const [key, want, have] of await ctx.map(Array.from(promotionRows), async ([key, {input, storage}]) => {
          const state = await ctx.read("promotions", "getActivePromotion", [input.promotion])
          if (Number(state.promotion) === 0) return [key, canonicalValue(storage), null] as const
          const fields = Object.fromEntries(
            Object.entries(storage).map(([field, value]) => {
              const stored = state[field]
              return [
                field,
                Array.isArray(value) ? Array.from(stored, Number) : typeof value === "number" ? Number(stored) : stored,
              ]
            })
          )
          return [key, canonicalValue(storage), canonicalValue(fields)] as const
        })) {
          desired[key] = want
          if (have !== null) current[key] = have
        }
        return {desired, current}
      },
      mutation(change, ctx) {
        const row = matches(ctx.deployment) ? promotionRows.get(change.key) : undefined
        if (!row) return `Promotion ${change.key} is not opted in for this deployment`
        if (change.action !== "add" || change.before !== null)
          return "Existing promotions may have player claims; review configuration changes separately"
        return {method: "addPromotions", args: [[row.input]]}
      },
    })
  return adapters
}

const supporterPackConfigType =
  "tuple(uint80 offeredPrice,uint16[] itemTokenIds,uint16[] itemQuantities,uint32 startTimestamp,uint96 brushToGive)"

type RawSupporterPackConfig = {
  offeredPrice: Uint
  itemTokenIds: readonly Uint[]
  itemQuantities: readonly Uint[]
  startTimestamp: Uint
  brushToGive: Uint
}

function supporterPackConfig(config: RawSupporterPackConfig): SupporterPackConfig {
  return {
    offeredPrice: BigInt(config.offeredPrice),
    itemTokenIds: Array.from(config.itemTokenIds, Number),
    itemQuantities: Array.from(config.itemQuantities, Number),
    startTimestamp: Number(config.startTimestamp),
    brushToGive: BigInt(config.brushToGive),
  }
}

function supporterPackValue(config: SupporterPackConfig) {
  return canonicalValue({...config, offeredPrice: uint(config.offeredPrice), brushToGive: uint(config.brushToGive)})
}

export function createManagedAdminAdapters(manifest: ManagedAdminManifest): GameDataAdapter[] {
  const adapters = createManagedEventAdapters(manifest)
  const {deploymentId, profile} = manifest
  const rows = new Map<string, {packId: number; config: SupporterPackConfig}>()
  const validNumber = (value: number, bits: number) => Number.isInteger(value) && value >= 0 && value < 2 ** bits
  for (const {packId, ...input} of manifest.supporterPacks ?? []) {
    if (
      !validNumber(packId, 24) ||
      input.offeredPrice < 0n ||
      input.offeredPrice >= 2n ** 80n ||
      input.brushToGive < 0n ||
      input.brushToGive >= 2n ** 96n ||
      !validNumber(input.startTimestamp, 32) ||
      input.itemTokenIds.length !== input.itemQuantities.length ||
      !input.itemTokenIds.every((value) => validNumber(value, 16)) ||
      !input.itemQuantities.every((value) => validNumber(value, 16))
    )
      throw new Error(`Invalid supporter pack configuration for ${packId}`)
    const key = String(packId)
    if (rows.has(key)) throw new Error(`Duplicate supporter pack ID ${packId}`)
    rows.set(key, {packId, config: supporterPackConfig(input)})
  }
  if (!rows.size) return adapters

  const matches = (deployment: DeploymentRegistry) =>
    deployment.deploymentId === deploymentId && deployment.profile === profile
  adapters.push({
    domain: "shop-supporter-packs",
    contract: "shop",
    scope: `Explicit supporter pack IDs for ${deploymentId}/${profile}; only offered prices, including disable, can change`,
    async read(ctx) {
      if (!matches(ctx.deployment)) return {desired: {}, current: {}}
      const desired: Record<string, string> = {}
      const current: Record<string, string> = {}
      for (const [key, want, have] of await ctx.map(Array.from(rows), async ([key, {packId, config}]) => {
        const [configured, state]: readonly [boolean, RawSupporterPackConfig] = await ctx.read(
          "shop",
          "getSupporterPackOfferConfig",
          [packId]
        )
        return [
          key,
          supporterPackValue(config),
          configured ? supporterPackValue(supporterPackConfig(state)) : null,
        ] as const
      })) {
        desired[key] = want
        if (have !== null) current[key] = have
      }
      return {desired, current}
    },
    mutation(change, ctx) {
      const row = matches(ctx.deployment) ? rows.get(change.key) : undefined
      if (!row) return `Supporter pack ${change.key} is not opted in for this deployment`
      if (change.action === "remove")
        return "Supporter pack removals are not inferred; use an explicit zero offered price"
      if (change.action === "add" || change.before === null) {
        return "Cannot prove this supporter pack ID was never used; reconciliation cannot create inventory"
      }
      if (change.after !== supporterPackValue(row.config)) return "Missing reviewed supporter pack configuration"

      let before: SupporterPackConfig
      try {
        const {offeredPrice} = JSON.parse(change.before)
        if (typeof offeredPrice !== "string") return "Missing current supporter pack price"
        before = {...row.config, offeredPrice: BigInt(offeredPrice)}
      } catch {
        return "Invalid current supporter pack configuration"
      }
      if (change.before !== supporterPackValue(before)) {
        return "Supporter pack contents, start time and BRUSH reward do not match the manifest"
      }
      const expectedHash = keccak256(AbiCoder.defaultAbiCoder().encode([supporterPackConfigType], [before]))
      return {method: "setSupporterPackOffer", args: [row.packId, row.config.offeredPrice, expectedHash]}
    },
  })
  return adapters
}
