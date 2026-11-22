import assert from "node:assert/strict"
import {it} from "node:test"
import {Skill} from "@paintswap/estfor-definitions/types"
import {Interface} from "ethers"
import schedulerAbi from "../data/abi/DailyRewardsScheduler.json"
import orderBookAbi from "../data/abi/OrderBook.json"
import petNFTAbi from "../data/abi/PetNFT.json"
import playerNFTAbi from "../data/abi/PlayerNFT.json"
import playersAbi from "../data/abi/Players.json"
import {avatarDefinitions, getAvatarSeedArgs, getDesiredAvatars} from "./data/avatars"
import {allDailyRewards, allWeeklyRewards} from "./data/dailyRewards"
import {allFullAttireBonuses} from "./data/fullAttireBonuses"
import {allOrderBookTokenIdInfos} from "./data/orderbookTokenIdInfos"
import {allBasePets} from "./data/pets"
import {allXPThresholdRewards} from "./data/xpThresholdRewards"
import {loadDeploymentRegistry} from "./deploymentRegistry"
import type {GameDataAdapter, GameDataChange, GameDataContext} from "./gameDataAdapter"
import {playerAdapters} from "./gameDataPlayer"
import type {AvatarInfo} from "./utils"

// Supplement the exported ABIs with the game-data methods declared in IGameData.sol.
const avatarInterface = new Interface([
  ...playerNFTAbi,
  "function getAvatar(uint256) view returns ((string name,string description,string imageURI,uint8[2] startSkills))",
])
const playersInterface = new Interface([
  ...playersAbi,
  "function getXPThresholdRewards() view returns ((uint32 xpThreshold,(uint16 itemTokenId,uint24 amount)[] rewards)[])",
  "function getFullAttireBonus(uint8) view returns ((uint8 bonusXPPercent,uint8 bonusRewardsPercent,uint16[5] itemTokenIds))",
  "function clearFullAttireBonus(uint8 skill)",
])
const schedulerInterface = new Interface([
  ...schedulerAbi,
  "function getDailyRewardPool(uint256) view returns ((uint16 itemTokenId,uint24 amount)[])",
  "function getWeeklyRewardPool(uint256) view returns ((uint16 itemTokenId,uint24 amount)[])",
])
const petInterface = new Interface([
  ...petNFTAbi,
  "function getBasePetIds(uint256,uint256) view returns (uint24[])",
  "function getBasePetMetadata(uint24) view returns ((string,uint8,uint8,uint8," +
    "uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint8,uint16,uint16,bool))",
])
const bookInterface = new Interface(orderBookAbi)
const deployment = loadDeploymentRegistry("sonic-live")

function adapterFor(domain: string): GameDataAdapter {
  const adapter = playerAdapters.find((entry) => entry.domain === domain)
  assert.ok(adapter, `Missing adapter for ${domain}`)
  return adapter
}

function fixture(
  contract: GameDataAdapter["contract"],
  abi: Interface,
  response: (method: string, args: number[]) => unknown
) {
  const calls: {method: string; args: number[]}[] = []
  const ctx: GameDataContext = {
    deployment,
    async read(target, method, args = []) {
      assert.equal(target, contract)
      // Test both encoding the read arguments and receiving the unwrapped ethers output.
      const callData = abi.encodeFunctionData(method, args)
      const keys = abi.decodeFunctionData(method, callData).map(Number)
      calls.push({method, args: keys})
      return abi.decodeFunctionResult(method, abi.encodeFunctionResult(method, [response(method, keys)]))[0]
    },
    async scan() {
      return assert.fail("Unexpected full keyspace scan")
    },
    map: (values, fn) => Promise.all(values.map(fn)),
  }
  return {ctx, calls}
}

function change(key: number | string, before: string | null, after: string | null): GameDataChange {
  return {key: String(key), action: before === null ? "add" : after === null ? "remove" : "update", before, after}
}

