import {Skill} from "@paintswap/estfor-definitions/types"
import {AbiCoder, type Result} from "ethers"
import {getDesiredAvatars} from "./data/avatars"
import {allDailyRewards, allWeeklyRewards} from "./data/dailyRewards"
import {allFullAttireBonuses} from "./data/fullAttireBonuses"
import {allOrderBookTokenIdInfos} from "./data/orderbookTokenIdInfos"
import {allBasePets} from "./data/pets"
import {allXPThresholdRewards} from "./data/xpThresholdRewards"
import type {GameDataAdapter, GameDataContext} from "./gameDataAdapter"

const coder = AbiCoder.defaultAbiCoder()
const avatarType = "tuple(string name,string description,string imageURI,uint8[2] startSkills)"
const rewardsType = "tuple(uint16 itemTokenId,uint24 amount)[]"
const attireType = "tuple(uint8 bonusXPPercent,uint8 bonusRewardsPercent,uint16[5] itemTokenIds)"
const basePetType =
  "tuple(string description,uint8 tier,uint8 skin,uint8 enhancementType,uint24 baseId,bool isTransferable," +
  "uint8[2] skillEnhancements,uint8[2] skillFixedMins,uint8[2] skillFixedMaxs,uint8[2] skillFixedIncrements," +
  "uint8[2] skillPercentageMins,uint8[2] skillPercentageMaxs,uint8[2] skillPercentageIncrements," +
  "uint8[2] skillMinLevels,uint16 fixedStarThreshold,uint16 percentageStarThreshold)"
const basePetSkillsIndex = 6
const tokenConstraintsType = "tuple(uint128 tick,uint128 minQuantity)"

function encode(type: string, value: unknown): string {
  return coder.encode([type], [value])
}

function decode(type: string, value: string): unknown[] {
  return coder.decode([type], value).toArray(true)[0]
}

function desiredRecords<T>(type: string, values: readonly T[], key: (value: T) => number) {
  return Object.fromEntries(values.map((value) => [key(value), encode(type, value)]))
}

async function readRecords(
  ctx: GameDataContext,
  contract: GameDataAdapter["contract"],
  method: string,
  ids: readonly number[],
  project: (value: Result, id: number) => string | null
): Promise<Record<string, string>> {
  const entries = await ctx.map(ids, async (id) => [id, project(await ctx.read(contract, method, [id]), id)] as const)
  return Object.fromEntries(entries.filter((entry): entry is readonly [number, string] => entry[1] !== null))
}

const emptyAvatar = encode(avatarType, ["", "", "", [0, 0]])
const avatars: GameDataAdapter = {
  domain: "avatars",
  contract: "playerNFT",
  scope: "Current and previously seeded avatar IDs; other IDs are not discoverable",
  async read(ctx) {
    const {knownIds, byId} = getDesiredAvatars()
    const desired = Object.fromEntries(Array.from(byId, ([id, info]) => [id, encode(avatarType, info)]))
    const current = await readRecords(ctx, "playerNFT", "getAvatar", knownIds, (avatar) => {
      const value = encode(avatarType, avatar)
      return value === emptyAvatar ? null : value
    })
    return {desired, current}
  },
  mutation(change) {
    if (change.action === "remove" || change.after === null || change.after === emptyAvatar)
      return "Removing an avatar can break players that use it"
    return {method: "setAvatars", args: [[Number(change.key)], [decode(avatarType, change.after)]]}
  },
}

