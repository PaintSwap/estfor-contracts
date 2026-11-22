import assert from "node:assert/strict"
import {it} from "node:test"
import {Interface} from "ethers"
import {allClanTiers, allClanTiersBeta} from "./data/clans"
import {allBaseRaidIds, allBaseRaids, raidCombatActionIds} from "./data/raids"
import {allBattleSkills, allMinimumMMRs, allTerritories} from "./data/territories"
import {loadDeploymentRegistry} from "./deploymentRegistry"
import adapterModule = require("./gameDataAdapter")
import type {GameDataAdapter, GameDataContext, GameDataSnapshot} from "./gameDataAdapter"
import {clanAdapters} from "./gameDataClan"
import {buildGameDataPlan, DEFAULT_GAME_DATA_LIMITS, verifyGameData} from "./gameDataReconciliation"

function adapter(domain: string): GameDataAdapter {
  const result = clanAdapters.find((candidate) => candidate.domain === domain)
  assert.ok(result, domain)
  return result
}

function context(
  read: GameDataContext["read"],
  profile = "live",
  scan: GameDataContext["scan"] = async () => assert.fail("Unexpected scan")
): GameDataContext {
  return {
    deployment: loadDeploymentRegistry(`sonic-${profile}`),
    read,
    scan,
    map: (values, fn) => Promise.all(values.map(fn)),
  }
}

function mutation(adapter: GameDataAdapter, ctx: GameDataContext, snapshot: GameDataSnapshot, key: string) {
  const before = snapshot.current[key] ?? null
  const after = snapshot.desired[key] ?? null
  assert.notEqual(before, after, `Expected drift for ${key}`)
  return adapter.mutation(
    {key, action: before === null ? "add" : after === null ? "remove" : "update", before, after},
    ctx
  )
}

function output(abi: Interface, method: string, value: unknown) {
  // The shared reader unwraps single-output functions. The output itself can still be an ethers Result.
  return abi.decodeFunctionResult(method, abi.encodeFunctionResult(method, [value]))[0]
}

const tiers = new Interface([
  "function getTierIds() view returns (uint8[])",
  "function getTier(uint256) view returns ((uint8 id,uint16 maxMemberCapacity,uint16 maxBankCapacity,uint24 maxImageId,uint40 minimumAge,uint80 price))",
  "function addTiers((uint8,uint16,uint16,uint24,uint40,uint80)[])",
  "function editTiers((uint8,uint16,uint16,uint24,uint40,uint80)[])",
])

it("reads all clan tier IDs, uses the registry profile, and plans add/edit but not removal", async () => {
  const subject = adapter("clan-tiers")
  const tierRows = new Map([
    [1, allClanTiers[0]],
    [3, allClanTiersBeta[2]],
    [4, {...allClanTiers[2], id: 4}],
  ])
  const reader: GameDataContext["read"] = async (contract, method, args) => {
    assert.equal(contract, "clans")
    if (method === "getTierIds") return output(tiers, method, [...tierRows.keys()])
    assert.equal(method, "getTier")
    return output(tiers, method, tierRows.get(Number(args![0])))
  }
  const live = await subject.read(context(reader))
  assert.equal(live.current["1"], live.desired["1"])
  const betaCtx = context(reader, "beta")
  const beta = await subject.read(betaCtx)
  assert.equal(beta.current["3"], beta.desired["3"])
  for (const [key, method] of [
    ["1", "editTiers"],
    ["2", "addTiers"],
  ] as const) {
    const call = mutation(subject, betaCtx, beta, key)
    assert.ok(typeof call !== "string")
    assert.equal(call.method, method)
    const [[tier]] = tiers.decodeFunctionData(method, tiers.encodeFunctionData(method, call.args))
    assert.equal(tier[0], BigInt(key))
    assert.equal(tier[4], BigInt(allClanTiersBeta[Number(key) - 1].minimumAge))
    assert.equal(tier[5], allClanTiersBeta[Number(key) - 1].price)
  }
  assert.match(String(mutation(subject, betaCtx, beta, "4")), /no removal API/)
})

const territoryAbi = new Interface([
  "function getTerrorities() view returns ((uint16,uint16,uint40,uint88,uint40,uint16)[])",
  "function getTotalEmissionPercentage() view returns (uint16)",
  "function setTerritoryEmissions((uint16,uint16)[])",
  "function setMinimumMMRs(uint256[],uint16[])",
])

const territoryRows = allTerritories.map(({territoryId, percentageEmissions}, i) => [
  territoryId,
  percentageEmissions,
  BigInt(i + 100),
  10n ** 24n,
  1_700_000_000n,
  allMinimumMMRs[i],
])

function territoryContext(rows: readonly (readonly (number | bigint)[])[], total?: number) {
  return context(async (contract, method) => {
    assert.equal(contract, "territories")
    if (method === "getTerrorities") return output(territoryAbi, method, rows)
    assert.equal(method, "getTotalEmissionPercentage")
    return output(territoryAbi, method, total ?? rows.reduce((sum, row) => sum + Number(row[1]), 0))
  })
}

