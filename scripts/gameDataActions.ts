import {EstforConstants} from "@paintswap/estfor-definitions"
import {InstantActionType, InstantVRFActionType, Skill} from "@paintswap/estfor-definitions/types"
import {AbiCoder, Interface, getAddress, toBeHex} from "ethers"
import type {ParamType} from "ethers"
import instantActionsAbi from "../data/abi/InstantActions.json"
import instantVRFActionsAbi from "../data/abi/InstantVRFActions.json"
import passiveActionsAbi from "../data/abi/PassiveActions.json"
import worldActionsAbi from "../data/abi/WorldActions.json"
import * as choiceIds from "./data/actionChoiceIds"
import * as choices from "./data/actionChoices"
import {allActions} from "./data/actions"
import {allInstantActions} from "./data/instantActions"
import {allInstantVRFActions} from "./data/instantVRFActions"
import {allPassiveActions} from "./data/passiveActions"
import type {GameDataAdapter, GameDataCall, GameDataSnapshot} from "./gameDataAdapter"

const coder = AbiCoder.defaultAbiCoder()
const world = new Interface(worldActionsAbi)
const actionInfoType = world.getFunction("getActionInfo")!.outputs[0]
const combatStatsType = world.getFunction("getCombatStats")!.outputs[0]
const actionRewardsType = world.getFunction("getActionRewards")!.outputs[0]
const choiceType = world.getFunction("getActionChoice")!.outputs[0]
const instantType = new Interface(instantActionsAbi).getFunction("getAction")!.outputs[0]
const passiveType = new Interface(passiveActionsAbi).getFunction("getAction")!.outputs[0]
const vrfType = new Interface(instantVRFActionsAbi).getFunction("getAction")!.outputs[0]
const worldState = [actionInfoType, actionRewardsType, combatStatsType]
const passiveState = [passiveType, actionRewardsType]
const choiceState = [choiceType]

const UINT16_END = 2 ** 16
const CHOICE_PAGE_SIZE = 1024
// These are the flags in contracts/globals/players.sol.
const FULL_MODE = 0x80
const AVAILABLE = 0x40
const HAS_RANDOM_REWARDS = 0x20

function flags(isFullModeOnly: boolean, isAvailable = false, hasRandomRewards = false): string {
  return toBeHex(
    (isFullModeOnly ? FULL_MODE : 0) | (isAvailable ? AVAILABLE : 0) | (hasRandomRewards ? HAS_RANDOM_REWARDS : 0),
    1
  )
}

function packedState(type: ParamType, state: Record<string, unknown>, mask: number): unknown[] {
  // Ignore reserved fields and flag bits that the setters do not configure.
  return type.components!.map(({name}) => {
    if (name === "packedData") return toBeHex(Number(state.packedData) & mask, 1)
    if (name === "reserved") return "0x00"
    return state[name]
  })
}

function slots(count: number, fields: Record<string, readonly number[]>): Record<string, number> {
  return Object.fromEntries(
    Object.entries(fields).flatMap(([name, values]) =>
      Array.from({length: count}, (_, i) => [`${name}${i + 1}`, values[i] ?? 0])
    )
  )
}

function inputs(input: {inputTokenIds: readonly number[]; inputAmounts: readonly number[]}) {
  return slots(3, {inputTokenId: input.inputTokenIds, inputAmount: input.inputAmounts})
}

function packRewards({
  guaranteedRewards,
  randomRewards,
}: Pick<(typeof allActions)[number], "guaranteedRewards" | "randomRewards">) {
  return {
    ...slots(3, {
      guaranteedRewardTokenId: guaranteedRewards.map(({itemTokenId}) => itemTokenId),
      guaranteedRewardRate: guaranteedRewards.map(({rate}) => rate),
    }),
    ...slots(4, {
      randomRewardTokenId: randomRewards.map(({itemTokenId}) => itemTokenId),
      randomRewardChance: randomRewards.map(({chance}) => chance),
      randomRewardAmount: randomRewards.map(({amount}) => amount),
    }),
  }
}