const xpThresholdRewards: GameDataAdapter = {
  domain: "xp-threshold-rewards",
  contract: "players",
  scope: "All configured XP thresholds in the contract's fixed table",
  async read(ctx) {
    const desired = Object.fromEntries(
      allXPThresholdRewards.flatMap(({xpThreshold, rewards}) =>
        rewards.length ? [[xpThreshold, encode(rewardsType, rewards)]] : []
      )
    )
    const rows: readonly (readonly [bigint, Result])[] = await ctx.read("players", "getXPThresholdRewards")
    const current = Object.fromEntries(
      Array.from(rows).flatMap(([threshold, rewards]) =>
        rewards.length ? [[threshold.toString(), encode(rewardsType, rewards)]] : []
      )
    )
    return {desired, current}
  },
  mutation(change) {
    // The existing edit accepts an empty list. Claims and the getter then skip this threshold.
    const rewards = change.action === "remove" ? [] : change.after === null ? null : decode(rewardsType, change.after)
    if (rewards === null || (change.action === "add" && rewards.length === 0))
      return "No rewards to add or update for this XP threshold"
    return {
      method: change.action === "add" ? "addXPThresholdRewards" : "editXPThresholdRewards",
      args: [[[Number(change.key), rewards]]],
    }
  },
}

const emptyAttire = encode(attireType, [0, 0, [0, 0, 0, 0, 0]])
const desiredAttire = Object.fromEntries(
  allFullAttireBonuses.flatMap((bonus) => {
    const value = encode(attireType, bonus)
    return value === emptyAttire ? [] : [[bonus.skill, value]]
  })
)
// TRAVELING is the last member of the on-chain Skill enum. The definitions package also has client-only skills.
const attireSkills = Array.from({length: Skill.TRAVELING + 1}, (_, skill) => skill)
const fullAttireBonuses: GameDataAdapter = {
  domain: "full-attire-bonuses",
  contract: "players",
  scope: "All skills in the on-chain Skill enum",
  async read(ctx) {
    const current = await readRecords(ctx, "players", "getFullAttireBonus", attireSkills, (bonus) => {
      const value = encode(attireType, bonus)
      return value === emptyAttire ? null : value
    })
    return {desired: desiredAttire, current}
  },
  mutation(change) {
    if (change.action === "remove" || change.after === emptyAttire)
      return {method: "clearFullAttireBonus", args: [Number(change.key)]}
    if (change.after === null) return "No full-attire bonus to add or update"
    return {method: "addFullAttireBonuses", args: [[[Number(change.key), ...decode(attireType, change.after)]]]}
  },
}

// Players can select tiers 1 through 6 even if a canonical pool is missing from the data.
const gameplayRewardTierCount = 6
const rewardPoolsByKey = new Map(
  (
    [
      ["Daily", allDailyRewards],
      ["Weekly", allWeeklyRewards],
    ] as const
  ).flatMap(([period, pools]) =>
    Array.from({length: Math.max(gameplayRewardTierCount, pools.length)}, (_, index) => {
      const tier = index + 1
      const key: string = `${period.toLowerCase()}:${tier}`
      return [key, {period, tier, pools}] as const
    })
  )
)
const rewardPools: GameDataAdapter = {
  domain: "daily-and-weekly-rewards",
  contract: "dailyRewardsScheduler",
  scope: "Gameplay tiers 1–6 and any additional repository tiers; other tiers are not discoverable",
  async read(ctx) {
    const desired = Object.fromEntries(
      [...rewardPoolsByKey].flatMap(([key, {tier, pools}]) => {
        const pool = pools[tier - 1]
        return pool?.length ? [[key, encode(rewardsType, pool)]] : []
      })
    )
    const entries = await ctx.map([...rewardPoolsByKey], async ([key, {period, tier}]) => {
      const pool: Result = await ctx.read("dailyRewardsScheduler", `get${period}RewardPool`, [tier])
      return [key, pool.length ? encode(rewardsType, pool) : null] as const
    })
    const current = Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry[1] !== null))
    return {desired, current}
  },
  mutation(change) {
    if (change.action === "remove" || change.after === null) return "An empty reward pool would break reward selection"
    const target = rewardPoolsByKey.get(change.key)
    if (!target) return "Only known reward tiers can be set"
    const pool = decode(rewardsType, change.after)
    if (!pool.length) return "An empty reward pool would break reward selection"
    return {method: `set${target.period}RewardPool`, args: [target.tier, pool]}
  },
}