function assertCall(
  adapter: GameDataAdapter,
  ctx: GameDataContext,
  abi: Interface,
  diff: GameDataChange,
  method: string,
  args: readonly unknown[]
) {
  const call = adapter.mutation(diff, ctx)
  if (typeof call === "string") return assert.fail(call)
  assert.equal(call.method, method)
  assert.equal(abi.encodeFunctionData(call.method, call.args), abi.encodeFunctionData(method, args))
}

const emptyAvatar: AvatarInfo = {name: "", description: "", imageURI: "", startSkills: [Skill.NONE, Skill.NONE]}

function decodeAvatarSeed(): Map<number, AvatarInfo> {
  const calldata = avatarInterface.encodeFunctionData("setAvatars", getAvatarSeedArgs())
  const [ids, infos] = avatarInterface.decodeFunctionData("setAvatars", calldata)
  assert.equal(ids.length, infos.length)
  const seeded = new Map<number, AvatarInfo>(
    Array.from(ids, (id, index) => {
      const {name, description, imageURI, startSkills} = infos[index]
      const [primary, secondary] = startSkills
      return [Number(id), {name, description, imageURI, startSkills: [Number(primary), Number(secondary)]}]
    })
  )
  assert.equal(seeded.size, ids.length, "Seed IDs must be unique")
  return seeded
}

it("binds fresh avatar calldata and reconciliation to the intended IDs", async () => {
  const adapter = adapterFor("avatars")
  const {byId, knownIds} = getDesiredAvatars()
  const seeded = decodeAvatarSeed()
  assert.deepEqual(seeded, byId)
  const expected: Record<number, Omit<AvatarInfo, "description">> = {
    9: {name: "Chimp", imageURI: "9.jpg", startSkills: [Skill.ALCHEMY, Skill.FORGING]},
    10001: {name: "Archmage Felus", imageURI: "10001.jpg", startSkills: [Skill.MAGIC, Skill.NONE]},
    10002: {name: "Invisible Lizard", imageURI: "10002.jpg", startSkills: [Skill.THIEVING, Skill.NONE]},
    10003: {name: "Arctic Bearserker", imageURI: "10003.jpg", startSkills: [Skill.MAGIC, Skill.DEFENCE]},
    10004: {name: "Leonidas", imageURI: "10004.jpg", startSkills: [Skill.MELEE, Skill.NONE]},
    10005: {name: "Mysticor", imageURI: "10005.jpg", startSkills: [Skill.MAGIC, Skill.HEALTH]},
    10006: {name: "Chaos", imageURI: "10006.jpg", startSkills: [Skill.MELEE, Skill.DEFENCE]},
    10007: {name: "Lunar Ranger", imageURI: "10007.jpg", startSkills: [Skill.RANGED, Skill.NONE]},
    10008: {name: "Crusader", imageURI: "10008.jpg", startSkills: [Skill.MELEE, Skill.MAGIC]},
    10009: {name: "Primordius", imageURI: "10009.jpg", startSkills: [Skill.ALCHEMY, Skill.FORGING]},
  }
  for (const [id, fields] of Object.entries(expected)) {
    const avatar = seeded.get(Number(id))
    assert.ok(avatar, `Missing seeded avatar ${id}`)
    const {name, imageURI, startSkills} = avatar
    assert.deepEqual({name, imageURI, startSkills}, fields, `Avatar ${id}`)
  }
  const aligned = await adapter.read(
    fixture("playerNFT", avatarInterface, (_, [id]) => seeded.get(id) ?? emptyAvatar).ctx
  )
  assert.deepEqual(new Set(Object.keys(aligned.current).map(Number)), new Set(seeded.keys()))
  assert.deepEqual(aligned.current, aligned.desired)

  const {ctx, calls} = fixture("playerNFT", avatarInterface, (method, [id]) => {
    assert.equal(method, "getAvatar")
    const info = seeded.get(id)
    if (id === 9 || !info) return emptyAvatar
    if (id === 10009) return {...info, description: ""}
    return info
  })
  const {desired, current} = await adapter.read(ctx)
  assert.deepEqual(
    calls.map(({args: [id]}) => id).sort((a, b) => a - b),
    [...knownIds].sort((a, b) => a - b)
  )
  assert.deepEqual(desired, aligned.desired)
  assert.equal(current[9], undefined)
  assert.ok(current[10009], "A nondefault avatar with a blank description is still stored")
  assert.notEqual(current[10009], desired[10009])
  assert.equal(current[10001], desired[10001])
  assertCall(adapter, ctx, avatarInterface, change(9, null, desired[9]), "setAvatars", [[9], [seeded.get(9)]])
  assertCall(adapter, ctx, avatarInterface, change(10009, current[10009], desired[10009]), "setAvatars", [
    [10009],
    [seeded.get(10009)],
  ])
})