function index<T>(values: readonly T[], key: (value: T) => string): Map<string, T> {
  const result = new Map<string, T>()
  for (const value of values) {
    const id = key(value)
    if (result.has(id)) throw new Error(`Duplicate canonical action key ${id}`)
    result.set(id, value)
  }
  return result
}

function snapshot<T>(records: ReadonlyMap<string, T>, encode: (input: T) => string): Record<string, string> {
  return Object.fromEntries(Array.from(records, ([key, input]) => [key, encode(input)]))
}

function availability(types: readonly ParamType[], value: string) {
  const [tuple, ...rest] = coder.decode(types, value)
  const state = tuple.toObject()
  const packed = Number(state.packedData)
  const isPacked = types[0] !== actionInfoType
  return {
    isAvailable: isPacked ? (packed & AVAILABLE) !== 0 : Boolean(state.isAvailable),
    withAvailability(available: boolean) {
      if (isPacked) state.packedData = toBeHex(available ? packed | AVAILABLE : packed & ~AVAILABLE, 1)
      else state.isAvailable = available
      return coder.encode(types, [state, ...rest])
    },
  }
}

function retainRetired(types: readonly ParamType[], {desired, current}: GameDataSnapshot): GameDataSnapshot {
  for (const [key, before] of Object.entries(current)) {
    const intended = desired[key]
    if (before === intended) continue
    if (intended === undefined) {
      // Absence alone does not authorize retirement. Keep already-disabled definitions in the snapshot.
      if (!availability(types, before).isAvailable) desired[key] = before
    } else if (!availability(types, intended).isAvailable) {
      // Explicit retirement freezes the actual definition for outstanding work.
      desired[key] = availability(types, before).withAvailability(false)
    }
  }
  return {desired, current}
}

function availabilityMutation(
  types: readonly ParamType[],
  add: (key: string) => GameDataCall | string,
  set: (key: string, available: boolean) => GameDataCall | string
): GameDataAdapter["mutation"] {
  return ({key, action, before, after}) => {
    if (action === "add") return add(key)
    if (action === "remove") {
      return "Hard removal can break queued progress or pending rewards. Explicitly retire the definition with isAvailable: false."
    }
    if (before === null || after === null) return "Availability changes require both current and desired state"
    const current = availability(types, before)
    const desired = availability(types, after)
    if (current.withAvailability(desired.isAvailable) !== after) {
      return "Cannot rewrite an existing definition while queues or pending rewards may still refer to it"
    }
    return set(key, desired.isAvailable)
  }
}

function addAction<T>(records: ReadonlyMap<string, T>, key: string): GameDataCall | string {
  const input = records.get(key)
  return input ? {method: "addActions", args: [[input]]} : `No canonical action input for ${key}`
}

function setActionAvailability(key: string, available: boolean): GameDataCall {
  return {method: "setActionAvailability", args: [Number(key), available]}
}

function actionMutation<T>(
  records: ReadonlyMap<string, T>,
  remove: (key: string) => GameDataCall | string
): GameDataAdapter["mutation"] {
  return (change) => {
    if (change.action === "remove") return remove(change.key)
    const input = records.get(change.key)
    if (!input) return `No canonical action input for ${change.key}`
    return {method: change.action === "add" ? "addActions" : "editActions", args: [[input]]}
  }
}

const actionId = (input: {actionId: number}) => String(input.actionId)
const worldActions = index(allActions, actionId)
const emptyCombatStats = combatStatsType.components!.map(() => 0)

function encodeWorldAction(info: {skill: number | bigint}, rewards: unknown, stats?: unknown): string {
  // WorldActions does not write combat stats for non-combat actions.
  return coder.encode(worldState, [info, rewards, Number(info.skill) === Skill.COMBAT ? stats : emptyCombatStats])
}

