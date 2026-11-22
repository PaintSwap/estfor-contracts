import assert from "node:assert/strict"
import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {describe, it, type TestContext} from "node:test"
import {getCreateAddress, keccak256, zeroPadValue, type JsonRpcProvider} from "ethers"
import {bridgeConstructorData, compareDeploymentRuntime} from "./bridgeIdentity"
import deploymentArtifacts = require("./deploymentArtifacts")
import {loadDeploymentRegistry} from "./deploymentRegistry"
import {buildUpgradePlan, type UpgradeInventoryInput} from "./upgradeReconciliation"

const deployment = loadDeploymentRegistry("sonic-live")
const endpoint = zeroPadValue("0x6f475642a6e85809b1c36fa62763669b1b48dd5b", 32)
const implementation = "0x1111111111111111111111111111111111111111"
const self = zeroPadValue(implementation, 32)
const wrongAddress = zeroPadValue("0x2222222222222222222222222222222222222222", 32)
const bridgeSource = "contracts/Bridge/Bridge.sol"
const endpointRanges = [
  {start: 1, length: 32},
  {start: 67, length: 32},
]
const selfRanges = [
  {start: 34, length: 32},
  {start: 100, length: 32},
]
const slots = [...endpointRanges, ...selfRanges].sort((a, b) => a.start - b.start)
const runtime = `0x${`7f${"00".repeat(32)}`.repeat(slots.length)}00a10001`

function setWord(code: string, offset: number, word: string): string {
  const start = 2 + offset * 2
  return `${code.slice(0, start)}${word.slice(2)}${code.slice(start + 64)}`
}

function fixture(
  t: TestContext,
  immutableReferences: Record<string, typeof slots> = {"5": endpointRanges, "6": selfRanges},
  writeBuildInfo = true
) {
  const out = mkdtempSync(join(tmpdir(), "bridge-identity-"))
  t.after(() => rmSync(out, {force: true, recursive: true}))
  mkdirSync(join(out, "build-info"))
  const contract = (id: number, name: string, variableId: number, variable: string) => ({
    ast: {
      nodes: [
        {
          id,
          name,
          nodeType: "ContractDefinition",
          nodes: [
            {
              id: variableId,
              name: variable,
              nodeType: "VariableDeclaration",
              stateVariable: true,
              mutability: "immutable",
            },
          ],
        },
      ],
    },
  })
  if (writeBuildInfo) {
    writeFileSync(
      join(out, "build-info", "build.json"),
      JSON.stringify({
        output: {
          contracts: {
            [bridgeSource]: {Bridge: {evm: {deployedBytecode: {object: runtime.slice(2), immutableReferences}}}},
          },
          sources: {
            [bridgeSource]: {
              ast: {
                nodes: [{id: 1, name: "Bridge", nodeType: "ContractDefinition", linearizedBaseContracts: [1, 2, 3]}],
              },
            },
            "node_modules/@layerzerolabs/oapp-evm-upgradeable/contracts/oapp/OAppCoreUpgradeable.sol": contract(
              2,
              "OAppCoreUpgradeable",
              5,
              "endpoint"
            ),
            "node_modules/@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol": contract(
              3,
              "UUPSUpgradeable",
              6,
              "__self"
            ),
          },
        },
      })
    )
  }
  const artifact: deploymentArtifacts.ArtifactFingerprint = {
    fullyQualifiedName: `${bridgeSource}:Bridge`,
    artifactHash: "0xartifact",
    buildInfoHash: null,
    compilerVersion: "0.8.28",
    optimizer: {enabled: true, runs: 200},
    evmVersion: "cancun",
    viaIR: false,
    runtimeHash: keccak256(runtime),
    runtimeSize: (runtime.length - 2) / 2,
    linkReferences: [],
    immutableReferences: Object.values(immutableReferences).flat(),
    selfAddressReferences: [],
    metadataStart: 133,
    runtime,
  }
  const deployed = slots.reduce(
    (code, range) => setWord(code, range.start, endpointRanges.includes(range) ? endpoint : self),
    runtime
  )
  const compare = (code: string, name: UpgradeInventoryInput["name"] = "bridge") =>
    compareDeploymentRuntime(name, code, implementation, artifact, deployment, out)
  return {compare, deployed}
}

