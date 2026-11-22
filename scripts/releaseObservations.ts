import type {GameDataContext} from "./gameDataAdapter"

// All non-NONE values of the Solidity enum in contracts/globals/promotions.sol.
const promotionIds = Array.from({length: 11}, (_, i) => i + 1)
// These scripts establish candidate IDs, not whether they are deployed or what they should contain.
const globalEventIds = [1n] // scripts/addGlobalEvents.ts and scripts/deployWinter26Release.ts
const supporterPackIds = [1] // scripts/deployWinter26Release.ts

type ReleaseObservation = {scope: string; records: Record<string, unknown>}

async function observeIds<Id extends number | bigint>(
  ctx: GameDataContext,
  scope: string,
  ids: readonly Id[],
  readConfig: (id: Id) => Promise<Record<string, unknown> | null>
): Promise<ReleaseObservation> {
  const entries = await ctx.map(ids, async (id) => [String(id), await readConfig(id)] as const)
  return {scope, records: Object.fromEntries(entries.filter(([, config]) => config !== null))}
}

/** Read stored configuration at the context's observation block. Getter failures are not evidence of absence. */
export async function observeReleaseDomain(domain: string, ctx: GameDataContext): Promise<ReleaseObservation> {
  switch (domain) {
    case "promotions":
      return observeIds(
        ctx,
        "All non-NONE Solidity Promotion IDs (1–11). Includes stored promotions outside their claim window; " +
          "omits empty slots and player claims. An empty slot may have been removed.",
        promotionIds,
        async (id) => {
          const state = await ctx.read("promotions", "getActivePromotion", [id])
          if (Number(state.promotion) === 0) return null
          // Preserve the stored cost units and duration rather than reconstructing release inputs.
          return {
            promotion: Number(state.promotion),
            startTime: Number(state.startTime),
            numDays: Number(state.numDays),
            numDailyRandomItemsToPick: Number(state.numDailyRandomItemsToPick),
            minTotalXP: Number(state.minTotalXP),
            tokenCost: Number(state.tokenCost),
            questPrerequisiteId: Number(state.questPrerequisiteId),
            redeemCodeLength: Number(state.redeemCodeLength),
            adminOnly: state.adminOnly,
            promotionTiedToUser: state.promotionTiedToUser,
            promotionTiedToPlayer: state.promotionTiedToPlayer,
            promotionMustOwnPlayer: state.promotionMustOwnPlayer,
            evolvedHeroOnly: state.evolvedHeroOnly,
            isMultiday: state.isMultiday,
            brushCostMissedDay: Number(state.brushCostMissedDay),
            numDaysHitNeededForStreakBonus: Number(state.numDaysHitNeededForStreakBonus),
            numDaysClaimablePeriodStreakBonus: Number(state.numDaysClaimablePeriodStreakBonus),
            numRandomStreakBonusItemsToPick1: Number(state.numRandomStreakBonusItemsToPick1),
            numRandomStreakBonusItemsToPick2: Number(state.numRandomStreakBonusItemsToPick2),
            randomStreakBonusItemTokenIds1: Array.from(state.randomStreakBonusItemTokenIds1, Number),
            randomStreakBonusAmounts1: Array.from(state.randomStreakBonusAmounts1, Number),
            randomStreakBonusItemTokenIds2: Array.from(state.randomStreakBonusItemTokenIds2, Number),
            randomStreakBonusAmounts2: Array.from(state.randomStreakBonusAmounts2, Number),
            guaranteedStreakBonusItemTokenIds: Array.from(state.guaranteedStreakBonusItemTokenIds, Number),
            guaranteedStreakBonusAmounts: Array.from(state.guaranteedStreakBonusAmounts, Number),
            guaranteedItemTokenIds: Array.from(state.guaranteedItemTokenIds, Number),
            guaranteedAmounts: Array.from(state.guaranteedAmounts, Number),
            randomItemTokenIds: Array.from(state.randomItemTokenIds, Number),
            randomAmounts: Array.from(state.randomAmounts, Number),
          }
        }
      )
    case "global-events":
      return observeIds(
        ctx,
        "Only global event ID 1 from scripts/addGlobalEvents.ts and scripts/deployWinter26Release.ts. " +
          "Other IDs are not checked. Omits unset events and contribution totals.",
        globalEventIds,
        async (id) => {
          const state = await ctx.read("globalEvent", "getGlobalEvent", [id])
          if (Number(state.startTime) === 0) return null
          return {
            startTime: Number(state.startTime),
            endTime: Number(state.endTime),
            rewardItemTokenId: Number(state.rewardItemTokenId),
            rewardItemAmountPerInput: Number(state.rewardItemAmountPerInput),
            inputItemTokenId: Number(state.inputItemTokenId),
            inputItemMaxAmount: Number(state.inputItemMaxAmount),
          }
        }
      )
    case "shop-supporter-packs":
      return observeIds(
        ctx,
        "Only supporter pack ID 1 from scripts/deployWinter26Release.ts. Other IDs are not checked. " +
          "Excludes inventory. An unconfigured ID may have been used before.",
        supporterPackIds,
        async (id) => {
          const [configured, state] = await ctx.read("shop", "getSupporterPackOfferConfig", [id])
          if (!configured) return null
          return {
            offeredPrice: state.offeredPrice.toString(),
            itemTokenIds: Array.from(state.itemTokenIds, Number),
            itemQuantities: Array.from(state.itemQuantities, Number),
            startTimestamp: Number(state.startTimestamp),
            brushToGive: state.brushToGive.toString(),
          }
        }
      )
    default:
      throw new Error(`Unsupported release observation domain: ${domain}`)
  }
}