it("keeps avatar IDs stable after reordering definitions and omitting empty or retired rows", async () => {
  const adapter = adapterFor("avatars")
  const blankId = 1
  const retiredId = 10002
  const originalDefinitions = Object.entries(avatarDefinitions)
  const originalSeed = decodeAvatarSeed()
  const expected = new Map(originalSeed)
  for (const id of [blankId, retiredId]) assert.ok(expected.delete(id))

  try {
    for (const [id] of originalDefinitions) delete avatarDefinitions[Number(id)]
    for (const [id, avatar] of [...originalDefinitions].reverse()) {
      const avatarId = Number(id)
      if (avatarId !== retiredId) avatarDefinitions[avatarId] = avatarId === blankId ? emptyAvatar : avatar
    }
    assert.deepEqual(getDesiredAvatars().byId, expected)
    assert.deepEqual(decodeAvatarSeed(), expected)

    const {ctx} = fixture("playerNFT", avatarInterface, (_, [id]) => originalSeed.get(id) ?? emptyAvatar)
    const {desired, current} = await adapter.read(ctx)
    assert.deepEqual(new Set(Object.keys(desired).map(Number)), new Set(expected.keys()))
    for (const id of expected.keys()) assert.equal(desired[id], current[id], `Avatar ${id} must stay aligned`)
    for (const id of [blankId, retiredId]) {
      assert.equal(desired[id], undefined)
      assert.ok(current[id], `Avatar ${id} must remain in read scope`)
      assert.match(String(adapter.mutation(change(id, current[id], null), ctx)), /Removing an avatar/)
    }
  } finally {
    Object.assign(avatarDefinitions, Object.fromEntries(originalDefinitions))
  }
  assert.deepEqual(decodeAvatarSeed(), originalSeed)
})

it("enumerates configured XP thresholds and plans additions, edits, and clears", async () => {
  const adapter = adapterFor("xp-threshold-rewards")
  const [missing, edited, ...unchanged] = allXPThresholdRewards
  const staleId = 150000 // In the contract's threshold table but not in the desired reward data.
  const {ctx, calls} = fixture("players", playersInterface, (method) => {
    assert.equal(method, "getXPThresholdRewards")
    return [...unchanged, {...edited, rewards: [{itemTokenId: 1, amount: 1}]}, {...edited, xpThreshold: staleId}]
  })
  const {desired, current} = await adapter.read(ctx)
  assert.deepEqual(calls, [{method: "getXPThresholdRewards", args: []}])
  assert.equal(current[missing.xpThreshold], undefined)
  assert.notEqual(current[edited.xpThreshold], desired[edited.xpThreshold])
  assert.equal(current[unchanged[0].xpThreshold], desired[unchanged[0].xpThreshold])
  assertCall(
    adapter,
    ctx,
    playersInterface,
    change(missing.xpThreshold, null, desired[missing.xpThreshold]),
    "addXPThresholdRewards",
    [[missing]]
  )
  assertCall(
    adapter,
    ctx,
    playersInterface,
    change(edited.xpThreshold, current[edited.xpThreshold], desired[edited.xpThreshold]),
    "editXPThresholdRewards",
    [[edited]]
  )
  assert.equal(desired[staleId], undefined)
  assert.ok(current[staleId])
  assertCall(adapter, ctx, playersInterface, change(staleId, current[staleId], null), "editXPThresholdRewards", [
    [{xpThreshold: staleId, rewards: []}],
  ])
})

