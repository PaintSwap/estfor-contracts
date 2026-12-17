import {BoostType, EquipPosition} from "@paintswap/estfor-definitions/types"
import {cosmeticInfos, cosmeticTokenIds} from "./data/cosmetics"
import {allItems} from "./data/items"
import {allQuests, allQuestsMinRequirements} from "./data/quests"
import type {MinRequirementArray, QuestInput} from "./data/quests"
import {canonicalValue} from "./gameDataAdapter"
import type {GameDataAdapter} from "./gameDataAdapter"

type ItemInput = (typeof allItems)[number]
type CosmeticInfo = (typeof cosmeticInfos)[number]
type AbiIntegers<T> = {[K in keyof T]: T[K] extends number ? T[K] | bigint : T[K]}

const UINT16_END = 2 ** 16
const FULL_MODE = 1 << 7
const AVAILABLE = 1 << 6

const itemsById = new Map(allItems.map((item) => [item.tokenId, item]))
if (allQuests.length !== allQuestsMinRequirements.length || cosmeticTokenIds.length !== cosmeticInfos.length) {
  throw new Error("Canonical quests or cosmetics have mismatched companion data")
}
const questsById = new Map(
  allQuests.map((quest, i) => [quest.questId, {quest, requirements: allQuestsMinRequirements[i]}])
)
const cosmeticsById = new Map(cosmeticTokenIds.map((id, i) => [id, cosmeticInfos[i]]))

function combatStats(stats: AbiIntegers<ItemInput["combatStats"]>) {
  return {
    meleeAttack: Number(stats.meleeAttack),
    magicAttack: Number(stats.magicAttack),
    rangedAttack: Number(stats.rangedAttack),
    meleeDefence: Number(stats.meleeDefence),
    magicDefence: Number(stats.magicDefence),
    rangedDefence: Number(stats.rangedDefence),
    health: Number(stats.health),
  }
}

type ItemFields = Pick<
  ItemInput,
  | "equipPosition"
  | "isTransferable"
  | "questPrerequisiteId"
  | "skill"
  | "minXP"
  | "healthRestored"
  | "boostType"
  | "boostValue"
  | "boostDuration"
>

function itemFields(item: AbiIntegers<ItemFields>) {
  return {
    equipPosition: Number(item.equipPosition),
    isTransferable: item.isTransferable,
    questPrerequisiteId: Number(item.questPrerequisiteId),
    skill: Number(item.skill),
    minXP: Number(item.minXP),
    healthRestored: Number(item.healthRestored),
    boostType: Number(item.boostType),
    boostValue: Number(item.boostValue),
    boostDuration: Number(item.boostDuration),
  }
}

function desiredItem(item: ItemInput) {
  return {
    ...itemFields(item),
    // setItem does not write the boost value or duration for a NONE boost.
    boostValue: item.boostType === BoostType.NONE ? 0 : item.boostValue,
    boostDuration: item.boostType === BoostType.NONE ? 0 : item.boostDuration,
    combatStats: combatStats(item.combatStats),
    isFullModeOnly: item.isFullModeOnly,
    isAvailable: item.isAvailable,
    metadataURI: item.metadataURI,
  }
}

function canChangePosition(before: number, after: number): boolean {
  return (
    before === after ||
    before === EquipPosition.NONE ||
    after === EquipPosition.NONE ||
    (before === EquipPosition.RIGHT_HAND && after === EquipPosition.BOTH_HANDS) ||
    (before === EquipPosition.BOTH_HANDS && after === EquipPosition.RIGHT_HAND)
  )
}

function questFields(quest: AbiIntegers<Omit<QuestInput, "questId" | "isFullModeOnly" | "worldLocation">>) {
  return {
    dependentQuestId: Number(quest.dependentQuestId),
    actionId1: Number(quest.actionId1),
    actionNum1: Number(quest.actionNum1),
    actionId2: Number(quest.actionId2),
    actionNum2: Number(quest.actionNum2),
    actionChoiceId: Number(quest.actionChoiceId),
    actionChoiceNum: Number(quest.actionChoiceNum),
    skillReward: Number(quest.skillReward),
    skillXPGained: Number(quest.skillXPGained),
    rewardItemTokenId1: Number(quest.rewardItemTokenId1),
    rewardAmount1: Number(quest.rewardAmount1),
    rewardItemTokenId2: Number(quest.rewardItemTokenId2),
    rewardAmount2: Number(quest.rewardAmount2),
    burnItemTokenId: Number(quest.burnItemTokenId),
    burnAmount: Number(quest.burnAmount),
  }
}

function minimumRequirements(requirements: readonly AbiIntegers<MinRequirementArray[number]>[]) {
  return Array.from(requirements, ({skill, xp}) => ({skill: Number(skill), xp: BigInt(xp)}))
}

function cosmeticFields(info: AbiIntegers<CosmeticInfo>) {
  return {
    itemTokenId: Number(info.itemTokenId),
    cosmeticPosition: Number(info.cosmeticPosition),
    avatarId: Number(info.avatarId),
  }
}

