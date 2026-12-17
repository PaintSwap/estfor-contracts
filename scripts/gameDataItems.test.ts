import assert from "node:assert/strict"
import {describe, it} from "node:test"
import {BoostType, EquipPosition} from "@paintswap/estfor-definitions/types"
import {Interface} from "ethers"
import cosmeticsAbi from "../data/abi/Cosmetics.json"
import itemNftAbi from "../data/abi/ItemNFT.json"
import questsAbi from "../data/abi/Quests.json"
import {cosmeticInfos, cosmeticTokenIds} from "./data/cosmetics"
import {allItems} from "./data/items"
import {allQuests, allQuestsMinRequirements} from "./data/quests"
import {loadDeploymentRegistry} from "./deploymentRegistry"
import type {GameDataAdapter, GameDataChange, GameDataContext} from "./gameDataAdapter"
import {itemAdapters} from "./gameDataItems"

const itemAbi = new Interface([
  ...itemNftAbi,
  ...itemNftAbi.filter(({name}) => name === "editItems").map((entry) => ({...entry, name: "replaceItems"})),
  "function getTokenURI(uint16) view returns (string)",
])
const questAbi = new Interface([
  ...questsAbi,
  "function getMinimumRequirements(uint256) view returns ((uint8 skill, uint64 xp)[3])",
])
const cosmeticAbi = new Interface([
  ...cosmeticsAbi,
  "function getCosmetic(uint16) view returns ((uint8 cosmeticPosition, uint16 itemTokenId, uint24 avatarId))",
])
const deployment = loadDeploymentRegistry("sonic-live")

function adapterFor(domain: string): GameDataAdapter {
  const adapter = itemAdapters.find((entry) => entry.domain === domain)
  assert.ok(adapter, `Missing ${domain} adapter`)
  return adapter
}

function fixture(
  contract: GameDataAdapter["contract"],
  scanner: string,
  abi: Interface,
  records: ReadonlyMap<number, Record<string, unknown>>
): GameDataContext {
  return {
    deployment,
    async scan(name, method, prefix, end) {
      assert.equal(name, contract)
      assert.equal(method, scanner)
      assert.deepEqual(prefix, [])
      assert.equal(end, 65536)
      return [...records.keys()]
    },
    async read(name, method, args) {
      assert.equal(name, contract)
      assert.equal(args?.length, 1)
      if (method === "getItems") {
        const items = (args![0] as number[]).map((id) => records.get(id)!.getItem)
        return abi.decodeFunctionResult(method, abi.encodeFunctionResult(method, [items]))[0]
      }
      const record = records.get(Number(args![0]))
      assert.ok(record && Object.prototype.hasOwnProperty.call(record, method), `Unexpected ${method}(${args})`)
      return abi.decodeFunctionResult(method, abi.encodeFunctionResult(method, [record[method]]))[0]
    },
    map: (values, fn) => Promise.all(values.map(fn)),
  }
}

function change(key: number, before: string | null, after: string | null): GameDataChange {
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
  assert.notEqual(typeof call, "string", String(call))
  if (typeof call === "string") return assert.fail(call)
  assert.equal(call.method, method)
  assert.equal(abi.encodeFunctionData(call.method, call.args), abi.encodeFunctionData(method, args))
}

type SeedItem = (typeof allItems)[number]
function itemRecord(item: SeedItem, fields: object = {}, metadataURI = item.metadataURI) {
  return {
    getItem: {
      ...item,
      ...item.combatStats,
      packedData: item.isFullModeOnly ? (item.isAvailable ? "0xc1" : "0x81") : item.isAvailable ? "0x41" : "0x01",
      boostValue: item.boostType === BoostType.NONE ? 0 : item.boostValue,
      boostDuration: item.boostType === BoostType.NONE ? 0 : item.boostDuration,
      ...fields,
    },
    getTokenURI: metadataURI,
  }
}

function questRecord(index: number, fields: object = {}, requirements: unknown = allQuestsMinRequirements[index]) {
  const quest = allQuests[index]
  return {
    // Noncanonical reserved data and low packed bits do not enter the comparison.
    allFixedQuests: {...quest, reserved: 123, packedData: quest.isFullModeOnly ? "0x9f" : "0x1f", ...fields},
    getMinimumRequirements: requirements,
  }
}

const staleId = 65535