const petPageSize = 1024
const petPageStarts = [...new Set(allBasePets.map(({baseId}) => Math.floor(baseId / petPageSize) * petPageSize))].sort(
  (a, b) => a - b
)
const desiredPets = desiredRecords(basePetType, allBasePets, ({baseId}) => baseId)
const basePets: GameDataAdapter = {
  domain: "base-pets",
  contract: "petNFT",
  scope: `Base pet IDs in pages that contain repository pets (${petPageStarts
    .map((start) => `[${start}, ${start + petPageSize})`)
    .join(", ")}); other pages are not scanned`,
  async read(ctx) {
    const pages = await ctx.map(
      petPageStarts,
      async (start): Promise<readonly bigint[]> => ctx.read("petNFT", "getBasePetIds", [start, start + petPageSize])
    )
    const ids = pages.flatMap((page) => page.map(Number))
    const current = await readRecords(ctx, "petNFT", "getBasePetMetadata", ids, (metadata, id) => {
      // The getter stores eight fields per skill slot. The setter takes eight pairs instead.
      const [description, tier, skin, enhancementType] = metadata
      const skillPairs = Array.from({length: 8}, (_, index) => [metadata[4 + index], metadata[12 + index]])
      const [fixedStarThreshold, percentageStarThreshold, isTransferable] = metadata.slice(20)
      return encode(basePetType, [
        description,
        tier,
        skin,
        enhancementType,
        id,
        isTransferable,
        ...skillPairs,
        fixedStarThreshold,
        percentageStarThreshold,
      ])
    })
    return {desired: desiredPets, current}
  },
  mutation(change) {
    if (change.action === "remove" || change.after === null) return "PetNFT has no API to remove a base pet"
    const pet = decode(basePetType, change.after)
    if (change.action === "update") {
      if (change.before === null) return "Cannot verify an existing base pet's enhancement skills"
      const skills = pet[basePetSkillsIndex] as readonly bigint[]
      const previousSkills = decode(basePetType, change.before)[basePetSkillsIndex] as readonly bigint[]
      if (skills.some((skill, index) => skill !== previousSkills[index])) {
        return "Existing base pet enhancement skills cannot be changed"
      }
    }
    return {method: change.action === "add" ? "addBasePets" : "editBasePets", args: [[pet]]}
  },
}

const orderbookIds = allOrderBookTokenIdInfos.map(({tokenId}) => tokenId)
const desiredTokenConstraints = desiredRecords(tokenConstraintsType, allOrderBookTokenIdInfos, ({tokenId}) => tokenId)
const emptyTokenConstraints = encode(tokenConstraintsType, [0, 0])
const orderbook: GameDataAdapter = {
  domain: "orderbook-token-constraints",
  // DeployGame seeds the original Bazaar slot; orderbookV2 is a separate release deployment.
  contract: "bazaar",
  scope: "Known token IDs on the fresh-deploy Bazaar; other token IDs are not discoverable",
  async read(ctx) {
    const current = await readRecords(ctx, "bazaar", "getTokenIdInfo", orderbookIds, (info) => {
      const value = encode(tokenConstraintsType, info)
      return value === emptyTokenConstraints ? null : value
    })
    return {desired: desiredTokenConstraints, current}
  },
  mutation(change) {
    if (change.action === "remove" || change.after === null) return "Removing constraints would disable order placement"
    const info = decode(tokenConstraintsType, change.after)
    const [tick] = info
    if (tick === 0n) return "A zero tick would disable order placement"
    if (change.action === "update") {
      if (change.before === null) return "Cannot verify the existing orderbook tick"
      const [previousTick] = decode(tokenConstraintsType, change.before)
      if (previousTick !== 0n && previousTick !== tick) return "An existing nonzero orderbook tick cannot be changed"
    }
    return {method: "setTokenIdInfos", args: [[Number(change.key)], [info]]}
  },
}

export const playerAdapters: GameDataAdapter[] = [
  avatars,
  xpThresholdRewards,
  fullAttireBonuses,
  rewardPools,
  basePets,
  orderbook,
]
