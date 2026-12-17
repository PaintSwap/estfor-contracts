// Run against a freshly seeded local beta deployment and its Foundry build:
// timeout 240s node -r ts-node/register/transpile-only scripts/gameDataSeedSmoke.ts <loopback RPC> <deployment JSON> <seed manifest>
import assert from "node:assert/strict"
import {readFileSync} from "node:fs"
import {AbiCoder, FetchRequest, JsonRpcProvider, getAddress} from "ethers"
import {compareRuntimeBytecode, loadArtifactFingerprint} from "./deploymentArtifacts"
import {CONTRACT_NAMES, EXTERNAL_NAMES, type ContractName, type DeploymentRegistry} from "./deploymentRegistry"
import {EIP1967_IMPLEMENTATION_SLOT, addressFromStorage} from "./deploymentSlots"
import {actionAdapters} from "./gameDataActions"
import {gameDataContext, gameDataInterface, type GameDataSnapshot} from "./gameDataAdapter"
import {clanAdapters} from "./gameDataClan"
import {itemAdapters} from "./gameDataItems"
import {playerAdapters} from "./gameDataPlayer"

const adapters = [...itemAdapters, ...playerAdapters, ...clanAdapters, ...actionAdapters]
const seedCategories: Record<string, string> = {
  items: "items",
  quests: "quests",
  cosmetics: "cosmetics",
  avatars: "avatars",
  "xp-threshold-rewards": "xpThresholdRewards",
  "full-attire-bonuses": "fullAttireBonuses",
  "orderbook-token-constraints": "orderbook",
  "base-pets": "basePets",
  "clan-tiers": "clanTiers",
  "territory-minimum-mmrs": "territories",

  "world-actions": "actions",
  "world-action-choices": "actionChoices",
  "instant-actions": "instantActions",
  "passive-actions": "passiveActions",
  "instant-vrf-actions": "instantVRFActions",
}

function checkBaseRaidTemplates(snapshot: GameDataSnapshot, expected: number) {
  assert(Number.isSafeInteger(expected) && expected > 0, "base-raids: missing seed template count")
  const raidType = gameDataInterface("raids").getFunction("getBaseRaid")!.outputs[0].format("sighash")
  const indexType = `tuple(uint16,tuple(uint16,${raidType})[])`
  for (const [side, records] of Object.entries(snapshot)) {
    assert(records.templates, `base-raids: ${side} snapshot is missing the templates record`)
    const [[maxId, templates]] = AbiCoder.defaultAbiCoder().decode([indexType], records.templates)
    assert.equal(templates.length, expected, `base-raids: ${side} template count does not match the seed`)
    assert.equal(maxId, BigInt(expected), `base-raids: ${side} maximum active ID does not match the seed`)
  }
  console.log(`base-raids: verified ${expected} current and ${expected} desired templates inside the grouped records`)
}

