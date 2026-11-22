import assert from "node:assert/strict"
import {it} from "node:test"
import {EstforConstants} from "@paintswap/estfor-definitions"
import {InstantActionType, InstantVRFActionType, Skill} from "@paintswap/estfor-definitions/types"
import {AbiCoder, Interface, ZeroAddress, toBeHex} from "ethers"
import instantActionsAbi from "../data/abi/InstantActions.json"
import instantVRFActionsAbi from "../data/abi/InstantVRFActions.json"
import passiveActionsAbi from "../data/abi/PassiveActions.json"
import worldActionsAbi from "../data/abi/WorldActions.json"
import {allActionChoiceIdsMelee, allActionChoiceIdsRanged, allActionChoiceIdsFiremaking} from "./data/actionChoiceIds"
import * as choiceIds from "./data/actionChoiceIds"
import {allActionChoicesMelee, allActionChoicesFiremaking} from "./data/actionChoices"
import {allActions} from "./data/actions"
import {allInstantActions} from "./data/instantActions"
import {allInstantVRFActions} from "./data/instantVRFActions"
import {allPassiveActions} from "./data/passiveActions"
import {loadDeploymentRegistry} from "./deploymentRegistry"
import type {GameDataAdapter, GameDataChange, GameDataContext} from "./gameDataAdapter"
import {actionAdapters} from "./gameDataActions"

const choiceOutput = worldActionsAbi.find(({name}) => name === "getActionChoice")!.outputs![0]
const setActionAvailability = "function setActionAvailability(uint16 actionId, bool isAvailable)"
const world = new Interface([
  ...worldActionsAbi,
  setActionAvailability,
  "function setActionChoiceAvailability(uint16 actionId, uint16 choiceId, bool isAvailable)",
  {
    type: "function",
    name: "getActionChoiceStates",
    stateMutability: "view",
    inputs: [{type: "uint16"}, {type: "uint256"}, {type: "uint256"}],
    outputs: [
      {type: "uint16[]", name: "choiceIds"},
      {...choiceOutput, type: "tuple[]", name: "choices"},
    ],
  },
])
const instant = new Interface(instantActionsAbi)
const passive = new Interface([...passiveActionsAbi, setActionAvailability])
const vrf = new Interface(instantVRFActionsAbi)
const generic = new Interface([
  "function getAction(uint16) view returns ((uint16 itemTokenId,uint16 chance,uint16 amount)[])",
])
const egg = new Interface([
  "function getAction(uint16) view returns ((uint16 rewardBasePetIdMin,uint16 rewardBasePetIdMax))",
])
const deployment = loadDeploymentRegistry("sonic-live")

type Contract = GameDataAdapter["contract"]

function fixture() {
  const results = new Map<string, unknown>()
  const ids = new Map<string, number[]>()
  const scans: [Contract, string, readonly unknown[]][] = []
  const reads: typeof scans = []
  const emptyPage = world.decodeFunctionResult(
    "getActionChoiceStates",
    world.encodeFunctionResult("getActionChoiceStates", [[], []])
  )
  const key = (contract: Contract, method: string, args: readonly unknown[]) => JSON.stringify([contract, method, args])
  const ctx: GameDataContext = {
    deployment,
    async read(contract, method, args = []) {
      reads.push([contract, method, args])
      const k = key(contract, method, args)
      if (contract === "worldActions" && method === "getActionChoiceStates") return results.get(k) ?? emptyPage
      assert.ok(results.has(k), `Unexpected read ${k}`)
      return results.get(k)
    },
    async scan(contract, method, prefix = [], end) {
      assert.equal(end, 65536)
      scans.push([contract, method, prefix])
      return ids.get(key(contract, method, prefix)) ?? []
    },
    map: (values, fn) => Promise.all(values.map(fn)),
  }
  return {
    ctx,
    scans,
    reads,
    setChoicePage: (parent: number, start: number, choiceIds: number[], choices: unknown[]) => {
      const method = "getActionChoiceStates"
      const returned = world.decodeFunctionResult(method, world.encodeFunctionResult(method, [choiceIds, choices]))
      results.set(key("worldActions", method, [parent, start, start + 1024]), returned)
    },
    setIds: (contract: Contract, method: string, prefix: number[], found: number[]) => {
      ids.set(key(contract, method, prefix), found)
    },
    setRead: (contract: Contract, abi: Interface, method: string, args: number[], result: unknown) => {
      const returned = abi.decodeFunctionResult(method, abi.encodeFunctionResult(method, [result]))[0]
      results.set(key(contract, method, args), returned)
    },
  }
}

