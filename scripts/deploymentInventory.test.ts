import assert from "node:assert/strict"
import {describe, it} from "node:test"
import {ArtifactFingerprint, compareRuntimeBytecode, loadArtifactFingerprint} from "./deploymentArtifacts"
import {CONTRACT_NAMES, hashDeploymentRegistryIntent, loadDeploymentRegistry} from "./deploymentRegistry"
import type {DeploymentPlan} from "./deploymentInventory"
import {buildRemainderPlan, hashPlan, renderFindings, renderPlanMarkdown} from "./deploymentInventory"

function artifact(runtime: string, overrides: Partial<ArtifactFingerprint> = {}): ArtifactFingerprint {
  return {
    fullyQualifiedName: "contracts/Test.sol:Test",
    artifactHash: "0xartifact",
    buildInfoHash: "0xbuild",
    compilerVersion: "0.8.28",
    optimizer: {enabled: true, runs: 9_999_999},
    evmVersion: "cancun",
    viaIR: false,
    runtimeHash: "0xruntime",
    runtimeSize: (runtime.length - 2) / 2,
    linkReferences: [],
    immutableReferences: [],
    selfAddressReferences: [],
    metadataStart: null,
    runtime,
    ...overrides,
  }
}

describe("deployment inventory", function () {
  const deployment = loadDeploymentRegistry("sonic-live")
  const implementation = "0x1111111111111111111111111111111111111111"

  it("loads one current Foundry artifact for every tracked logical contract", function () {
    for (const name of CONTRACT_NAMES) {
      const fingerprint = loadArtifactFingerprint(name)
      assert.match(fingerprint.fullyQualifiedName, /^contracts\/.+:[A-Za-z0-9]+$/)
      assert.ok(fingerprint.runtimeSize > 0, name)
      assert.notEqual(fingerprint.buildInfoHash, null, name)
    }
  })

  it("detects the compiler-generated self-address in legacy-codegen library artifacts", function () {
    assert.deepEqual(loadArtifactFingerprint("itemNFTLibrary").selfAddressReferences, [{start: 1, length: 20}])
  })

  it("classifies exact, metadata, and executable differences separately", function () {
    const desired = artifact("0x0102a10001", {metadataStart: 2})
    assert.equal(
      compareRuntimeBytecode("0x0102a10001", implementation, desired, deployment).classification,
      "exact-match"
    )
    assert.equal(
      compareRuntimeBytecode("0x0102a20001", implementation, desired, deployment).classification,
      "build-metadata-drift"
    )
    assert.equal(
      compareRuntimeBytecode("0x0102a2000002", implementation, desired, deployment).classification,
      "build-metadata-drift"
    )
    assert.equal(
      compareRuntimeBytecode("0xff02a10001", implementation, desired, deployment).classification,
      "executable-drift"
    )
  })

  it("accepts a compiler-generated library self-address and rejects a different address", function () {
    const runtime = `0x73${"00".repeat(20)}3014`
    const libraryArtifact = {
      ...artifact(runtime),
      selfAddressReferences: [{start: 1, length: 20}],
    } as ArtifactFingerprint

    assert.equal(
      compareRuntimeBytecode(`0x73${implementation.slice(2)}3014`, implementation, libraryArtifact, deployment)
        .classification,
      "exact-match"
    )
    assert.equal(
      compareRuntimeBytecode(`0x73${"22".repeat(20)}3014`, implementation, libraryArtifact, deployment).classification,
      "immutable-drift"
    )
  })

  it("classifies linked library differences and unknown immutable values", function () {
    const library = deployment.contracts.estforLibrary.address.toLowerCase().slice(2)
    const linked = artifact(`0xaa${"00".repeat(20)}bb`, {
      linkReferences: [{library: "EstforLibrary", start: 1, length: 20}],
    })
    assert.equal(
      compareRuntimeBytecode(`0xaa${library}bb`, implementation, linked, deployment).classification,
      "exact-match"
    )
    assert.equal(
      compareRuntimeBytecode(`0xaa${"22".repeat(20)}bb`, implementation, linked, deployment).classification,
      "library-drift"
    )

    const immutable = artifact(`0xaa${"00".repeat(32)}bb`, {immutableReferences: [{start: 1, length: 32}]})
    const self = implementation.slice(2).padStart(64, "0")
    assert.equal(
      compareRuntimeBytecode(`0xaa${self}bb`, implementation, immutable, deployment).classification,
      "exact-match"
    )
    assert.equal(
      compareRuntimeBytecode(`0xaa${"22".repeat(32)}bb`, implementation, immutable, deployment).classification,
      "unknown"
    )
  })

  it("hashes object keys canonically", function () {
    const first = hashPlan({a: 1, b: {c: 2}} as never)
    const second = hashPlan({b: {c: 2}, a: 1} as never)
    assert.equal(first, second)
  })

  it("hashes registry intent independently from refreshed on-chain versions", function () {
    const changedState = structuredClone(deployment)
    changedState.contracts.clans.reinitializer!.onchainVersion++
    assert.equal(hashDeploymentRegistryIntent(changedState), hashDeploymentRegistryIntent(deployment))

    const changedIntent = structuredClone(deployment)
    changedIntent.contracts.clans.reinitializer!.targetVersion++
    assert.notEqual(hashDeploymentRegistryIntent(changedIntent), hashDeploymentRegistryIntent(deployment))
  })

  it("renders actionable findings grouped by severity", function () {
    assert.equal(
      renderFindings([
        {severity: "warning", code: "MANIFEST_GAP", subject: "players", message: "Add the implementation"},
        {severity: "error", code: "UPGRADE_BLOCKED", subject: "shop", message: "Add an upgrade reference"},
      ]),
      [
        "Errors:",
        "- UPGRADE_BLOCKED (shop): Add an upgrade reference",
        "Warnings:",
        "- MANIFEST_GAP (players): Add the implementation",
      ].join("\n")
    )
    assert.equal(renderFindings([]), "No findings.")
  })

  it("reports candidate and Safe gas separately without changing older review reports", function () {
    const plan = {
      deploymentId: "sonic-beta",
      chainId: 146,
      observationBlock: {number: 1, hash: "0xblock"},
      planHash: "0xplan",
      summary: {errors: 0, warnings: 0, implementationClassifications: {}},
      operations: [],
      findings: [],
      shop: {
        readStatus: "available",
        changes: {
          buyableItems: {add: [], update: [], remove: [], noOp: []},
          unsellableItems: {add: [], remove: [], noOp: []},
        },
        limits: {
          changedItems: 0,
          maxChangedItems: 100,
          removals: 0,
          maxRemovals: 10,
          aggregatePriceChange: "0",
          maxAggregatePriceChange: "100",
        },
      },
      upgrades: {candidates: []},
      contracts: [],
      externals: [],
      domains: [],
      simulation: {
        status: "passed",
        forkBlock: 1,
        candidateDeployments: [
          {contractName: "shop", address: "0xshop", transactionHash: "0xtx", estimatedGas: "100000"},
          {contractName: "players", address: "0xplayers", transactionHash: null, estimatedGas: "0"},
        ],
        calls: [{operationId: "upgrade", estimatedGas: "50000", transactionHash: "0xcall"}],
        postconditionsVerified: 2,
      },
    } as unknown as DeploymentPlan
    const report = renderPlanMarkdown(plan)
    assert.match(report, /Candidate deployment gas: 100000/)
    assert.match(report, /Safe target-call gas: 50000 \(excludes Safe execution overhead\)/)
    assert.match(report, /30% deployment gas allowance/)
    assert.match(report, /\| players \| 0 \|/)

    if (plan.simulation?.status !== "passed") throw new Error("Expected passed simulation")
    for (const candidate of plan.simulation.candidateDeployments) delete candidate.estimatedGas
    assert.doesNotMatch(renderPlanMarkdown(plan), /## Gas estimates/)
  })

  it("removes pending operations and candidates that only support them", function () {
    const operation = (id: string, contractName: "shop" | "players") => ({id, contractName})
    const candidate = (
      contractName: "shop" | "players" | "estforLibrary" | "playersLibrary",
      operationId: string | null,
      libraryDependencies: Array<"estforLibrary" | "playersLibrary"> = []
    ) => ({contractName, operationId, libraryDependencies})
    const plan = {
      operations: [operation("upgrade:shop", "shop"), operation("upgrade:players", "players"), {id: "shop:update"}],
      upgrades: {
        operations: [operation("upgrade:shop", "shop"), operation("upgrade:players", "players")],
        candidates: [
          candidate("shop", "upgrade:shop", ["estforLibrary"]),
          candidate("estforLibrary", null),
          candidate("players", "upgrade:players", ["playersLibrary"]),
          candidate("playersLibrary", null),
        ],
      },
      shop: {operations: [{id: "shop:update"}]},
      gameData: {
        operations: [
          {id: "data:pending", resource: "7"},
          {id: "data:remaining", resource: "8"},
        ],
        domains: [
          {
            domain: "avatars",
            operations: [
              {id: "data:pending", resource: "7"},
              {id: "data:remaining", resource: "8"},
            ],
          },
        ],
      },
      pendingOperationIds: [],
      pendingCandidates: [],
      simulation: {status: "passed"},
      planHash: "0xold",
    } as unknown as DeploymentPlan

    const remainder = buildRemainderPlan(plan, new Set(["upgrade:shop", "shop:update", "data:pending"]))

    assert.deepEqual(
      remainder.operations.map(({id}) => id),
      ["upgrade:players"]
    )
    assert.deepEqual(
      remainder.upgrades.candidates.map(({contractName}) => contractName),
      ["players", "playersLibrary"]
    )
    assert.deepEqual(remainder.shop.operations, [])
    assert.deepEqual(remainder.pendingOperationIds, ["data:pending", "shop:update", "upgrade:shop"])
    assert.deepEqual(remainder.gameData.domains[0].pendingKeys, ["7"])
    assert.deepEqual(
      remainder.gameData.operations.map((op) => op.id),
      ["data:remaining"]
    )
    assert.deepEqual(
      remainder.pendingCandidates.map(({contractName}) => contractName),
      ["shop", "estforLibrary"]
    )
    assert.equal(remainder.simulation, null)

    const nextRemainder = buildRemainderPlan(remainder, new Set(["upgrade:players"]))
    assert.deepEqual(nextRemainder.operations, [])
    assert.deepEqual(nextRemainder.pendingOperationIds, [
      "data:pending",
      "shop:update",
      "upgrade:players",
      "upgrade:shop",
    ])
    assert.deepEqual(nextRemainder.gameData.domains[0].pendingKeys, ["7"])
    assert.deepEqual(
      nextRemainder.pendingCandidates.map(({contractName}) => contractName),
      ["shop", "estforLibrary", "players", "playersLibrary"]
    )
  })
})