it("treats an empty canonical XP reward as absent before and after clearing", async () => {
  const adapter = adapterFor("xp-threshold-rewards")
  const [original] = allXPThresholdRewards
  const {xpThreshold} = original
  allXPThresholdRewards[0] = {...original, rewards: []}
  try {
    const {ctx} = fixture("players", playersInterface, () => [original])
    const {desired, current} = await adapter.read(ctx)
    assert.equal(desired[xpThreshold], undefined)
    assert.ok(current[xpThreshold])
    assertCall(
      adapter,
      ctx,
      playersInterface,
      change(xpThreshold, current[xpThreshold], null),
      "editXPThresholdRewards",
      [[{xpThreshold, rewards: []}]]
    )
    const cleared = await adapter.read(fixture("players", playersInterface, () => []).ctx)
    assert.equal(cleared.current[xpThreshold], cleared.desired[xpThreshold])
  } finally {
    allXPThresholdRewards[0] = original
  }
})

it("scans the on-chain skill enum and clears stale skills without replacing other bonuses", async () => {
  const adapter = adapterFor("full-attire-bonuses")
  const [missing, edited, unchanged] = allFullAttireBonuses
  const staleSkill = Skill.MINING
  const {ctx, calls} = fixture("players", playersInterface, (method, [id]) => {
    assert.equal(method, "getFullAttireBonus")
    if (id === staleSkill || id === edited.skill) return {...edited, bonusXPPercent: 0, bonusRewardsPercent: 0}
    if (id === unchanged.skill) return unchanged
    return [0, 0, [0, 0, 0, 0, 0]]
  })
  const {desired, current} = await adapter.read(ctx)
  assert.deepEqual(
    calls.map(({args}) => args[0]),
    Array.from({length: 40}, (_, skill) => skill)
  )
  assert.equal(current[missing.skill], undefined)
  assert.equal(current[unchanged.skill], desired[unchanged.skill])
  assert.notEqual(current[edited.skill], desired[edited.skill])
  assertCall(
    adapter,
    ctx,
    playersInterface,
    change(missing.skill, null, desired[missing.skill]),
    "addFullAttireBonuses",
    [[missing]]
  )
  assertCall(
    adapter,
    ctx,
    playersInterface,
    change(edited.skill, current[edited.skill], desired[edited.skill]),
    "addFullAttireBonuses",
    [[edited]]
  )
  assert.equal(desired[staleSkill], undefined)
  assert.ok(current[staleSkill])
  assertCall(adapter, ctx, playersInterface, change(staleSkill, current[staleSkill], null), "clearFullAttireBonus", [
    staleSkill,
  ])
})