const worldActionAdapter: GameDataAdapter = {
  domain: "world-actions",
  contract: "worldActions",
  scope: "All uint16 world action IDs; retire from new player queues without deleting definitions",
  async read(ctx) {
    const ids = await ctx.scan("worldActions", "getActionIds", [], UINT16_END)
    const current = await ctx.map(ids, async (id) => {
      const [info, rewards] = await Promise.all([
        ctx.read("worldActions", "getActionInfo", [id]),
        ctx.read("worldActions", "getActionRewards", [id]),
      ])
      const stats =
        Number(info.skill) === Skill.COMBAT ? await ctx.read("worldActions", "getCombatStats", [id]) : undefined
      return [String(id), encodeWorldAction(info, rewards, stats)] as const
    })
    return retainRetired(worldState, {
      desired: snapshot(worldActions, (input) => encodeWorldAction(input.info, packRewards(input), input.combatStats)),
      current: Object.fromEntries(current),
    })
  },
  mutation: availabilityMutation(worldState, (key) => addAction(worldActions, key), setActionAvailability),
}

const choiceGroups = [
  [EstforConstants.ACTION_FIREMAKING_ITEM, choiceIds.allActionChoiceIdsFiremaking, choices.allActionChoicesFiremaking],
  [EstforConstants.ACTION_SMITHING_ITEM, choiceIds.allActionChoiceIdsSmithing, choices.allActionChoicesSmithing],
  [EstforConstants.ACTION_COOKING_ITEM, choiceIds.allActionChoiceIdsCooking, choices.allActionChoicesCooking],
  [EstforConstants.ACTION_CRAFTING_ITEM, choiceIds.allActionChoiceIdsCrafting, choices.allActionChoicesCrafting],
  [EstforConstants.ACTION_FLETCHING_ITEM, choiceIds.allActionChoiceIdsFletching, choices.allActionChoicesFletching],
  [EstforConstants.ACTION_ALCHEMY_ITEM, choiceIds.allActionChoiceIdsAlchemy, choices.allActionChoicesAlchemy],
  [EstforConstants.ACTION_FORGING_ITEM, choiceIds.allActionChoiceIdsForging, choices.allActionChoicesForging],
  [EstforConstants.ACTION_FARMING_ITEM, choiceIds.allActionChoiceIdsFarming, choices.allActionChoicesFarming],
  [EstforConstants.NONE, choiceIds.allActionChoiceIdsMelee, choices.allActionChoicesMelee],
  [EstforConstants.NONE, choiceIds.allActionChoiceIdsRanged, choices.allActionChoicesRanged],
  [EstforConstants.NONE, choiceIds.allActionChoiceIdsMagic, choices.allActionChoicesMagic],
] as const
const choiceParents = [...new Set(choiceGroups.map(([parent]) => parent))]
const choicePages = choiceParents.flatMap((parent) =>
  Array.from({length: UINT16_END / CHOICE_PAGE_SIZE}, (_, i) => ({parent, start: i * CHOICE_PAGE_SIZE}))
)
const scopedKey = (scope: number, id: number) => `${scope}:${id}`

function parseScopedKey(key: string): [number, number] | undefined {
  const [scope, id] = key.split(":").map(Number)
  if (scopedKey(scope, id) === key && [scope, id].every((n) => Number.isInteger(n) && n >= 0 && n < UINT16_END)) {
    return [scope, id]
  }
}
const worldChoices = index(
  choiceGroups.flatMap(([parent, ids, values]) => {
    if (ids.length !== values.length) throw new Error(`Canonical choice IDs and inputs differ in length for ${parent}`)
    return ids.map((id, i) => ({parent, id, input: values[i]}))
  }),
  ({parent, id}) => scopedKey(parent, id)
)