it("ignores territory runtime fields and sets only minimum MMRs on existing territories", async () => {
  const emissions = adapter("territories")
  const mmrs = adapter("territory-minimum-mmrs")
  const rows = territoryRows.map((row) => [...row])
  rows[0][5] = 123
  const ctx = territoryContext(rows)
  const allocation = await emissions.read(ctx)
  assert.deepEqual(allocation.current, allocation.desired)
  const snapshot = await mmrs.read(ctx)
  assert.deepEqual(
    Object.keys(snapshot.current).filter((id) => snapshot.current[id] !== snapshot.desired[id]),
    ["1"]
  )
  const call = mutation(mmrs, ctx, snapshot, "1")
  assert.deepEqual(call, {method: "setMinimumMMRs", args: [[1n], [BigInt(allMinimumMMRs[0])]]})
  rows[0][5] = allMinimumMMRs[0]
  const after = await mmrs.read(ctx)
  assert.deepEqual(after.current, after.desired)
})

it("plans territory edits and appends before MMRs and verifies all postconditions", async (t) => {
  t.mock.method(adapterModule, "gameDataInterface", () => territoryAbi)
  const selected = clanAdapters.filter(({domain}) => ["territories", "territory-minimum-mmrs"].includes(domain))
  const rows = territoryRows.slice(0, 9).map((row) => [...row])
  rows[0][1] = 80
  const ctx = territoryContext(rows)
  const plan = await buildGameDataPlan(ctx, false, DEFAULT_GAME_DATA_LIMITS, undefined, selected)
  assert.deepEqual(plan.blockedReasons, [])
  const [allocation, ...mmrs] = plan.operations.map(({data}) => territoryAbi.parseTransaction({data})!)
  assert.equal(allocation.name, "setTerritoryEmissions")
  assert.equal(mmrs.length, allTerritories.length - 9) // Includes appended IDs whose MMR defaults to zero.
  const firstRuntime = rows[0].slice(2)
  for (const [id, emissions] of allocation.args[0]) {
    const row = rows[Number(id) - 1]
    if (row) row[1] = emissions
    else rows.push([id, emissions, 0n, 0n, 0n, 0n])
  }
  assert.deepEqual(rows[0].slice(2), firstRuntime)
  await assert.rejects(verifyGameData(ctx, plan), /territory-minimum-mmrs\/10/)
  for (const mmr of mmrs) {
    assert.equal(mmr.name, "setMinimumMMRs")
    const [[id], [minimum]] = mmr.args
    rows[Number(id) - 1][5] = minimum
  }
  assert.equal(await verifyGameData(ctx, plan), plan.operations.length)
  const aligned = await buildGameDataPlan(ctx, false, DEFAULT_GAME_DATA_LIMITS, undefined, selected)
  assert.deepEqual(aligned.operations, [])
})

it("blocks territory deletion and hole reuse but repairs a truncated total", async () => {
  const subject = adapter("territories")
  for (const [ctx, reason] of [
    [territoryContext([...territoryRows, [26, 5, 32, 27, 16, 0]]), /erase runtime state/],
    [territoryContext([[0, 0, 0, 0, 0, 0], ...territoryRows.slice(1)]), /cannot be recreated/],
  ] as const) {
    assert.match(String(mutation(subject, ctx, await subject.read(ctx), "emissions")), reason)
  }
  const ctx = territoryContext(territoryRows, 232)
  const repair = mutation(subject, ctx, await subject.read(ctx), "emissions")
  assert.ok(typeof repair !== "string")
  assert.equal(repair.method, "setTerritoryEmissions")
  assert.deepEqual(repair.args, [
    allTerritories.map(({territoryId, percentageEmissions}) => [BigInt(territoryId), BigInt(percentageEmissions)]),
  ])
})

const raidAbi = new Interface([
  "function getBaseRaid(uint256) view returns ((uint8,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,uint16[16],uint32[16],uint16[16]))",
  "function configureBaseRaids((uint8,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,int16,uint16[16],uint32[16],uint16[16])[])",
  "function retireBaseRaids(uint16,uint16)",
  "function getMaxBaseRaidId() view returns (uint16)",
  "function getCombatActionIds() view returns (uint16[])",
])