function adapterFor(domain: string): GameDataAdapter {
  const adapter = actionAdapters.find((adapter) => adapter.domain === domain)
  assert.ok(adapter, `Missing ${domain} adapter`)
  return adapter
}

function change(key: string | number, before: string | null, after: string | null): GameDataChange {
  return {key: String(key), before, after, action: before === null ? "add" : after === null ? "remove" : "update"}
}

function assertCall(
  adapter: GameDataAdapter,
  ctx: GameDataContext,
  abi: Interface,
  diff: GameDataChange,
  method: string,
  args: unknown[]
) {
  const call = adapter.mutation(diff, ctx)
  if (typeof call === "string") return assert.fail(call)
  assert.equal(call.method, method)
  assert.equal(abi.encodeFunctionData(call.method, call.args), abi.encodeFunctionData(method, args))
}

function rewardSlots(input: Pick<(typeof allActions)[number], "guaranteedRewards" | "randomRewards">) {
  return [
    ...Array.from({length: 3}, (_, i) => {
      const reward = input.guaranteedRewards[i]
      return [reward?.itemTokenId ?? 0, reward?.rate ?? 0]
    }).flat(),
    ...Array.from({length: 4}, (_, i) => {
      const reward = input.randomRewards[i]
      return [reward?.itemTokenId ?? 0, reward?.chance ?? 0, reward?.amount ?? 0]
    }).flat(),
  ]
}

it("compares world action info, ordered reward slots and combat-only stats without dropping unavailable actions", async () => {
  const adapter = adapterFor("world-actions")
  const {ctx, scans, setIds, setRead} = fixture()
  const gathering = allActions[0]
  const combat = allActions.find((action) => action.info.skill === Skill.COMBAT && action.randomRewards.length > 0)!
  const staleId = 65535
  setIds(adapter.contract, "getActionIds", [], [gathering.actionId, combat.actionId, staleId])
  for (const [id, input] of [
    [gathering.actionId, gathering],
    [combat.actionId, combat],
    [staleId, gathering],
  ] as const) {
    setRead(adapter.contract, world, "getActionInfo", [id], input.info)
    setRead(adapter.contract, world, "getActionRewards", [id], rewardSlots(input))
  }
  setRead(adapter.contract, world, "getCombatStats", [combat.actionId], combat.combatStats)
  const {current, desired} = await adapter.read(ctx)
  assert.deepEqual(scans, [["worldActions", "getActionIds", []]])
  assert.equal(Object.keys(desired).length, allActions.length)
  assert.equal(current[gathering.actionId], desired[gathering.actionId])
  assert.equal(current[combat.actionId], desired[combat.actionId])
  assert.equal(current[staleId], desired[gathering.actionId])
  assert.equal(desired[staleId], undefined)
  assert.match(String(adapter.mutation(change(staleId, current[staleId], null), ctx)), /Hard removal/)

  const unavailable = allActions.find(({info}) => !info.isAvailable)!
  assertCall(adapter, ctx, world, change(unavailable.actionId, null, desired[unavailable.actionId]), "addActions", [
    [unavailable],
  ])
  setRead(adapter.contract, world, "getCombatStats", [combat.actionId], {
    ...combat.combatStats,
    health: combat.combatStats.health + 1,
  })
  const drift = (await adapter.read(ctx)).current[combat.actionId]
  assert.notEqual(drift, desired[combat.actionId])
  assert.match(
    String(adapter.mutation(change(combat.actionId, drift, desired[combat.actionId]), ctx)),
    /Cannot rewrite/
  )

  const liveInfo = {...gathering.info, xpPerHour: gathering.info.xpPerHour + 1}
  setIds(adapter.contract, "getActionIds", [], [unavailable.actionId, staleId])
  setRead(adapter.contract, world, "getActionInfo", [unavailable.actionId], liveInfo)
  setRead(adapter.contract, world, "getActionRewards", [unavailable.actionId], rewardSlots(gathering))
  const retiring = await adapter.read(ctx)
  assertCall(
    adapter,
    ctx,
    world,
    change(unavailable.actionId, retiring.current[unavailable.actionId], retiring.desired[unavailable.actionId]),
    "setActionAvailability",
    [unavailable.actionId, false]
  )

  for (const id of [unavailable.actionId, staleId]) {
    setRead(adapter.contract, world, "getActionInfo", [id], {...liveInfo, isAvailable: false})
  }
  const retired = await adapter.read(ctx)
  assert.deepEqual(retired.current, {
    [unavailable.actionId]: retiring.desired[unavailable.actionId],
    [staleId]: retired.desired[staleId],
  })
  assert.equal(retired.current[unavailable.actionId], retired.desired[unavailable.actionId])
})