const worldChoiceAdapter: GameDataAdapter = {
  domain: "world-action-choices",
  contract: "worldActions",
  scope: "All uint16 choice IDs under canonical choice parents, including 0 (shared combat); other parents not scanned",
  async read(ctx) {
    const pages = await ctx.map(choicePages, async ({parent, start}) => {
      const [ids, states] = (await ctx.read("worldActions", "getActionChoiceStates", [
        parent,
        start,
        start + CHOICE_PAGE_SIZE,
      ])) as [readonly bigint[], readonly Record<string, unknown>[]]
      if (ids.length !== states.length)
        throw new Error(`Inconsistent action choice page for parent ${parent} at ${start}`)
      return ids.map(
        (id, i) =>
          [
            scopedKey(parent, Number(id)),
            coder.encode(choiceState, [packedState(choiceType, states[i], FULL_MODE | AVAILABLE)]),
          ] as const
      )
    })
    return retainRetired(choiceState, {
      desired: snapshot(worldChoices, ({input}) =>
        coder.encode(
          [choiceType],
          [
            {
              ...input,
              ...inputs(input),
              ...slots(3, {skill: input.skills, skillMinXP: input.skillMinXPs, skillDiff: input.skillDiffs}),
              packedData: flags(input.isFullModeOnly, input.isAvailable),
            },
          ]
        )
      ),
      current: Object.fromEntries(pages.flat()),
    })
  },
  mutation: availabilityMutation(
    choiceState,
    (key) => {
      const choice = worldChoices.get(key)
      if (!choice) return `No canonical action choice input for ${key}`
      return {method: "addActionChoices", args: [choice.parent, [choice.id], [choice.input]]}
    },
    (key, available) => {
      const parts = parseScopedKey(key)
      if (!parts || !choiceParents.some((known) => known === parts[0]))
        return `Choice key ${key} is outside the managed scope`
      return {method: "setActionChoiceAvailability", args: [...parts, available]}
    }
  ),
}

const instantActionTypes = [InstantActionType.FORGING_COMBINE, InstantActionType.GENERIC]

const instantActions = index(
  allInstantActions.filter(({isAvailable}) => isAvailable),
  ({actionType, actionId}) => scopedKey(actionType, actionId)
)

const instantActionAdapter: GameDataAdapter = {
  domain: "instant-actions",
  contract: "instantActions",
  scope: "All uint16 instant action IDs under FORGING_COMBINE and GENERIC; only available actions are seeded",
  async read(ctx) {
    const current: Record<string, string> = {}
    for (const type of instantActionTypes) {
      const ids = await ctx.scan("instantActions", "getActionIds", [type], UINT16_END)
      for (const [key, value] of await ctx.map(ids, async (id) => {
        const state = await ctx.read("instantActions", "getAction", [type, id])
        return [scopedKey(type, id), coder.encode([instantType], [packedState(instantType, state, FULL_MODE)])] as const
      })) {
        current[key] = value
      }
    }
    return {
      desired: snapshot(instantActions, (input) =>
        coder.encode(
          [instantType],
          [
            {
              ...input,
              ...inputs(input),
              ...slots(3, {minSkill: input.minSkills, minXP: input.minXPs}),
              packedData: flags(input.isFullModeOnly),
              reserved: "0x00",
            },
          ]
        )
      ),
      current,
    }
  },
  mutation: actionMutation(instantActions, (key) => {
    const parts = parseScopedKey(key)
    if (!parts) return `Invalid instant action key ${key}`
    const [type, id] = parts
    if (!instantActionTypes.includes(type)) return `Instant action type ${type} is outside the managed scope`
    return {method: "removeActions", args: [[type], [id]]}
  }),
}

