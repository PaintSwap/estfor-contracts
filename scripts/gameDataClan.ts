import {AbiCoder} from "ethers"
import {allClanTiers, allClanTiersBeta} from "./data/clans"
import {allBaseRaidIds, allBaseRaids, raidCombatActionIds} from "./data/raids"
import {allBattleSkills, allMinimumMMRs, allTerritories, PERCENTAGE_EMISSION_MUL} from "./data/territories"
import type {GameDataAdapter, GameDataContext} from "./gameDataAdapter"

const abi = AbiCoder.defaultAbiCoder()
const tierType =
  "tuple(uint8 id,uint16 maxMemberCapacity,uint16 maxBankCapacity,uint24 maxImageId,uint40 minimumAge,uint80 price)"
const baseRaidType =
  "tuple(uint8 tier,int16 minHealth,int16 maxHealth,int16 minMeleeAttack,int16 maxMeleeAttack," +
  "int16 minMagicAttack,int16 maxMagicAttack,int16 minRangedAttack,int16 maxRangedAttack," +
  "int16 minMeleeDefence,int16 maxMeleeDefence,int16 minMagicDefence,int16 maxMagicDefence," +
  "int16 minRangedDefence,int16 maxRangedDefence,uint16[16] randomLootTokenIds," +
  "uint32[16] randomLootTokenAmounts,uint16[16] randomChances)"
const baseRaidIndexType = `tuple(uint16,tuple(uint16,${baseRaidType})[])`
type BaseRaidIndex = [maxId: bigint, entries: [id: bigint, config: unknown][]]
// Keep the entire allocation together because territory additions are sequential and share an emission limit.
const territoryEmissionsType = "tuple(uint16,tuple(uint16 territoryId,uint16 percentageEmissions)[])"
type TerritoryEmissions = [total: bigint, territories: [id: bigint, emissions: bigint][]]

type Territory = readonly [
  id: bigint,
  percentageEmissions: bigint,
  clanIdOccupier: bigint,
  unclaimedEmissions: bigint,
  lastClaimTimestamp: bigint,
  minimumMMR: bigint
]

const pvpSkillsType = "tuple(uint8[],uint8)"
// Matches DEFAULT_NUM_SKILLS_TO_COMPARE in PVPBattleground.initialize.
const pvpComparisonCount = 8

function encode(type: string, value: unknown): string {
  return abi.encode([type], [value])
}

function decode<T = unknown>(type: string, value: string): T {
  return abi.decode([type], value).toArray(true)[0] as T
}

function readTerritories(ctx: GameDataContext): Promise<readonly Territory[]> {
  return ctx.read("territories", "getTerrorities")
}

const tiers: GameDataAdapter = {
  domain: "clan-tiers",
  contract: "clans",
  scope: "All configured clan tier IDs",
  async read(ctx) {
    const rows = ctx.deployment.profile === "beta" ? allClanTiersBeta : allClanTiers
    const ids: readonly bigint[] = await ctx.read("clans", "getTierIds")
    return {
      desired: Object.fromEntries(rows.map((row) => [row.id, encode(tierType, row)])),
      current: Object.fromEntries(
        await ctx.map(
          ids,
          async (id) => [String(id), encode(tierType, await ctx.read("clans", "getTier", [id]))] as const
        )
      ),
    }
  },
  mutation(change) {
    if (change.action === "remove" || change.after === null) return "Clan tiers have no removal API."
    return {
      method: change.action === "add" ? "addTiers" : "editTiers",
      args: [[decode(tierType, change.after)]],
    }
  },
}

const territoryEmissions: GameDataAdapter = {
  domain: "territories",
  contract: "territories",
  scope: "Sequential territory IDs and emission allocation, excluding runtime state",
  async read(ctx) {
    const rows = await readTerritories(ctx)
    const currentTotal = await ctx.read("territories", "getTotalEmissionPercentage")
    const desiredTotal = allTerritories.reduce((sum, row) => sum + row.percentageEmissions, 0)
    return {
      desired: {emissions: encode(territoryEmissionsType, [desiredTotal, allTerritories])},
      current: {
        emissions: encode(territoryEmissionsType, [currentTotal, rows.map(([id, emissions]) => [id, emissions])]),
      },
    }
  },
  mutation(change) {
    if (change.after === null || change.action === "remove") return "Removing territories would erase runtime state."
    if (change.before === null) return "Territory emission state must be read before it can be changed."

    const [, current] = decode<TerritoryEmissions>(territoryEmissionsType, change.before)
    const [desiredTotal, desired] = decode<TerritoryEmissions>(territoryEmissionsType, change.after)
    if (current.length > desired.length) return "Removing territories would erase runtime state."
    if (current.some(([id], index) => id !== desired[index][0])) {
      return "Removed territory IDs cannot be recreated by the sequential add API."
    }
    if (desiredTotal > 100 * PERCENTAGE_EMISSION_MUL) return "Territory emissions exceed the contract limit."
    return {method: "setTerritoryEmissions", args: [desired]}
  },
}