it("pages all choices under known parents, including stale IDs, and only changes availability", async () => {
  const adapter = adapterFor("world-action-choices")
  const {ctx, scans, reads, setChoicePage} = fixture()
  const firemaking = EstforConstants.ACTION_FIREMAKING_ITEM
  const meleeId = allActionChoiceIdsMelee[0]
  const fireId = allActionChoiceIdsFiremaking[0]
  const staleId = 65535
  const melee = allActionChoicesMelee[0]
  const recipe = allActionChoicesFiremaking[0]
  const pageStart = (id: number) => Math.floor(id / 1024) * 1024
  const meleeState = [melee.skill, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 100, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]
  setChoicePage(0, pageStart(meleeId), [meleeId], [[...meleeState, "0x41"]])
  setChoicePage(0, pageStart(staleId), [staleId], [[...meleeState, "0x40"]])
  const recipeState = (skillDiff: number, flags: string) => [
    recipe.skill,
    recipe.rate,
    recipe.xpPerHour,
    recipe.inputTokenIds[0],
    recipe.inputAmounts[0],
    0,
    0,
    0,
    0,
    recipe.outputTokenId,
    recipe.outputAmount,
    recipe.successPercent,
    recipe.skills[0],
    recipe.skillMinXPs[0],
    skillDiff,
    0,
    0,
    0,
    0,
    0,
    0,
    recipe.handItemTokenIdRangeMin,
    recipe.handItemTokenIdRangeMax,
    recipe.questPrerequisiteId,
    flags,
  ]
  setChoicePage(firemaking, pageStart(fireId), [fireId], [recipeState(-1, "0x40")])
  const {current, desired} = await adapter.read(ctx)
  const parents = [
    0,
    firemaking,
    EstforConstants.ACTION_SMITHING_ITEM,
    EstforConstants.ACTION_COOKING_ITEM,
    EstforConstants.ACTION_CRAFTING_ITEM,
    EstforConstants.ACTION_FLETCHING_ITEM,
    EstforConstants.ACTION_ALCHEMY_ITEM,
    EstforConstants.ACTION_FORGING_ITEM,
    EstforConstants.ACTION_FARMING_ITEM,
  ]
  assert.deepEqual(scans, [])
  assert.equal(reads.length, parents.length * 64)
  assert.ok(reads.every(([contract, method]) => contract === "worldActions" && method === "getActionChoiceStates"))
  assert.deepEqual(
    new Set(reads.map(([, , [parent, start, end]]) => `${parent}:${start}:${end}`)),
    new Set(parents.flatMap((parent) => Array.from({length: 64}, (_, i) => `${parent}:${i * 1024}:${(i + 1) * 1024}`)))
  )
  assert.equal(
    Object.keys(desired).length,
    Object.values(choiceIds).reduce((count, ids) => count + ids.length, 0)
  )
  assert.equal(current[`0:${meleeId}`], desired[`0:${meleeId}`])
  assert.ok(desired[`0:${allActionChoiceIdsRanged[0]}`])
  const recipeKey = `${firemaking}:${fireId}`
  assert.notEqual(current[recipeKey], desired[recipeKey])
  assert.match(
    String(adapter.mutation(change(recipeKey, current[recipeKey], desired[recipeKey]), ctx)),
    /Cannot rewrite/
  )
  const staleKey = `0:${staleId}`
  assert.equal(current[staleKey], current[`0:${meleeId}`])
  assert.equal(desired[staleKey], undefined)
  assert.match(String(adapter.mutation(change(staleKey, current[staleKey], null), ctx)), /Hard removal/)

  setChoicePage(0, pageStart(staleId), [staleId], [[...meleeState, "0x00"]])
  setChoicePage(firemaking, pageStart(fireId), [fireId], [recipeState(0, "0x00")])
  const retired = await adapter.read(ctx)
  assert.equal(retired.current[staleKey], retired.desired[staleKey])
  assertCall(
    adapter,
    ctx,
    world,
    change(recipeKey, retired.current[recipeKey], retired.desired[recipeKey]),
    "setActionChoiceAvailability",
    [firemaking, fireId, true]
  )
})