export const itemAdapters: GameDataAdapter[] = [
  {
    domain: "items",
    contract: "itemNFT",
    scope: "All uint16 item definitions and raw token URIs; excludes balances, supply, and first-mint state",
    async read(ctx) {
      const ids = await ctx.scan("itemNFT", "getItemTokenIds", [], UINT16_END)
      const current: Record<string, string> = {}
      for (let start = 0; start < ids.length; start += 32) {
        const page = ids.slice(start, start + 32)
        const [items, uris] = await Promise.all([
          ctx.read("itemNFT", "getItems", [page]),
          Promise.all(page.map((id) => ctx.read("itemNFT", "getTokenURI", [id]))),
        ])
        if (items.length !== page.length)
          throw new Error(`getItems returned ${items.length} items for ${page.length} IDs`)
        for (const [index, id] of page.entries()) {
          const item = items[index]
          const packedData = Number(item.packedData)
          current[id] = canonicalValue({
            ...itemFields(item),
            combatStats: combatStats(item),
            isFullModeOnly: (packedData & FULL_MODE) !== 0,
            isAvailable: (packedData & AVAILABLE) !== 0,
            metadataURI: uris[index],
          })
        }
      }
      return {
        desired: Object.fromEntries(allItems.map((item) => [item.tokenId, canonicalValue(desiredItem(item))])),
        current,
      }
    },
    mutation(change) {
      if (change.action === "remove") {
        // Even zero supply does not prove the definition is absent from live queues.
        return "removeItems requires confirming the item is not in active use; queued actions may still need it"
      }
      const item = itemsById.get(Number(change.key))
      if (!item) return `No canonical item for ${change.key}`
      if (change.action === "update") {
        if (change.before === null) return "Missing current item configuration"
        const before: ReturnType<typeof desiredItem> = JSON.parse(change.before)
        if (!canChangePosition(before.equipPosition, item.equipPosition)) {
          return "replaceItems does not allow this equipment position change"
        }
      }
      return {method: change.action === "add" ? "addItems" : "replaceItems", args: [[item]]}
    },
  },
  {
    domain: "quests",
    contract: "quests",
    scope: "All active uint16 quest definitions and minimum requirements; excludes player progress",
    async read(ctx) {
      const ids = await ctx.scan("quests", "getQuestIds", [], UINT16_END)
      const current = await ctx.map(ids, async (id) => {
        const [quest, requirements] = await Promise.all([
          ctx.read("quests", "allFixedQuests", [id]),
          ctx.read("quests", "getMinimumRequirements", [id]),
        ])
        return [
          id,
          canonicalValue({
            ...questFields(quest),
            isFullModeOnly: (Number(quest.packedData) & FULL_MODE) !== 0,
            minimumRequirements: minimumRequirements(requirements),
          }),
        ] as const
      })
      const desired = Array.from(
        questsById,
        ([id, {quest, requirements}]) =>
          [
            id,
            canonicalValue({
              ...questFields(quest),
              isFullModeOnly: quest.isFullModeOnly,
              minimumRequirements: minimumRequirements(requirements),
            }),
          ] as const
      )
      return {desired: Object.fromEntries(desired), current: Object.fromEntries(current)}
    },
    mutation(change) {
      const id = Number(change.key)
      if (change.action === "remove") return {method: "removeQuest", args: [id]}
      const entry = questsById.get(id)
      if (!entry) return `No canonical quest for ${change.key}`
      const {quest, requirements} = entry
      if (change.action === "update") {
        if (change.before === null) return "Missing current quest configuration"
        if (JSON.parse(change.before).isFullModeOnly !== quest.isFullModeOnly) {
          return "editQuests cannot change isFullModeOnly"
        }
      }
      return {method: change.action === "add" ? "addQuests" : "editQuests", args: [[quest], [requirements]]}
    },
  },
  {
    domain: "cosmetics",
    contract: "cosmetics",
    scope: "All uint16 cosmetic definitions; excludes equipped player cosmetics",
    async read(ctx) {
      const ids = await ctx.scan("cosmetics", "getCosmeticItemTokenIds", [], UINT16_END)
      const current = await ctx.map(ids, async (id) => {
        const info = await ctx.read("cosmetics", "getCosmetic", [id])
        return [id, canonicalValue(cosmeticFields(info))] as const
      })
      return {
        desired: Object.fromEntries(
          Array.from(cosmeticsById, ([id, info]) => [id, canonicalValue(cosmeticFields(info))])
        ),
        current: Object.fromEntries(current),
      }
    },
    mutation(change) {
      const id = Number(change.key)
      if (change.action === "remove") return {method: "removeCosmeticItems", args: [[id]]}
      const info = cosmeticsById.get(id)
      if (!info) return `No canonical cosmetic for ${change.key}`
      return {method: "setCosmetics", args: [[id], [info]]}
    },
  },
]