describe("canonical item definitions", () => {
  const adapter = adapterFor("items")
  const context = (records: ReadonlyMap<number, Record<string, unknown>>) =>
    fixture("itemNFT", "getItemTokenIds", itemAbi, records)

  it("rejects a short definition batch instead of pairing items with the wrong URIs", async () => {
    const ctx = context(new Map(allItems.slice(0, 2).map((item) => [item.tokenId, itemRecord(item)])))
    const {read} = ctx
    ctx.read = async (name, method, args) =>
      method === "getItems" ? [itemRecord(allItems[1]).getItem] : read(name, method, args)
    await assert.rejects(adapter.read(ctx), /getItems returned 1 items for 2 IDs/)
  })

  it("matches all fresh definitions against unwrapped item structs and raw URIs", async () => {
    const {desired, current} = await adapter.read(
      context(new Map(allItems.map((item) => [item.tokenId, itemRecord(item)])))
    )
    assert.equal(Object.keys(desired).length, allItems.length)
    assert.deepEqual(current, desired)
    const first = JSON.parse(current[allItems[0].tokenId])
    assert.equal(first.combatStats.magicDefence, -2)
    assert.equal(first.metadataURI, allItems[0].metadataURI)
    for (const field of [
      "name",
      "isCollectionItem",
      "isQuestItem",
      "packedData",
      "totalSupply",
      "timestampFirstMint",
    ]) {
      assert.ok(!(field in first), `Unexpected snapshot field: ${field}`)
    }
  })

  it("plans additions and safe edits, and reports stale items without deleting active-use definitions", async () => {
    const item = allItems.find((entry) => entry.equipPosition === EquipPosition.RIGHT_HAND)!
    const missing = allItems[0]
    const ctx = context(
      new Map([
        [item.tokenId, itemRecord(item, {equipPosition: EquipPosition.BOTH_HANDS}, "old.json")],
        [staleId, itemRecord(item)],
      ])
    )
    const {desired, current} = await adapter.read(ctx)
    assert.equal(desired[staleId], undefined)
    assert.equal(current[missing.tokenId], undefined)
    assert.notEqual(current[item.tokenId], desired[item.tokenId])
    assertCall(adapter, ctx, itemAbi, change(missing.tokenId, null, desired[missing.tokenId]), "addItems", [[missing]])
    assertCall(
      adapter,
      ctx,
      itemAbi,
      change(item.tokenId, current[item.tokenId], desired[item.tokenId]),
      "replaceItems",
      [[item]]
    )
    assert.match(String(adapter.mutation(change(staleId, current[staleId], null), ctx)), /queued actions/)
  })

  it("uses replacement to clear stored healing and boost settings", async () => {
    const item = allItems[0]
    assert.equal(item.healthRestored, 0)
    assert.equal(item.boostType, BoostType.NONE)
    const stale = itemRecord(item, {healthRestored: 3, boostType: BoostType.ANY_XP, boostValue: 15, boostDuration: 8})
    const ctx = context(new Map([[item.tokenId, stale]]))
    const {desired, current} = await adapter.read(ctx)
    assert.notEqual(current[item.tokenId], desired[item.tokenId])
    assertCall(
      adapter,
      ctx,
      itemAbi,
      change(item.tokenId, current[item.tokenId], desired[item.tokenId]),
      "replaceItems",
      [[item]]
    )
  })

  it("plans replacements both to and from NONE", async () => {
    const unequipped = allItems.find((item) => item.equipPosition === EquipPosition.NONE)!
    const head = allItems.find((item) => item.equipPosition === EquipPosition.HEAD)!
    const ctx = context(
      new Map([
        [unequipped.tokenId, itemRecord(unequipped, {equipPosition: EquipPosition.HEAD})],
        [head.tokenId, itemRecord(head, {equipPosition: EquipPosition.NONE})],
      ])
    )
    const {desired, current} = await adapter.read(ctx)
    for (const item of [unequipped, head]) {
      const id = item.tokenId
      assertCall(adapter, ctx, itemAbi, change(id, current[id], desired[id]), "replaceItems", [[item]])
    }
  })

  it("still blocks incompatible equipment position changes", async () => {
    const item = allItems[0]
    const ctx = context(new Map([[item.tokenId, itemRecord(item, {equipPosition: EquipPosition.RIGHT_HAND})]]))
    const {desired, current} = await adapter.read(ctx)
    assert.match(
      String(adapter.mutation(change(item.tokenId, current[item.tokenId], desired[item.tokenId]), ctx)),
      /equipment position/
    )
  })
})