const passiveActions = index(allPassiveActions, actionId)
const passiveActionAdapter: GameDataAdapter = {
  domain: "passive-actions",
  contract: "passiveActions",
  scope: "All uint16 passive action IDs and rewards; retire from new starts without deleting definitions",
  async read(ctx) {
    const ids = await ctx.scan("passiveActions", "getActionIds", [], UINT16_END)
    const current = await ctx.map(ids, async (id) => {
      const [state, rewards] = await Promise.all([
        ctx.read("passiveActions", "getAction", [id]),
        ctx.read("passiveActions", "getActionRewards", [id]),
      ])
      return [
        String(id),
        coder.encode(passiveState, [
          packedState(passiveType, state, FULL_MODE | AVAILABLE | HAS_RANDOM_REWARDS),
          rewards,
        ]),
      ] as const
    })
    return retainRetired(passiveState, {
      desired: snapshot(passiveActions, (input) =>
        coder.encode(passiveState, [
          {
            ...input.info,
            ...inputs(input.info),
            ...slots(3, {minSkill: input.info.minSkills, minLevel: input.info.minLevels}),
            packedData: flags(input.info.isFullModeOnly, input.info.isAvailable, input.randomRewards.length !== 0),
          },
          packRewards(input),
        ])
      ),
      current: Object.fromEntries(current),
    })
  },
  mutation: availabilityMutation(passiveState, (key) => addAction(passiveActions, key), setActionAvailability),
}

const genericStrategy = {
  contract: "genericInstantVRFActionStrategy",
  payload: "tuple(uint16 itemTokenId,uint16 chance,uint16 amount)[]",
} as const
const eggStrategy = {
  contract: "eggInstantVRFActionStrategy",
  payload: "tuple(uint16 rewardBasePetIdMin,uint16 rewardBasePetIdMax)",
} as const

function strategyFor(type: number) {
  switch (type) {
    case InstantVRFActionType.GENERIC:
    case InstantVRFActionType.FORGING:
      return genericStrategy
    case InstantVRFActionType.EGG:
      return eggStrategy
    default:
      throw new Error(`Unsupported instant VRF action type ${type}`)
  }
}

const vrfActions = index(allInstantVRFActions, actionId)
const instantVRFActionAdapter: GameDataAdapter = {
  domain: "instant-vrf-actions",
  contract: "instantVRFActions",
  scope:
    "All uint16 instant VRF action IDs and their active strategy payloads; excludes strategy wiring and orphaned payloads",
  async read(ctx) {
    const ids = await ctx.scan("instantVRFActions", "getActionIds", [], UINT16_END)
    const states = await ctx.map(ids, async (id) => ({
      id,
      state: await ctx.read("instantVRFActions", "getAction", [id]),
    }))
    const types = new Set([
      ...allInstantVRFActions.map(({actionType}) => actionType),
      ...states.map(({state}) => Number(state.actionType)),
    ])
    await ctx.map([...types], async (type) => {
      const {contract} = strategyFor(type)
      const expected = getAddress(ctx.deployment.contracts[contract].address)
      const actual = getAddress(await ctx.read("instantVRFActions", "getStrategy", [type]))
      if (actual !== expected)
        throw new Error(`Instant VRF strategy ${type} is wired to ${actual}, expected ${expected}`)
    })
    const current = await ctx.map(states, async ({id, state}) => {
      const {contract, payload} = strategyFor(Number(state.actionType))
      const strategy = await ctx.read(contract, "getAction", [id])
      return [
        String(id),
        coder.encode([vrfType, payload], [packedState(vrfType, state, FULL_MODE | AVAILABLE), strategy]),
      ] as const
    })
    return {
      desired: snapshot(vrfActions, (input) => {
        const {payload} = strategyFor(input.actionType)
        // Both strategies decode the version byte but only persist the payload.
        const [, strategy] = coder.decode(["uint8", payload], input.data)
        return coder.encode(
          [vrfType, payload],
          [
            {
              ...input,
              ...inputs(input),
              packedData: flags(input.isFullModeOnly, input.isAvailable),
            },
            strategy,
          ]
        )
      }),
      current: Object.fromEntries(current),
    }
  },
  mutation: actionMutation(
    vrfActions,
    () => "Instant VRF action removal requires confirming no pending requests use it"
  ),
}

export const actionAdapters: GameDataAdapter[] = [
  worldActionAdapter,
  worldChoiceAdapter,
  instantActionAdapter,
  passiveActionAdapter,
  instantVRFActionAdapter,
]