async function main() {
  const [rpc, deploymentPath, manifestPath] = process.argv.slice(2)
  assert(
    rpc && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/?$/.test(rpc) && deploymentPath && manifestPath,
    "Expected a loopback RPC URL, the local Foundry deployment JSON, and the seed manifest"
  )
  const addresses = JSON.parse(readFileSync(deploymentPath, "utf8"))
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
  assert.equal(addresses.chainId, 31337)
  assert.equal(addresses.isBeta, true)
  assert.deepEqual(manifest.configuration, {isBeta: true, addTestData: false})
  const addressKey = (name: ContractName) => (name === "orderbookV2" ? "orderBook" : name)

  const request = new FetchRequest(rpc)
  request.timeout = 20_000
  const getUrl = request.getUrlFunc
  request.getUrlFunc = (outgoing, signal) => {
    assert.equal(outgoing.url, request.url, "The smoke reader must not follow redirects")
    return getUrl(outgoing, signal)
  }
  const provider = new JsonRpcProvider(request)
  try {
    assert.equal((await provider.getNetwork()).chainId, 31337n)
    const [genesis, block] = await Promise.all([provider.getBlock(0), provider.getBlock("latest")])
    assert(genesis?.hash && block?.hash && block.number > 0, "Expected a seeded local chain")
    const deployment: DeploymentRegistry = {
      schemaVersion: 3,
      deploymentId: "local-beta-seed-smoke",
      chainId: 31337,
      deploymentBlock: block.number,
      networkFingerprint: {genesisHash: genesis.hash},
      profile: "beta",
      authority: {type: "safe", address: getAddress(addresses.owner)},
      // The local output does not contain release-only contracts. Do not borrow their network addresses.
      contracts: Object.fromEntries(
        CONTRACT_NAMES.filter((name) => addresses[addressKey(name)]).map((name) => [
          name,
          {
            address: getAddress(addresses[addressKey(name)]),
            kind: addresses[`${addressKey(name)}Implementation`]
              ? "uups"
              : name.endsWith("Library")
              ? "library"
              : "implementation",
            nextAddress: null,
            reinitializer: null,
          },
        ])
      ) as DeploymentRegistry["contracts"],
      externals: Object.fromEntries(
        EXTERNAL_NAMES.map((name) => [name, getAddress(addresses[name])])
      ) as DeploymentRegistry["externals"],
      subsidySigners: [],
    }
    console.log(`Beta seed at block ${block.number} (${block.hash})`)
    const readerContracts = new Set([
      ...adapters.map(({contract}) => contract),
      "genericInstantVRFActionStrategy" as const,
      "eggInstantVRFActionStrategy" as const,
    ])
    let failures = 0
    for (const name of readerContracts) {
      try {
        const proxy = deployment.contracts[name].address
        const implementation = addressFromStorage(
          await provider.getStorage(proxy, EIP1967_IMPLEMENTATION_SLOT, block.number)
        )
        const recorded =
          name === "clans" ? addresses.clansImplementationV2 : addresses[`${addressKey(name)}Implementation`]
        assert.equal(implementation, getAddress(recorded))
        const code = await provider.getCode(implementation, block.number)
        const match = compareRuntimeBytecode(code, implementation, loadArtifactFingerprint(name), deployment)
        assert.equal(match.classification, "exact-match", match.reason)
      } catch (error) {
        failures++
        console.error(`${name}: cannot verify the getter ABI against the deployed implementation`, error)
      }
    }
    console.log(
      `Verified ${readerContracts.size - failures}/${
        readerContracts.size
      } reader implementations against their ABI artifacts`
    )

    const ctx = gameDataContext(provider, deployment, block.number)
    for (const adapter of adapters) {
      const {domain} = adapter
      try {
        const {current, desired} = await adapter.read(ctx)
        const currentKeys = Object.keys(current)
        const desiredKeys = Object.keys(desired)
        const differentKeys = [...new Set([...currentKeys, ...desiredKeys])].filter(
          (key) => current[key] !== desired[key]
        )
        console.log(
          `${domain}: ${currentKeys.length} current, ${desiredKeys.length} desired, ${differentKeys.length} differences`
        )
        for (const key of differentKeys) {
          console.log(JSON.stringify({domain, key, current: current[key] ?? null, desired: desired[key] ?? null}))
        }
        if (differentKeys.length) failures++
        if (domain === "base-raids") {
          checkBaseRaidTemplates({current, desired}, manifest.entries.baseRaids)
          continue
        }
        const category = seedCategories[domain]
        const expected = category
          ? manifest.entries[category]
          : domain === "daily-and-weekly-rewards"
          ? manifest.calls.dailyRewards + manifest.calls.weeklyRewards
          : 1
        assert(Number.isSafeInteger(expected) && expected > 0, `${domain}: missing seed count`)
        assert.equal(currentKeys.length, expected, `${domain}: current record count does not match the seed`)
        assert.equal(desiredKeys.length, expected, `${domain}: desired record count does not match the seed`)
      } catch (error) {
        failures++
        console.error(`${domain}: smoke check failed`, error)
      }
    }
    if (failures) process.exitCode = 1
  } finally {
    provider.destroy()
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