it("fails closed when a choice page does not return matching IDs and states", async () => {
  const {ctx, setChoicePage} = fixture()
  setChoicePage(0, 64512, [65535], [])
  await assert.rejects(
    adapterFor("world-action-choices").read(ctx),
    /Inconsistent action choice page for parent 0 at 64512/
  )
})

it("discovers instant actions by type, ignores reserved bytes, and excludes unavailable seed inputs", async () => {
  const adapter = adapterFor("instant-actions")
  const {ctx, scans, setIds, setRead} = fixture()
  const input = allInstantActions[1]
  const id = input.actionId
  const staleId = 65535
  setIds(adapter.contract, "getActionIds", [InstantActionType.FORGING_COMBINE], [id])
  setIds(adapter.contract, "getActionIds", [InstantActionType.GENERIC], [id, staleId])
  const state = [
    input.minSkills[0],
    input.minXPs[0],
    input.minSkills[1],
    input.minXPs[1],
    0,
    0,
    input.inputTokenIds[0],
    input.inputAmounts[0],
    0,
    0,
    0,
    0,
    "0x81",
    "0x01",
    input.questPrerequisiteId,
    input.outputTokenId,
    input.outputAmount,
  ]
  setRead(adapter.contract, instant, "getAction", [InstantActionType.FORGING_COMBINE, id], state)
  for (const genericId of [id, staleId])
    setRead(adapter.contract, instant, "getAction", [InstantActionType.GENERIC, genericId], state)
  const {current, desired} = await adapter.read(ctx)
  assert.deepEqual(
    scans,
    [InstantActionType.FORGING_COMBINE, InstantActionType.GENERIC].map((type) => [
      "instantActions",
      "getActionIds",
      [type],
    ])
  )
  assert.equal(Object.keys(desired).length, allInstantActions.filter(({isAvailable}) => isAvailable).length)
  const key = `${input.actionType}:${id}`
  assert.equal(current[key], desired[key])
  assert.equal(current[`${InstantActionType.GENERIC}:${id}`], current[key])
  const unavailable = allInstantActions.find(({isAvailable}) => !isAvailable)!
  assert.ok(!(`${unavailable.actionType}:${unavailable.actionId}` in desired))
  const staleKey = `${InstantActionType.GENERIC}:${staleId}`
  assertCall(adapter, ctx, instant, change(staleKey, current[staleKey], null), "removeActions", [
    [InstantActionType.GENERIC],
    [staleId],
  ])
  assert.match(
    String(adapter.mutation(change(`0:${staleId}`, current[staleKey], null), ctx)),
    /outside the managed scope/
  )
  assert.match(String(adapter.mutation(change("2:", current[staleKey], null), ctx)), /Invalid instant action key/)
})