it("sets whole ordered daily and weekly reward pools for known tiers and blocks empty pools", async () => {
  const adapter = adapterFor("daily-and-weekly-rewards")
  const poolsByPeriod = new Map([
    ["Daily", allDailyRewards],
    ["Weekly", allWeeklyRewards],
  ])
  const {ctx, calls} = fixture("dailyRewardsScheduler", schedulerInterface, (method, [tier]) => {
    const pools = poolsByPeriod.get(method.replace(/^get|RewardPool$/g, ""))
    assert.ok(pools, `Unexpected read: ${method}`)
    if (tier === 1) return []
    return tier === 2 ? [...pools[tier - 1]].reverse() : pools[tier - 1]
  })
  const {desired, current} = await adapter.read(ctx)
  assert.equal(calls.length, 12)
  for (const [period, pools] of poolsByPeriod) {
    const [addKey, updateKey, unchangedKey] = [1, 2, 3].map((tier) => `${period.toLowerCase()}:${tier}`)
    assert.deepEqual(
      calls.filter(({method}) => method === `get${period}RewardPool`).map(({args}) => args[0]),
      [1, 2, 3, 4, 5, 6]
    )
    assert.equal(current[addKey], undefined)
    assert.notEqual(current[updateKey], desired[updateKey])
    assert.equal(current[unchangedKey], desired[unchangedKey])
    assertCall(adapter, ctx, schedulerInterface, change(addKey, null, desired[addKey]), `set${period}RewardPool`, [
      1,
      pools[0],
    ])
    assertCall(
      adapter,
      ctx,
      schedulerInterface,
      change(updateKey, current[updateKey], desired[updateKey]),
      `set${period}RewardPool`,
      [2, pools[1]]
    )
    assert.match(String(adapter.mutation(change(updateKey, current[updateKey], null), ctx)), /empty reward pool/)
  }
})

it("reports stale pools when a known tier is omitted or presents an empty canonical row", async () => {
  const adapter = adapterFor("daily-and-weekly-rewards")
  const lastTier = allWeeklyRewards.length
  const weekly = allWeeklyRewards.pop()!
  const daily = allDailyRewards[0]
  allDailyRewards[0] = []
  try {
    const {ctx} = fixture("dailyRewardsScheduler", schedulerInterface, (method, [tier]) => {
      if (method === "getDailyRewardPool") return tier === 1 ? daily : []
      assert.equal(method, "getWeeklyRewardPool")
      return tier === lastTier ? weekly : []
    })
    const {desired, current} = await adapter.read(ctx)
    for (const key of ["daily:1", `weekly:${lastTier}`]) {
      assert.equal(desired[key], undefined)
      assert.ok(current[key])
      assert.match(String(adapter.mutation(change(key, current[key], null), ctx)), /empty reward pool/)
    }
  } finally {
    allDailyRewards[0] = daily
    allWeeklyRewards.push(weekly)
  }
})

type BasePet = (typeof allBasePets)[number]
function petMetadata(pet: BasePet) {
  const slot = (index: number) => [
    pet.skillEnhancements[index],
    pet.skillFixedMins[index],
    pet.skillFixedMaxs[index],
    pet.skillFixedIncrements[index],
    pet.skillPercentageMins[index],
    pet.skillPercentageMaxs[index],
    pet.skillPercentageIncrements[index],
    pet.skillMinLevels[index],
  ]
  return [
    pet.description,
    pet.tier,
    pet.skin,
    pet.enhancementType,
    ...slot(0),
    ...slot(1),
    pet.fixedStarThreshold,
    pet.percentageStarThreshold,
    pet.isTransferable,
  ]
}