describe("canonical quest definitions", () => {
  const adapter = adapterFor("quests")
  const context = (records: ReadonlyMap<number, Record<string, unknown>>) =>
    fixture("quests", "getQuestIds", questAbi, records)

  it("matches all fresh definitions and their three minimum requirement slots", async () => {
    const {desired, current} = await adapter.read(
      context(new Map(allQuests.map((quest, index) => [quest.questId, questRecord(index)])))
    )
    assert.equal(Object.keys(desired).length, allQuests.length)
    assert.deepEqual(current, desired)
    const first = JSON.parse(current[allQuests[0].questId])
    assert.equal(first.minimumRequirements.length, 3)
    assert.equal(typeof first.minimumRequirements[0].xp, "string")
    for (const field of ["reserved", "worldLocation", "packedData"]) assert.ok(!(field in first))
  })

  it("preserves full uint64 XP precision and pairs quest inputs with their requirements in calldata", async () => {
    const index = allQuestsMinRequirements.findIndex((requirements) => requirements[0].skill !== 0)
    const quest = allQuests[index]
    const requirements = allQuestsMinRequirements[index]
    const xp = (1n << 64n) - 1n
    const ctx = context(
      new Map([
        [quest.questId, questRecord(index, {}, [{...requirements[0], xp}, requirements[1], requirements[2]])],
        [staleId, questRecord(0)],
      ])
    )
    const {desired, current} = await adapter.read(ctx)
    assert.equal(JSON.parse(current[quest.questId]).minimumRequirements[0].xp, String(xp))
    assert.notEqual(current[quest.questId], desired[quest.questId])
    assertCall(
      adapter,
      ctx,
      questAbi,
      change(quest.questId, current[quest.questId], desired[quest.questId]),
      "editQuests",
      [[quest], [requirements]]
    )
    assertCall(adapter, ctx, questAbi, change(staleId, current[staleId], null), "removeQuest", [staleId])
    const empty = context(new Map())
    assert.deepEqual((await adapter.read(empty)).current, {})
    assertCall(adapter, empty, questAbi, change(quest.questId, null, desired[quest.questId]), "addQuests", [
      [quest],
      [requirements],
    ])
  })

  it("passes all three zero requirements when adding or editing a quest with no requirements", async () => {
    const index = allQuestsMinRequirements.findIndex((requirements) => requirements.every(({skill}) => skill === 0))
    const quest = allQuests[index]
    const empty = context(new Map())
    const {desired: emptyDesired, current: emptyCurrent} = await adapter.read(empty)
    assert.equal(emptyCurrent[quest.questId], undefined)
    assertCall(adapter, empty, questAbi, change(quest.questId, null, emptyDesired[quest.questId]), "addQuests", [
      [quest],
      [allQuestsMinRequirements[index]],
    ])

    const stale = allQuestsMinRequirements.find((requirements) => requirements.some(({skill}) => skill !== 0))!
    const ctx = context(new Map([[quest.questId, questRecord(index, {}, stale)]]))
    const {desired, current} = await adapter.read(ctx)
    assert.notEqual(current[quest.questId], desired[quest.questId])
    assertCall(
      adapter,
      ctx,
      questAbi,
      change(quest.questId, current[quest.questId], desired[quest.questId]),
      "editQuests",
      [[quest], [allQuestsMinRequirements[index]]]
    )
  })

  it("blocks a change of full-mode status in either direction", async () => {
    for (const isFullModeOnly of [false, true]) {
      const index = allQuests.findIndex((quest) => quest.isFullModeOnly === isFullModeOnly)
      const id = allQuests[index].questId
      const ctx = context(new Map([[id, questRecord(index, {packedData: isFullModeOnly ? "0x00" : "0x80"})]]))
      const {desired, current} = await adapter.read(ctx)
      assert.notEqual(current[id], desired[id])
      assert.match(String(adapter.mutation(change(id, current[id], desired[id]), ctx)), /isFullModeOnly/)
    }
  })
})

describe("canonical cosmetic definitions", () => {
  const adapter = adapterFor("cosmetics")
  const context = (records: ReadonlyMap<number, Record<string, unknown>>) =>
    fixture("cosmetics", "getCosmeticItemTokenIds", cosmeticAbi, records)

  it("matches all fresh definitions without reading equipped player cosmetics", async () => {
    const {desired, current} = await adapter.read(
      context(new Map(cosmeticTokenIds.map((id, i) => [id, {getCosmetic: cosmeticInfos[i]}])))
    )
    assert.equal(Object.keys(desired).length, cosmeticTokenIds.length)
    assert.deepEqual(current, desired)
  })

  it("reconciles mapping entries with configuration-only setters and removals", async () => {
    const [first, second] = cosmeticTokenIds
    const ctx = context(
      new Map([
        [first, {getCosmetic: {...cosmeticInfos[0], avatarId: 1}}],
        [staleId, {getCosmetic: {...cosmeticInfos[0], itemTokenId: staleId}}],
      ])
    )
    const {desired, current} = await adapter.read(ctx)
    assert.notEqual(current[first], desired[first])
    assert.equal(current[second], undefined)
    assert.equal(desired[staleId], undefined)
    assertCall(adapter, ctx, cosmeticAbi, change(first, current[first], desired[first]), "setCosmetics", [
      [first],
      [cosmeticInfos[0]],
    ])
    assertCall(adapter, ctx, cosmeticAbi, change(second, null, desired[second]), "setCosmetics", [
      [second],
      [cosmeticInfos[1]],
    ])
    assertCall(adapter, ctx, cosmeticAbi, change(staleId, current[staleId], null), "removeCosmeticItems", [[staleId]])
  })
})
