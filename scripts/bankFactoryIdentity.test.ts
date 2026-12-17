import assert from "node:assert/strict"
import childProcess = require("node:child_process")
import fs = require("node:fs")
import {tmpdir} from "node:os"
import {join, resolve} from "node:path"
import {it} from "node:test"
import {Wallet, keccak256, zeroPadValue, type JsonRpcProvider} from "ethers"
import {compareRuntimeBytecode, loadArtifactFingerprint} from "./deploymentArtifacts"
import {loadDeploymentRegistry} from "./deploymentRegistry"
import {EIP1967_IMPLEMENTATION_SLOT} from "./deploymentSlots"
import {buildUpgradePlan, deployUpgradeCandidates, verifyCompletedUpgradeCandidates} from "./upgradeReconciliation"

it("uses one BankFactory identity for planning, deployment, reuse, finalization and replanning", async function (t) {
  const {mock} = t
  const deployment = loadDeploymentRegistry("sonic-beta")
  const name = "bankFactory"
  const artifact = loadArtifactFingerprint(name)
  const projectRoot = resolve(__dirname, "..")
  const canonicalOut = join(projectRoot, "out")
  const linkedOut = join(projectRoot, "cache-foundry/reconciliation/out")
  const artifactPath = join(canonicalOut, "BankFactory.sol/BankFactory.json")
  const {mkdtempSync, readFileSync, readdirSync, rmSync, statSync} = fs
  const canonical = JSON.parse(readFileSync(artifactPath, "utf8"))
  const proxyDir = join(canonicalOut, "BeaconProxy.sol")
  const proxy = readdirSync(proxyDir)
    .filter((file) => /^BeaconProxy(\..+)?\.json$/.test(file))
    .map((file) => JSON.parse(readFileSync(join(proxyDir, file), "utf8")))
    .find(({metadata}) => Boolean(metadata.settings.viaIR) === artifact.viaIR)
  assert.ok(proxy, "Expected BeaconProxy compiled with the BankFactory profile")
  const beaconProxy = proxy.bytecode.object as string
  const metadataSize = Number.parseInt(beaconProxy.slice(-4), 16) + 2
  const metadataOffset = beaconProxy.length - metadataSize * 2
  assert.equal(beaconProxy.slice(metadataOffset, metadataOffset + 12), "a26469706673") // CBOR map with an IPFS hash
  const hashOffset = metadataOffset + 16
  const changedProxy = `${beaconProxy.slice(0, hashOffset)}${
    beaconProxy[hashOffset] === "0" ? "1" : "0"
  }${beaconProxy.slice(hashOffset + 1)}`
  const changeEmbeddedProxy = (code: string) => {
    assert.ok(code.includes(beaconProxy.slice(2)))
    return code.replace(beaconProxy.slice(2), changedProxy.slice(2))
  }
  const linked = structuredClone(canonical)
  linked.bytecode.object = changeEmbeddedProxy(canonical.bytecode.object)
  linked.deployedBytecode.object = changeEmbeddedProxy(artifact.runtime)
  const readLinked = (path: string) => path.replace(linkedOut, canonicalOut)
  mock.method(fs, "readdirSync", (path: string) => readdirSync(readLinked(path)))
  mock.method(fs, "statSync", (path: string) => statSync(readLinked(path)))
  mock.method(fs, "readFileSync", (path: string, encoding?: BufferEncoding) =>
    path === join(linkedOut, "BankFactory.sol/BankFactory.json")
      ? Buffer.from(JSON.stringify(linked))
      : encoding
      ? readFileSync(readLinked(path), encoding)
      : readFileSync(readLinked(path))
  )

  const runtimeAt = (runtime: string, address: string) => {
    for (const {start, length} of artifact.immutableReferences) {
      runtime = `${runtime.slice(0, 2 + start * 2)}${zeroPadValue(address, length)
        .slice(2)
        .toLowerCase()}${runtime.slice(2 + (start + length) * 2)}`
    }
    return runtime
  }
  const wallet = new Wallet(`0x${"01".repeat(32)}`)
  const nonce = 39
  const reviewedPlanHash = `0x${"aa".repeat(32)}`
  const blockHash = `0x${"bb".repeat(32)}`
  const transactionHash = `0x${"cc".repeat(32)}`
  const implementationAddress = "0x0000000000000000000000000000000000000001"
  const inventory = {
    name,
    kind: "uups" as const,
    address: deployment.contracts[name].address,
    implementationAddress,
    classification: compareRuntimeBytecode(
      runtimeAt(linked.deployedBytecode.object, implementationAddress),
      implementationAddress,
      artifact,
      deployment
    ).classification,
  } as const
  assert.equal(inventory.classification, "executable-drift", "nested child metadata is part of executable identity")

  let deployedCode = "0x"
  let transaction: {hash: string; from: string; nonce: number; data: string} | undefined
  let candidateAddress: string
  const forge = mock.method(childProcess, "spawnSync", (command: string, args: string[]) => {
    assert.equal(command, "forge")
    if (args[0] === "script") {
      const path = args[args.indexOf("--sig") + 2]
      assert.equal(resolve(projectRoot, path), artifactPath)
      transaction = {
        hash: transactionHash,
        from: wallet.address,
        nonce,
        data: JSON.parse(readFileSync(artifactPath, "utf8")).bytecode.object,
      }
      deployedCode = runtimeAt(artifact.runtime, candidateAddress)
    } else {
      assert.equal(args[0], "build")
      assert.ok(args.includes("--libraries"))
    }
    return {status: 0, stdout: "", stderr: ""}
  })
  const provider = {
    getCode: async (address: string) => {
      assert.equal(address, candidateAddress)
      return deployedCode
    },
    getTransactionCount: async () => (transaction ? nonce + 1 : nonce),
    getBlockNumber: async () => (transaction ? 101 : 100),
    getBlock: async () => ({hash: blockHash, prefetchedTransactions: [transaction]}),
    getTransaction: async () => transaction,
    getTransactionReceipt: async () => ({
      status: 1,
      contractAddress: candidateAddress,
      blockNumber: 101,
      blockHash,
      gasUsed: 100n,
    }),
    getStorage: async (_address: string, slot: string) => {
      assert.equal(slot, EIP1967_IMPLEMENTATION_SLOT)
      return zeroPadValue(candidateAddress, 32)
    },
  } as unknown as JsonRpcProvider
  const validate = mock.fn((fullyQualifiedName: string) => {
    assert.equal(fullyQualifiedName, artifact.fullyQualifiedName)
    return {status: "passed" as const, outputHash: "0xvalidated", output: "validated"}
  })
  const options = {deployerAddress: wallet.address, deployerNonce: nonce, validate}
  const plan = await buildUpgradePlan(provider, deployment, 100, [inventory], options)
  assert.deepEqual(plan.blockedReasons, [])
  assert.equal(validate.mock.callCount(), 1)
  assert.equal(plan.candidates.length, 1)
  const [candidate] = plan.candidates
  candidateAddress = candidate.candidateAddress
  assert.equal(candidate.creationCodeHash, keccak256(canonical.bytecode.object))
  assert.notEqual(candidate.creationCodeHash, keccak256(linked.bytecode.object))

  const reusableOptions = {...options, reusableCandidates: {[name]: candidate}}
  deployedCode = runtimeAt(linked.deployedBytecode.object, candidateAddress)
  const rejected = await buildUpgradePlan(provider, deployment, 100, [inventory], reusableOptions)
  assert.match(rejected.blockedReasons[0], /does not match the desired artifact/)
  deployedCode = "0x"

  const output = mkdtempSync(join(tmpdir(), "estfor-bank-factory-identity-"))
  t.after(() => rmSync(output, {recursive: true, force: true}))
  const estimatedGas = 100n
  const gasLimit = 130n
  await deployUpgradeCandidates(
    provider,
    "unused",
    wallet,
    deployment,
    reviewedPlanHash,
    [candidate],
    output,
    undefined,
    {
      proposer: wallet.address,
      deployments: [{contractName: name, address: candidateAddress, estimatedGas, gasLimit}],
      estimatedGas,
      gasLimit,
      feePerGas: 1n,
      priorityFeePerGas: null,
      balance: gasLimit,
      requiredBalance: gasLimit,
      shortfall: 0n,
    }
  )
  const reused = await buildUpgradePlan(provider, deployment, 101, [inventory], reusableOptions)
  assert.deepEqual(reused.blockedReasons, [])
  assert.equal(reused.candidates[0].status, "reused")
  assert.equal(reused.candidates[0].creationCodeHash, candidate.creationCodeHash)
  await deployUpgradeCandidates(provider, "unused", wallet, deployment, reviewedPlanHash, reused.candidates, output)
  assert.deepEqual(
    await verifyCompletedUpgradeCandidates(
      provider,
      deployment,
      reused.candidates,
      output,
      101,
      new Set([reviewedPlanHash])
    ),
    {}
  )

  const classification = compareRuntimeBytecode(deployedCode, candidateAddress, artifact, deployment).classification
  assert.equal(classification, "exact-match")
  const subsequent = await buildUpgradePlan(
    provider,
    deployment,
    101,
    [{...inventory, implementationAddress: candidateAddress, classification}],
    options
  )
  assert.deepEqual(subsequent.candidates, [])
  assert.deepEqual(subsequent.blockedReasons, [])
  assert.equal(forge.mock.calls.filter(({arguments: [, args]}) => args?.[0] === "script").length, 1)
})