it("projects pet metadata into input shape and discovers stale IDs only in bounded pages", async () => {
  const adapter = adapterFor("base-pets")
  const exact = new Map(allBasePets.map((pet) => [pet.baseId, pet]))
  const [missing, edited, blockedFirst, blockedSecond] = allBasePets
  const staleId = 1023
  const distantId = 2 ** 24 - 1
  assert.ok(!exact.has(staleId))

  function petFixture(records: Map<number, BasePet>) {
    return fixture("petNFT", petInterface, (method, [start, end]) => {
      if (method === "getBasePetIds") return [...records.keys()].filter((id) => id >= start && id < end)
      assert.equal(method, "getBasePetMetadata")
      assert.ok(records.has(start), `Unexpected pet metadata read: ${start}`)
      return petMetadata(records.get(start)!)
    })
  }

  const aligned = await adapter.read(petFixture(exact).ctx)
  assert.equal(Object.keys(aligned.desired).length, allBasePets.length)
  assert.deepEqual(aligned.current, aligned.desired)
  const records = new Map(exact)
  records.delete(missing.baseId)
  records.set(edited.baseId, {...edited, isTransferable: !edited.isTransferable})
  records.set(blockedFirst.baseId, {
    ...blockedFirst,
    skillEnhancements: [Skill.DEFENCE, blockedFirst.skillEnhancements[1]],
  })
  records.set(blockedSecond.baseId, {
    ...blockedSecond,
    skillEnhancements: [blockedSecond.skillEnhancements[0], Skill.DEFENCE],
  })
  records.set(staleId, {...edited, baseId: staleId})
  records.set(distantId, {...edited, baseId: distantId})
  const {ctx, calls} = petFixture(records)
  const {desired, current} = await adapter.read(ctx)
  assert.deepEqual(
    calls.filter(({method}) => method === "getBasePetIds").map(({args}) => args),
    [
      [0, 1024],
      [1024, 2048],
      [2048, 3072],
    ]
  )
  assert.equal(current[missing.baseId], undefined)
  assert.equal(current[distantId], undefined)
  assert.ok(current[staleId])
  assert.equal(desired[staleId], undefined)
  assertCall(adapter, ctx, petInterface, change(missing.baseId, null, desired[missing.baseId]), "addBasePets", [
    [missing],
  ])
  assertCall(
    adapter,
    ctx,
    petInterface,
    change(edited.baseId, current[edited.baseId], desired[edited.baseId]),
    "editBasePets",
    [[edited]]
  )
  for (const {baseId} of [blockedFirst, blockedSecond]) {
    assert.match(
      String(adapter.mutation(change(baseId, current[baseId], desired[baseId]), ctx)),
      /enhancement skills cannot be changed/
    )
  }
  assert.match(String(adapter.mutation(change(staleId, current[staleId], null), ctx)), /no API to remove/)
})

it("targets the fresh-deploy Bazaar and never replaces an existing nonzero tick", async () => {
  const adapter = adapterFor("orderbook-token-constraints")
  assert.equal(adapter.contract, "bazaar")
  assert.notEqual(deployment.contracts.bazaar.address, deployment.contracts.orderbookV2.address)
  const [missing, edited, blocked, disabled, unchanged] = allOrderBookTokenIdInfos
  const records = new Map(allOrderBookTokenIdInfos.map((info) => [info.tokenId, info]))
  records.delete(missing.tokenId)
  records.set(edited.tokenId, {...edited, minQuantity: (BigInt(edited.minQuantity) + 1n).toString()})
  records.set(blocked.tokenId, {...blocked, tick: (BigInt(blocked.tick) + 1n).toString()})
  records.set(disabled.tokenId, {...disabled, tick: "0"})
  const {ctx, calls} = fixture("bazaar", bookInterface, (method, [id]) => {
    assert.equal(method, "getTokenIdInfo")
    return records.get(id) ?? [0, 0]
  })
  const {desired, current} = await adapter.read(ctx)
  assert.deepEqual(
    calls.map(({args}) => args[0]),
    allOrderBookTokenIdInfos.map(({tokenId}) => tokenId)
  )
  assert.equal(current[unchanged.tokenId], desired[unchanged.tokenId])
  assert.equal(current[missing.tokenId], undefined)
  assert.ok(current[disabled.tokenId], "A zero tick can still have a stored minimum quantity")
  for (const info of [missing, edited, disabled]) {
    const id = info.tokenId
    assertCall(adapter, ctx, bookInterface, change(id, current[id] ?? null, desired[id]), "setTokenIdInfos", [
      [id],
      [info],
    ])
  }
  const id = blocked.tokenId
  assert.match(
    String(adapter.mutation(change(id, current[id], desired[id]), ctx)),
    /nonzero orderbook tick cannot be changed/
  )
  assert.match(String(adapter.mutation(change(id, current[id], null), ctx)), /disable order placement/)
})