const territoryMinimumMMRs: GameDataAdapter = {
  domain: "territory-minimum-mmrs",
  contract: "territories",
  scope: "Minimum MMRs on configured territory IDs, not clan ratings",
  async read(ctx) {
    const rows = await readTerritories(ctx)
    return {
      desired: Object.fromEntries(
        allTerritories.map(({territoryId}, i) => [territoryId, encode("uint16", allMinimumMMRs[i])])
      ),
      current: Object.fromEntries(
        rows.filter(([id]) => id !== 0n).map(([id, , , , , minimumMMR]) => [String(id), encode("uint16", minimumMMR)])
      ),
    }
  },
  mutation(change) {
    if (change.action === "remove" || change.after === null) return "No canonical MMR is defined for this territory."
    // This domain runs after territory emissions. The setter rejects IDs that still do not exist.
    return {method: "setMinimumMMRs", args: [[BigInt(change.key)], [decode("uint16", change.after)]]}
  },
}

const baseRaids: GameDataAdapter = {
  domain: "base-raids",
  contract: "raids",
  scope: "Active base raid prefix; tail retirement stops spawning but retains stored templates",
  async read(ctx) {
    const desiredMax = allBaseRaidIds.length
    if (!desiredMax || allBaseRaids.length !== desiredMax || allBaseRaidIds.some((id, i) => id !== i + 1)) {
      throw new Error("Canonical base raid IDs must be a nonempty contiguous prefix")
    }
    const max = Number(await ctx.read("raids", "getMaxBaseRaidId"))
    const ids = max ? (await ctx.scan("raids", "getBaseRaidIds", [], max + 1)).filter((id) => id !== 0) : []
    const rows = await ctx.map(ids, async (id) => [id, await ctx.read("raids", "getBaseRaid", [id])] as const)
    const desired = {templates: encode(baseRaidIndexType, [desiredMax, allBaseRaids.map((row, i) => [i + 1, row])])}
    const current: Record<string, string> = {
      templates: encode(baseRaidIndexType, [Math.min(max, desiredMax), rows.filter(([id]) => id <= desiredMax)]),
    }
    if (max > desiredMax) {
      // A separate removal keeps the existing removal opt-in. Key order applies prefix fixes first.
      current["unwanted-tail"] = encode(baseRaidIndexType, [max, rows.filter(([id]) => id > desiredMax)])
    }
    return {desired, current}
  },
  mutation(change) {
    if (change.key === "unwanted-tail" && change.action === "remove" && change.before !== null) {
      const [max] = decode<BaseRaidIndex>(baseRaidIndexType, change.before)
      return {method: "retireBaseRaids", args: [max, allBaseRaidIds.length]}
    }
    if (change.key !== "templates" || change.after === null) return "The active raid prefix cannot be cleared."
    const [, entries] = decode<BaseRaidIndex>(baseRaidIndexType, change.after)
    return {method: "configureBaseRaids", args: [entries.map(([, config]) => config)]}
  },
}

const raidCombatActions: GameDataAdapter = {
  domain: "raid-combat-actions",
  contract: "raids",
  scope: "Ordered combat action pool used to spawn raids",
  async read(ctx) {
    return {
      desired: {combatActionIds: encode("uint16[]", raidCombatActionIds)},
      current: {combatActionIds: encode("uint16[]", await ctx.read("raids", "getCombatActionIds"))},
    }
  },
  mutation(change) {
    if (change.action === "remove" || change.after === null) return "Raid spawning requires a combat action pool."
    const ids = decode<bigint[]>("uint16[]", change.after)
    if (ids.length === 0) return "Raid spawning requires a combat action pool."
    return {method: "setCombatActions", args: [ids]}
  },
}

function battleSkills(
  domain: string,
  contract: "territories" | "pvpBattleground" | "lockedBankVaults"
): GameDataAdapter {
  const pvp = contract === "pvpBattleground"
  return {
    domain,
    contract,
    scope: pvp ? "Ordered battle skills and PVP comparison count" : "Ordered battle skills",
    async read(ctx) {
      const skills = await ctx.read(contract, "getComparableSkills")
      if (pvp) {
        const count = await ctx.read(contract, "getNumSkillsToCompare")
        return {
          desired: {skills: encode(pvpSkillsType, [allBattleSkills, pvpComparisonCount])},
          current: {skills: encode(pvpSkillsType, [skills, count])},
        }
      }
      return {desired: {skills: encode("uint8[]", allBattleSkills)}, current: {skills: encode("uint8[]", skills)}}
    },
    mutation(change) {
      if (change.action === "remove" || change.after === null) return "Battle skill lists cannot be cleared."
      const args = pvp
        ? decode<[bigint[], bigint]>(pvpSkillsType, change.after)
        : [decode<bigint[]>("uint8[]", change.after)]
      if (args[0].length === 0) return "Battle skill lists cannot be cleared."
      return {method: "replaceComparableSkills", args}
    },
  }
}

export const clanAdapters: GameDataAdapter[] = [
  tiers,
  territoryEmissions,
  territoryMinimumMMRs,
  baseRaids,
  raidCombatActions,
  battleSkills("territory-battle-skills", "territories"),
  battleSkills("pvp-battle-skills", "pvpBattleground"),
  battleSkills("locked-vault-battle-skills", "lockedBankVaults"),
]