describe("Bridge runtime identity", function () {
  it("uses the same explicit Sonic endpoint for live and beta and refuses unsupported networks", function () {
    assert.equal(bridgeConstructorData(deployment), endpoint)
    assert.equal(bridgeConstructorData(loadDeploymentRegistry("sonic-beta")), endpoint)
    assert.throws(() => bridgeConstructorData({...deployment, chainId: 31337}), /No declared Bridge endpoint/)
    assert.throws(() => bridgeConstructorData({...deployment, deploymentId: "unknown"}), /No declared Bridge endpoint/)
  })

  it("checks every endpoint and self occurrence and the remaining executable bytes", function (t) {
    const {compare, deployed} = fixture(t)
    const match = compare(deployed)
    assert.equal(match.classification, "exact-match")
    assert.deepEqual(
      new Map(match.immutables.map(({start, expected}) => [start, expected])),
      new Map(slots.map((range) => [range.start, endpointRanges.includes(range) ? endpoint : self]))
    )
    assert.equal(compare(`${deployed.slice(0, -6)}a20001`).classification, "build-metadata-drift")
    assert.equal(compare(`0x00${deployed.slice(4)}`).classification, "executable-drift")

    for (const range of endpointRanges) {
      const mismatch = compare(setWord(deployed, range.start, self))
      assert.equal(mismatch.classification, "immutable-drift")
      assert.equal(mismatch.immutables.find(({start}) => start === range.start)?.matches, false)
    }
    for (const range of selfRanges) {
      assert.equal(compare(setWord(deployed, range.start, endpoint)).classification, "immutable-drift")
    }
    assert.equal(compare(setWord(deployed, endpointRanges[0].start, wrongAddress)).classification, "immutable-drift")
  })

  it("fails closed for an undeclared group even when its word equals the implementation address", function (t) {
    const {compare, deployed} = fixture(t, {"5": endpointRanges, "6": [selfRanges[0]], "7": [selfRanges[1]]})
    const result = compare(deployed)
    assert.equal(result.classification, "unknown")
    assert.match(result.reason, /only the declared endpoint and UUPS self immutable groups/)
  })

  it("rejects overlapping or missing immutable layout evidence without relaxing other contracts", function (t) {
    const overlap = fixture(t, {"5": endpointRanges, "6": [...selfRanges, endpointRanges[0]]})
    assert.equal(overlap.compare(overlap.deployed).classification, "unknown")
    const invalidWidth = fixture(t, {"5": [{start: 1, length: 20}], "6": selfRanges})
    assert.equal(invalidWidth.compare(invalidWidth.deployed).classification, "unknown")
    const missing = fixture(t, undefined, false)
    assert.equal(missing.compare(missing.deployed).classification, "unknown")
    assert.equal(missing.compare(missing.deployed, "shop").classification, "unknown")
  })

  it("builds a Sonic upgrade and only reuses a candidate whose bytecode passes the same check", async function ({
    mock,
  }) {
    const nonce = 7
    const candidateAddress = getCreateAddress({from: implementation, nonce})
    const artifact = deploymentArtifacts.loadArtifactFingerprint("bridge")
    const template = compareDeploymentRuntime("bridge", artifact.runtime, candidateAddress, artifact, deployment)
    assert.equal(template.classification, "immutable-drift", template.reason)
    const endpointOccurrences = template.immutables.filter(({expected}) => expected === endpoint)
    assert.ok(endpointOccurrences.length > 1)
    const correctCode = template.immutables.reduce(
      (code, {start, expected}) => setWord(code, start, expected!),
      artifact.runtime
    )
    let candidateCode = correctCode
    const block = 100
    const provider = {
      getCode: async (address: string, blockTag: number) => {
        assert.equal(address, candidateAddress)
        assert.equal(blockTag, block)
        return candidateCode
      },
      call: async (tx: {to: string; blockTag: number}) => {
        assert.equal(tx.to, deployment.contracts.bridge.address)
        assert.equal(tx.blockTag, block)
        return endpoint
      },
    } as unknown as JsonRpcProvider
    mock.method(deploymentArtifacts, "prepareCandidateArtifacts", () => ({
      forgeBuildOptions: [],
      loadCreationCode: (name: UpgradeInventoryInput["name"], args: string) =>
        deploymentArtifacts.loadImplementationCreationCode(name, deployment, undefined, args),
    }))
    const planBridge = () =>
      buildUpgradePlan(
        provider,
        deployment,
        block,
        [
          {
            name: "bridge",
            kind: "uups",
            address: deployment.contracts.bridge.address,
            implementationAddress: implementation,
            classification: "executable-drift",
          },
        ],
        {
          deployerAddress: implementation,
          deployerNonce: nonce,
          reusableCandidates: {bridge: {nonce, candidateAddress}},
          validate: () => ({status: "passed", output: "", outputHash: "0x"}),
        }
      )
    const plan = await planBridge()
    assert.deepEqual(plan.blockedReasons, [])
    assert.equal(plan.candidates[0].constructorData, endpoint)
    assert.equal(plan.candidates[0].status, "reused")
    assert.equal(plan.operations.length, 1)

    candidateCode = setWord(correctCode, endpointOccurrences[endpointOccurrences.length - 1].start, wrongAddress)
    const mismatched = await planBridge()
    assert.match(mismatched.blockedReasons[0], /does not match the desired artifact/)
    assert.equal(mismatched.operations.length, 0)
  })
})