it("compares passive requirements, rewards and the stored random-rewards flag; does not delete missing seed IDs", async () => {
  const adapter = adapterFor("passive-actions")
  const {ctx, setIds, setRead} = fixture()
  const input = allPassiveActions[0]
  const {actionId: id, info} = input
  const staleId = 65535
  const stored = [
    info.durationDays,
    info.inputTokenIds[0],
    info.inputAmounts[0],
    info.inputTokenIds[1],
    info.inputAmounts[1],
    info.inputTokenIds[2],
    info.inputAmounts[2],
    info.minSkills[0],
    info.minLevels[0],
    0,
    0,
    0,
    0,
    info.skipSuccessPercent,
    "0xc0",
    info.questPrerequisiteId,
  ]
  setIds(adapter.contract, "getActionIds", [], [id, staleId])
  for (const actionId of [id, staleId]) {
    setRead(adapter.contract, passive, "getAction", [actionId], stored)
    setRead(adapter.contract, world, "getActionRewards", [actionId], rewardSlots(input))
  }
  const {current, desired} = await adapter.read(ctx)
  assert.equal(current[id], desired[id])
  assert.equal(Object.keys(desired).length, allPassiveActions.length)
  assert.equal(desired[staleId], undefined)
  assert.match(String(adapter.mutation(change(staleId, current[staleId], null), ctx)), /Hard removal/)
  setRead(adapter.contract, passive, "getAction", [id], [...stored.slice(0, -2), "0xe0", info.questPrerequisiteId])
  const flagDrift = (await adapter.read(ctx)).current[id]
  assert.notEqual(flagDrift, desired[id])
  assert.match(String(adapter.mutation(change(id, flagDrift, desired[id]), ctx)), /Cannot rewrite/)
  setRead(adapter.contract, passive, "getAction", [id], stored)
  const differentRewards = rewardSlots(input)
  differentRewards[1] += 1
  setRead(adapter.contract, world, "getActionRewards", [id], differentRewards)
  assert.notEqual((await adapter.read(ctx)).current[id], desired[id])

  const explicitRetirement = allPassiveActions.find(({info}) => !info.isAvailable)!
  const retiredId = explicitRetirement.actionId
  setIds(adapter.contract, "getActionIds", [], [retiredId])
  setRead(
    adapter.contract,
    passive,
    "getAction",
    [retiredId],
    [...stored.slice(0, -2), "0xe0", info.questPrerequisiteId]
  )
  setRead(adapter.contract, world, "getActionRewards", [retiredId], differentRewards)
  const retiring = await adapter.read(ctx)
  assertCall(
    adapter,
    ctx,
    passive,
    change(retiredId, retiring.current[retiredId], retiring.desired[retiredId]),
    "setActionAvailability",
    [retiredId, false]
  )
  setRead(
    adapter.contract,
    passive,
    "getAction",
    [retiredId],
    [...stored.slice(0, -2), "0xa0", info.questPrerequisiteId]
  )
  const retired = await adapter.read(ctx)
  assert.equal(retired.current[retiredId], retiring.desired[retiredId])
  assert.equal(retired.current[retiredId], retired.desired[retiredId])
})

function wireVRF(fx: ReturnType<typeof fixture>) {
  const addresses = deployment.contracts
  for (const type of [InstantVRFActionType.GENERIC, InstantVRFActionType.FORGING, InstantVRFActionType.EGG]) {
    const contract =
      type === InstantVRFActionType.EGG
        ? addresses.eggInstantVRFActionStrategy
        : addresses.genericInstantVRFActionStrategy
    fx.setRead("instantVRFActions", vrf, "getStrategy", [type], contract.address)
  }
}