it("configures base raid additions and edits, and requires removal opt-in for tail retirement", async (t) => {
  t.mock.method(adapterModule, "gameDataInterface", () => raidAbi)
  const subject = adapter("base-raids")
  const [id] = allBaseRaidIds
  const {tier, ...statsAndLoot} = allBaseRaids[0]
  const template = [tier, ...Object.values(statsAndLoot)]
  const altered = [...template]
  altered[9] = -10
  let max = 0
  const stored = new Map([
    [id, altered],
    [2, template],
    [65535, template],
  ])
  const ctx = context(
    async (contract, method, args) => {
      assert.equal(contract, "raids")
      if (method === "getMaxBaseRaidId") return output(raidAbi, method, max)
      assert.equal(method, "getBaseRaid")
      assert.ok(Number(args![0]) <= max, "Inactive templates are outside the reconciliation scope")
      return output(raidAbi, method, stored.get(Number(args![0])))
    },
    "live",
    async (...args) => {
      assert.deepEqual(args, ["raids", "getBaseRaidIds", [], max + 1])
      return [...stored.keys()].filter((id) => id <= max)
    }
  )
  const add = mutation(subject, ctx, await subject.read(ctx), "templates")
  assert.ok(typeof add !== "string")
  assert.equal(add.method, "configureBaseRaids")

  max = 2
  const blocked = await buildGameDataPlan(ctx, false, DEFAULT_GAME_DATA_LIMITS, undefined, [subject])
  assert.match(blocked.blockedReasons.join("\n"), /require --allow-removals/)
  const limits = {...DEFAULT_GAME_DATA_LIMITS, allowRemovals: true}
  const plan = await buildGameDataPlan(ctx, false, limits, undefined, [subject])
  assert.deepEqual(plan.blockedReasons, [])
  assert.deepEqual(
    plan.operations.map(({resource, action}) => [resource, action]),
    [
      ["templates", "update"],
      ["unwanted-tail", "remove"],
    ]
  )
  const [configure, retire] = plan.operations.map(({data}) => raidAbi.parseTransaction({data})!)
  assert.equal(configure.name, "configureBaseRaids")
  assert.deepEqual(configure.args[0][0].toArray(true), output(raidAbi, "getBaseRaid", template).toArray(true))
  assert.equal(retire.name, "retireBaseRaids")
  assert.deepEqual(retire.args.toArray(), [2n, 1n])
  stored.set(id, template)
  max = 1
  assert.equal(await verifyGameData(ctx, plan), 2)
  assert.equal(stored.get(2), template)
  const aligned = await buildGameDataPlan(ctx, false, limits, undefined, [subject])
  assert.deepEqual(aligned.operations, [])
})

it("replaces the complete ordered raid combat pool", async () => {
  const subject = adapter("raid-combat-actions")
  const ctx = context(async (contract, method) => {
    assert.equal(contract, "raids")
    assert.equal(method, "getCombatActionIds")
    return output(raidAbi, method, [...raidCombatActionIds].reverse())
  })
  assert.deepEqual(mutation(subject, ctx, await subject.read(ctx), "combatActionIds"), {
    method: "setCombatActions",
    args: [raidCombatActionIds.map(BigInt)],
  })
})

const skillAbi = new Interface([
  "function getComparableSkills() view returns (uint8[])",
  "function getNumSkillsToCompare() view returns (uint8)",
  "function replaceComparableSkills(uint8[])",
  "function replaceComparableSkills(uint8[],uint8)",
])

function skillContext(contractName: string, skills: readonly number[], count?: number) {
  return context(async (contract, method) => {
    assert.equal(contract, contractName)
    if (method === "getComparableSkills") return output(skillAbi, method, skills)
    assert.equal(method, "getNumSkillsToCompare")
    assert.notEqual(count, undefined)
    return output(skillAbi, method, count)
  })
}

for (const [domain, contract] of [
  ["territory-battle-skills", "territories"],
  ["locked-vault-battle-skills", "lockedBankVaults"],
]) {
  it(`${domain} replaces the complete list and removes stale or duplicate skills`, async () => {
    const subject = adapter(domain)
    const signature = "replaceComparableSkills(uint8[])"
    for (const skills of [[], [...allBattleSkills].reverse(), [...allBattleSkills, allBattleSkills[0], 39]]) {
      const ctx = skillContext(contract, skills)
      const snapshot = await subject.read(ctx)
      const call = mutation(subject, ctx, snapshot, "skills")
      assert.ok(typeof call !== "string")
      assert.equal(call.method, "replaceComparableSkills")
      const [replacement] = skillAbi.decodeFunctionData(signature, skillAbi.encodeFunctionData(signature, call.args))
      assert.deepEqual(replacement.toArray(), allBattleSkills.map(BigInt))
      const aligned = await subject.read(skillContext(contract, replacement.map(Number)))
      assert.deepEqual(aligned.current, aligned.desired)
      assert.match(String(mutation(subject, ctx, {...snapshot, desired: {}}, "skills")), /cannot be cleared/)
    }
  })
}

it("PVP replaces skills and comparison count even for count-only drift", async () => {
  const subject = adapter("pvp-battle-skills")
  const signature = "replaceComparableSkills(uint8[],uint8)"
  for (const skills of [allBattleSkills, [...allBattleSkills].reverse(), [...allBattleSkills, 39]]) {
    const ctx = skillContext("pvpBattleground", skills, 4)
    const call = mutation(subject, ctx, await subject.read(ctx), "skills")
    assert.ok(typeof call !== "string")
    assert.equal(call.method, "replaceComparableSkills")
    const [replacement, count] = skillAbi.decodeFunctionData(
      signature,
      skillAbi.encodeFunctionData(signature, call.args)
    )
    assert.deepEqual(replacement.toArray(), allBattleSkills.map(BigInt))
    assert.equal(count, 8n)
  }
})

it("PVP has no skill drift for the fresh initializer list and default comparison count", async () => {
  const subject = adapter("pvp-battle-skills")
  const aligned = await subject.read(skillContext("pvpBattleground", allBattleSkills, 8))
  assert.deepEqual(aligned.current, aligned.desired)
})