it("compares active generic, forging and egg strategy data and edits payload-only drift through the parent", async () => {
  const adapter = adapterFor("instant-vrf-actions")
  const fx = fixture()
  wireVRF(fx)
  const data = [InstantVRFActionType.GENERIC, InstantVRFActionType.FORGING, InstantVRFActionType.EGG].map(
    (type) => allInstantVRFActions.find(({actionType}) => actionType === type)!
  )
  const staleId = 65535
  fx.setIds(adapter.contract, "getActionIds", [], [...data.map(({actionId}) => actionId), staleId])
  function store(input: (typeof data)[number], id = input.actionId) {
    const isEgg = input.actionType === InstantVRFActionType.EGG
    const abi = isEgg ? egg : generic
    const [, payload] = AbiCoder.defaultAbiCoder().decode(
      ["uint8", abi.getFunction("getAction")!.outputs[0]],
      input.data
    )
    const {inputTokenIds, inputAmounts} = input
    fx.setRead(
      adapter.contract,
      vrf,
      "getAction",
      [id],
      [
        inputTokenIds[0],
        inputAmounts[0],
        inputTokenIds[1] ?? 0,
        inputAmounts[1] ?? 0,
        inputTokenIds[2] ?? 0,
        inputAmounts[2] ?? 0,
        input.questPrerequisiteId,
        input.actionType,
        toBeHex((input.isFullModeOnly ? 128 : 0) + (input.isAvailable ? 64 : 0), 1),
      ]
    )
    fx.setRead(
      isEgg ? "eggInstantVRFActionStrategy" : "genericInstantVRFActionStrategy",
      abi,
      "getAction",
      [id],
      payload
    )
    return payload
  }
  for (const input of data) store(input)
  const eggInput = data[2]
  const eggRange = store(eggInput, staleId)
  const {current, desired} = await adapter.read(fx.ctx)
  for (const {actionId} of data) assert.equal(current[actionId], desired[actionId])
  assert.equal(Object.keys(desired).length, allInstantVRFActions.length)
  assert.equal(current[staleId], desired[eggInput.actionId])
  assert.match(String(adapter.mutation(change(staleId, current[staleId], null), fx.ctx)), /pending requests/)
  fx.setRead("eggInstantVRFActionStrategy", egg, "getAction", [eggInput.actionId], [eggRange[0], eggRange[1] + 1n])
  fx.setRead("genericInstantVRFActionStrategy", generic, "getAction", [data[0].actionId], [])
  const drift = (await adapter.read(fx.ctx)).current
  for (const input of [data[0], eggInput]) {
    assert.notEqual(drift[input.actionId], desired[input.actionId])
    assertCall(
      adapter,
      fx.ctx,
      vrf,
      change(input.actionId, drift[input.actionId], desired[input.actionId]),
      "editActions",
      [[input]]
    )
  }
})

it("can ABI-encode adds for every canonical entry on an empty, wired deployment", async () => {
  const fx = fixture()
  wireVRF(fx)
  const abis = {worldActions: world, instantActions: instant, passiveActions: passive, instantVRFActions: vrf}
  for (const adapter of actionAdapters) {
    const abi = abis[adapter.contract as keyof typeof abis]
    assert.ok(abi)
    const {current, desired} = await adapter.read(fx.ctx)
    assert.deepEqual(current, {})
    for (const [key, value] of Object.entries(desired)) {
      const call = adapter.mutation(change(key, null, value), fx.ctx)
      if (typeof call === "string") assert.fail(call)
      assert.equal(call.method, adapter.domain === "world-action-choices" ? "addActionChoices" : "addActions")
      assert.doesNotThrow(() => abi.encodeFunctionData(call.method, call.args), `${adapter.domain}:${key}`)
    }
  }
})

it("fails closed on incorrect VRF strategy wiring rather than reading an unrelated strategy's payload", async () => {
  const fx = fixture()
  wireVRF(fx)
  fx.setRead("instantVRFActions", vrf, "getStrategy", [InstantVRFActionType.EGG], ZeroAddress)
  await assert.rejects(adapterFor("instant-vrf-actions").read(fx.ctx), /strategy 3 is wired to .* expected/)
})
