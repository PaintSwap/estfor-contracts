import assert from "node:assert/strict"
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join, resolve} from "node:path"
import {describe, it} from "node:test"
import {getAddress, getCreateAddress, keccak256, JsonRpcProvider, toUtf8Bytes, zeroPadValue} from "ethers"
import {compareRuntimeBytecode, loadArtifactFingerprint} from "./deploymentArtifacts"
import {deploymentForReviewedPlan, promoteDeploymentRegistryAddresses} from "./deploymentPromotion"
import {CONTRACT_NAMES, hashDeploymentRegistryIntent, loadDeploymentRegistry} from "./deploymentRegistry"
import type {ContractKind, ContractName, DeploymentRegistry} from "./deploymentRegistry"
import {EIP1967_IMPLEMENTATION_SLOT, PLAYERS_IMPLEMENTATIONS} from "./deploymentSlots"
import {buildUpgradePlan, readCandidateJournal, verifyCompletedUpgradeCandidates} from "./upgradeReconciliation"
import type {CandidateDeploymentJournal, UpgradeCandidate, UpgradeInventoryInput} from "./upgradeReconciliation"

const DEPLOYER = getAddress("0x1111111111111111111111111111111111111111")
const REVIEWED_PLAN_HASH = keccak256(toUtf8Bytes("reviewed deployment plan"))
const UNREVIEWED_PLAN_HASH = keccak256(toUtf8Bytes("unreviewed deployment plan"))
const CANONICAL_BLOCK_HASH = `0x${"ab".repeat(32)}`
const NONCANONICAL_BLOCK_HASH = `0x${"cd".repeat(32)}`
const OBSERVATION_BLOCK_HASH = `0x${"ef".repeat(32)}`
const RECEIPT_BLOCK = 900
const VERIFICATION_BLOCK = 1_000
const FAKE_CREATION_CODE = "0x60006000"
const FAKE_CREATION_CODE_HASH = keccak256(FAKE_CREATION_CODE)
const PLAYER_DELEGATE_NAMES = PLAYERS_IMPLEMENTATIONS.map(({name}) => name)
const PLAYER_CANDIDATE_NAMES = ["playersLibrary", ...PLAYER_DELEGATE_NAMES] as const

type MockTransaction = {
  hash: string
  from: string
  nonce: number
  data: string
}

type MockReceipt = {
  blockNumber: number
  blockHash: string
  status: number
  gasUsed: bigint
  contractAddress: string | null
}

type MockBlock = {hash: string} | null

type MockCalls = {
  getCode: number
  getStorage: number
  getTransaction: number
  getTransactionReceipt: number
  getBlock: number
  getTransactionCount: number
  sendTransaction: number
}

interface MockProviderOptions {
  codes?: Map<string, string>
  storage?: Map<string, string>
  transactions?: Map<string, MockTransaction>
  receipts?: Map<string, MockReceipt>
  blocks?: Map<number, MockBlock>
}

interface FinalizationFixture {
  root: string
  deploymentsRoot: string
  runDirectory: string
  outputRoot: string
  registryPath: string
  deployment: DeploymentRegistry
}

interface CandidateJournalFixture {
  transaction: MockTransaction
  receipt: MockReceipt
}

function addressKey(address: string): string {
  return address.toLowerCase()
}

function storageKey(address: string, slot: bigint | string): string {
  return `${addressKey(address)}:${slot.toString()}`
}

function createMockCalls(): MockCalls {
  return {
    getCode: 0,
    getStorage: 0,
    getTransaction: 0,
    getTransactionReceipt: 0,
    getBlock: 0,
    getTransactionCount: 0,
    sendTransaction: 0,
  }
}

function resetMockCalls(calls: MockCalls): void {
  calls.getCode = 0
  calls.getStorage = 0
  calls.getTransaction = 0
  calls.getTransactionReceipt = 0
  calls.getBlock = 0
  calls.getTransactionCount = 0
  calls.sendTransaction = 0
}

function createMockProvider(options: MockProviderOptions = {}): {
  provider: JsonRpcProvider
  calls: MockCalls
} {
  const calls = createMockCalls()
  const codes = options.codes ?? new Map<string, string>()
  const storage = options.storage ?? new Map<string, string>()
  const transactions = options.transactions ?? new Map<string, MockTransaction>()
  const receipts = options.receipts ?? new Map<string, MockReceipt>()
  const blocks = options.blocks ?? new Map<number, MockBlock>()
  const provider = {
    async getCode(address: string) {
      calls.getCode++
      return codes.get(addressKey(address)) ?? "0x"
    },
    async getStorage(address: string, slot: bigint | string) {
      calls.getStorage++
      return storage.get(storageKey(address, slot)) ?? zeroPadValue("0x00", 32)
    },
    async getTransaction(hash: string) {
      calls.getTransaction++
      return transactions.get(addressKey(hash)) ?? null
    },
    async getTransactionReceipt(hash: string) {
      calls.getTransactionReceipt++
      return receipts.get(addressKey(hash)) ?? null
    },
    async getBlock(blockNumber: number) {
      calls.getBlock++
      return blocks.get(blockNumber) ?? {hash: CANONICAL_BLOCK_HASH}
    },
    async getTransactionCount() {
      calls.getTransactionCount++
      throw new Error("Unexpected nonce read")
    },
    async sendTransaction() {
      calls.sendTransaction++
      throw new Error("Unexpected deployment call")
    },
  } as unknown as JsonRpcProvider
  return {provider, calls}
}

function createFixture(): FinalizationFixture {
  const root = mkdtempSync(join(tmpdir(), "estfor-deployment-finalization-"))
  const deploymentsRoot = join(root, "deployments")
  const chainRoot = join(deploymentsRoot, "146")
  const runDirectory = join(root, "run")
  const outputRoot = join(root, "candidates")
  mkdirSync(chainRoot, {recursive: true})
  mkdirSync(runDirectory)
  mkdirSync(outputRoot)
  const registryPath = join(chainRoot, "sonic-beta.json")
  copyFileSync(resolve(__dirname, "../deployments/146/sonic-beta.json"), registryPath)
  return {
    root,
    deploymentsRoot,
    runDirectory,
    outputRoot,
    registryPath,
    deployment: loadDeploymentRegistry("sonic-beta", deploymentsRoot),
  }
}

function candidate(
  deployment: DeploymentRegistry,
  contractName: ContractName,
  kind: UpgradeCandidate["kind"],
  nonce: number
): UpgradeCandidate {
  const tracked = deployment.contracts[contractName]
  const target = kind === "implementation" ? deployment.contracts.players.address : tracked.address
  const operationId =
    kind === "library"
      ? null
      : kind === "implementation"
      ? "deployment-infrastructure:players:set-implementations"
      : `deployment-infrastructure:${contractName}:upgrade`
  return {
    contractName,
    kind,
    target: getAddress(target),
    currentImplementation: getAddress(tracked.address),
    candidateAddress: getAddress(getCreateAddress({from: DEPLOYER, nonce})),
    deployer: DEPLOYER,
    nonce,
    status: "planned",
    fullyQualifiedName: `contracts/Test.sol:${contractName}`,
    creationCodeHash: FAKE_CREATION_CODE_HASH,
    creationCodeSize: (FAKE_CREATION_CODE.length - 2) / 2,
    constructorData: "0x",
    libraryDependencies: contractName.startsWith("playersImpl") ? ["playersLibrary"] : [],
    validation: {status: "not-applicable"},
    operationId,
  }
}

function createPlayerCandidates(deployment: DeploymentRegistry): UpgradeCandidate[] {
  return PLAYER_CANDIDATE_NAMES.map((name, index) =>
    candidate(deployment, name, name === "playersLibrary" ? "library" : "implementation", 100 + index)
  )
}

function registryLibraryName(deployment: DeploymentRegistry, library: string): ContractName {
  const suffix = library.replace(/\\/g, "/").split("/").pop()!.split(":").pop()!.toLowerCase()
  const name = CONTRACT_NAMES.find(
    (contractName) => contractName.toLowerCase() === suffix && deployment.contracts[contractName].kind === "library"
  )
  assert.ok(name, `No registry library matches artifact link ${library}`)
  return name
}

function replaceRuntimeRange(runtime: string, start: number, length: number, value: string): string {
  const offset = 2 + start * 2
  const replacement = value.replace(/^0x/, "").toLowerCase()
  assert.equal(replacement.length, length * 2)
  return `${runtime.slice(0, offset)}${replacement}${runtime.slice(offset + length * 2)}`
}

function deployedRuntime(deployment: DeploymentRegistry, contractName: ContractName, candidateAddress: string): string {
  const artifact = loadArtifactFingerprint(contractName)
  let runtime = artifact.runtime
  for (const link of artifact.linkReferences) {
    const libraryName = registryLibraryName(deployment, link.library)
    const library = deployment.contracts[libraryName]
    runtime = replaceRuntimeRange(runtime, link.start, link.length, library.nextAddress ?? library.address)
  }
  for (const selfAddress of artifact.selfAddressReferences) {
    runtime = replaceRuntimeRange(runtime, selfAddress.start, selfAddress.length, candidateAddress)
  }
  for (const immutable of artifact.immutableReferences) {
    assert.equal(immutable.length, 32, `${contractName} immutable reference must contain a padded address`)
    runtime = replaceRuntimeRange(runtime, immutable.start, immutable.length, zeroPadValue(candidateAddress, 32))
  }
  return runtime
}

function writeCandidateJournal(
  fixture: FinalizationFixture,
  candidateValue: UpgradeCandidate,
  receiptOverrides: Partial<MockReceipt> = {},
  journalOverrides: Partial<CandidateDeploymentJournal> = {}
): CandidateJournalFixture {
  const transactionHash = keccak256(toUtf8Bytes(`candidate transaction ${candidateValue.contractName}`))
  const transaction: MockTransaction = {
    hash: transactionHash,
    from: candidateValue.deployer,
    nonce: candidateValue.nonce,
    data: FAKE_CREATION_CODE,
  }
  const receipt: MockReceipt = {
    blockNumber: RECEIPT_BLOCK,
    blockHash: CANONICAL_BLOCK_HASH,
    status: 1,
    gasUsed: 21_000n,
    contractAddress: candidateValue.candidateAddress,
    ...receiptOverrides,
  }
  const journal: CandidateDeploymentJournal = {
    schemaVersion: 2,
    deploymentId: fixture.deployment.deploymentId,
    planHash: REVIEWED_PLAN_HASH,
    contractName: candidateValue.contractName,
    deployer: candidateValue.deployer,
    nonce: candidateValue.nonce,
    candidateAddress: candidateValue.candidateAddress,
    creationCodeHash: candidateValue.creationCodeHash,
    status: "submitted",
    broadcastStartBlock: null,
    transactionHash,
    receipt: null,
    ...journalOverrides,
  }
  writeFileSync(
    join(fixture.outputRoot, `candidate-${candidateValue.contractName}.json`),
    `${JSON.stringify(journal, null, 2)}\n`
  )
  return {transaction, receipt}
}

function candidateProvider(
  journal: CandidateJournalFixture,
  candidateValue: UpgradeCandidate,
  options: MockProviderOptions = {}
): {provider: JsonRpcProvider; calls: MockCalls} {
  return createMockProvider({
    ...options,
    transactions: new Map([
      [addressKey(journal.transaction.hash), journal.transaction],
      ...(options.transactions ? [...options.transactions.entries()] : []),
    ]),
    receipts: new Map([
      [addressKey(journal.transaction.hash), journal.receipt],
      ...(options.receipts ? [...options.receipts.entries()] : []),
    ]),
    blocks: new Map([
      [journal.receipt.blockNumber, {hash: CANONICAL_BLOCK_HASH}],
      ...(options.blocks ? [...options.blocks.entries()] : []),
    ]),
    codes: new Map([
      [addressKey(candidateValue.candidateAddress), "0x"],
      ...(options.codes ? [...options.codes.entries()] : []),
    ]),
  })
}

function assertAlignedComparison(
  code: string,
  deployment: DeploymentRegistry,
  contractName: ContractName,
  address: string
): ReturnType<typeof compareRuntimeBytecode> {
  const comparison = compareRuntimeBytecode(code, address, loadArtifactFingerprint(contractName), deployment)
  assert.ok(
    comparison.classification === "exact-match" || comparison.classification === "build-metadata-drift",
    `${contractName}: ${comparison.classification} (${comparison.reason})`
  )
  return comparison
}

describe("deployment finalization", function () {
  it("verifies linked library and Players delegate deployments, promotes them, and leaves an aligned plan empty", async function () {
    const fixture = createFixture()
    try {
      const candidates = createPlayerCandidates(fixture.deployment)
      const runtimeDeployment = structuredClone(fixture.deployment)
      runtimeDeployment.contracts.playersLibrary.nextAddress = candidates[0].candidateAddress
      const codes = new Map<string, string>()
      const storage = new Map<string, string>()
      const transactions = new Map<string, MockTransaction>()
      const receipts = new Map<string, MockReceipt>()

      for (const candidateValue of candidates) {
        codes.set(
          addressKey(candidateValue.candidateAddress),
          deployedRuntime(runtimeDeployment, candidateValue.contractName, candidateValue.candidateAddress)
        )
        if (candidateValue.kind === "implementation") {
          const implementation = PLAYERS_IMPLEMENTATIONS.find(({name}) => name === candidateValue.contractName)
          assert.ok(implementation)
          storage.set(
            storageKey(fixture.deployment.contracts.players.address, implementation.slot),
            zeroPadValue(candidateValue.candidateAddress, 32)
          )
        }
        const journal = writeCandidateJournal(fixture, candidateValue)
        transactions.set(addressKey(journal.transaction.hash), journal.transaction)
        receipts.set(addressKey(journal.transaction.hash), journal.receipt)
      }

      const {provider, calls} = createMockProvider({codes, storage, transactions, receipts})
      const updates = await verifyCompletedUpgradeCandidates(
        provider,
        fixture.deployment,
        candidates,
        fixture.outputRoot,
        VERIFICATION_BLOCK,
        new Set([REVIEWED_PLAN_HASH])
      )
      const expectedUpdates = Object.fromEntries(
        candidates.map(({contractName, candidateAddress}) => [contractName, candidateAddress])
      ) as Partial<Record<ContractName, string>>
      assert.deepEqual(updates, expectedUpdates)

      for (const candidateValue of candidates) {
        const journal = readCandidateJournal(join(fixture.outputRoot, `candidate-${candidateValue.contractName}.json`))
        assert.equal(journal.status, "confirmed")
        assert.equal(journal.planHash, REVIEWED_PLAN_HASH)
        assert.equal(journal.creationCodeHash, FAKE_CREATION_CODE_HASH)
        assert.equal(journal.receipt?.blockNumber, RECEIPT_BLOCK)
        assert.equal(journal.receipt?.blockHash, CANONICAL_BLOCK_HASH)
      }

      const promotion = promoteDeploymentRegistryAddresses(
        fixture.deployment,
        updates,
        fixture.runDirectory,
        {number: VERIFICATION_BLOCK, hash: OBSERVATION_BLOCK_HASH},
        fixture.deploymentsRoot
      )
      assert.deepEqual(
        promotion.updatedContracts,
        candidates.map(({contractName}) => contractName)
      )
      const reloaded = loadDeploymentRegistry("sonic-beta", fixture.deploymentsRoot)
      for (const candidateValue of candidates) {
        assert.equal(reloaded.contracts[candidateValue.contractName].address, candidateValue.candidateAddress)
        assert.equal(reloaded.contracts[candidateValue.contractName].nextAddress, null)
        const code = codes.get(addressKey(candidateValue.candidateAddress))!
        assertAlignedComparison(code, reloaded, candidateValue.contractName, candidateValue.candidateAddress)
      }

      resetMockCalls(calls)
      const inventories: UpgradeInventoryInput[] = candidates.map((candidateValue) => {
        const address = reloaded.contracts[candidateValue.contractName].address
        const code = codes.get(addressKey(address))!
        const comparison = assertAlignedComparison(code, reloaded, candidateValue.contractName, address)
        return {
          name: candidateValue.contractName,
          kind: candidateValue.kind as ContractKind,
          address,
          implementationAddress: address,
          classification: comparison.classification,
        }
      })
      const alignedPlan = await buildUpgradePlan(provider, reloaded, VERIFICATION_BLOCK, inventories)
      assert.deepEqual(alignedPlan.candidates, [])
      assert.deepEqual(alignedPlan.operations, [])
      assert.deepEqual(alignedPlan.blockedReasons, [])
      assert.deepEqual(alignedPlan.validationFailures, [])
      assert.equal(calls.getTransactionCount, 0)
      assert.equal(calls.sendTransaction, 0)
      assert.equal(calls.getCode, 0)
      assert.equal(calls.getStorage, 0)
      assert.equal(calls.getTransaction, 0)
      assert.equal(calls.getTransactionReceipt, 0)
      assert.equal(calls.getBlock, 0)
    } finally {
      rmSync(fixture.root, {recursive: true, force: true})
    }
  })

  it("makes a second promotion idempotent and replays the original intent without losing newer observations", function () {
    const fixture = createFixture()
    try {
      const original = fixture.deployment
      const updates = {
        playersLibrary: getAddress("0x1212121212121212121212121212121212121212"),
        playersImplRewards: getAddress("0x1313131313131313131313131313131313131313"),
      } as Partial<Record<ContractName, string>>
      const first = promoteDeploymentRegistryAddresses(
        original,
        updates,
        fixture.runDirectory,
        {number: VERIFICATION_BLOCK, hash: OBSERVATION_BLOCK_HASH},
        fixture.deploymentsRoot
      )
      const promotionJournalPath = join(
        fixture.runDirectory,
        `registry-promotion-${hashDeploymentRegistryIntent(first.deployment).slice(2)}.json`
      )
      const journalBeforeRetry = readFileSync(promotionJournalPath, "utf8")

      const second = promoteDeploymentRegistryAddresses(
        original,
        updates,
        fixture.runDirectory,
        {number: VERIFICATION_BLOCK + 1, hash: CANONICAL_BLOCK_HASH},
        fixture.deploymentsRoot
      )
      assert.deepEqual(second.updatedContracts, [])
      assert.deepEqual(second.deployment, first.deployment)
      assert.equal(readFileSync(promotionJournalPath, "utf8"), journalBeforeRetry)

      const raw = JSON.parse(readFileSync(fixture.registryPath, "utf8")) as {
        contracts: Record<string, {reinitializer?: {onchainVersion: number; targetVersion: number; callData: string}}>
      }
      const currentVersion = original.contracts.clans.reinitializer!.onchainVersion + 1
      raw.contracts.clans.reinitializer!.onchainVersion = currentVersion
      writeFileSync(fixture.registryPath, `${JSON.stringify(raw, null, 2)}\n`)
      const current = loadDeploymentRegistry("sonic-beta", fixture.deploymentsRoot)
      const replayed = deploymentForReviewedPlan(current, hashDeploymentRegistryIntent(original), fixture.runDirectory)

      assert.equal(hashDeploymentRegistryIntent(replayed), hashDeploymentRegistryIntent(original))
      assert.equal(replayed.contracts.playersLibrary.address, original.contracts.playersLibrary.address)
      assert.equal(replayed.contracts.playersImplRewards.address, original.contracts.playersImplRewards.address)
      assert.equal(replayed.contracts.clans.reinitializer!.onchainVersion, currentVersion)
      assert.equal(
        replayed.contracts.clans.reinitializer!.targetVersion,
        original.contracts.clans.reinitializer!.targetVersion
      )
      assert.equal(replayed.contracts.clans.reinitializer!.callData, original.contracts.clans.reinitializer!.callData)
    } finally {
      rmSync(fixture.root, {recursive: true, force: true})
    }
  })

  it("rejects a missing or mismatched candidate journal", async function () {
    const missing = createFixture()
    try {
      const candidateValue = candidate(missing.deployment, "playersLibrary", "library", 200)
      const {provider} = createMockProvider()
      await assert.rejects(
        verifyCompletedUpgradeCandidates(
          provider,
          missing.deployment,
          [candidateValue],
          missing.outputRoot,
          VERIFICATION_BLOCK,
          new Set([REVIEWED_PLAN_HASH])
        ),
        /Candidate journal is missing for playersLibrary/
      )
    } finally {
      rmSync(missing.root, {recursive: true, force: true})
    }

    const mismatched = createFixture()
    try {
      const candidateValue = candidate(mismatched.deployment, "playersLibrary", "library", 201)
      writeCandidateJournal(mismatched, candidateValue, {}, {planHash: UNREVIEWED_PLAN_HASH})
      const {provider} = createMockProvider()
      await assert.rejects(
        verifyCompletedUpgradeCandidates(
          provider,
          mismatched.deployment,
          [candidateValue],
          mismatched.outputRoot,
          VERIFICATION_BLOCK,
          new Set([REVIEWED_PLAN_HASH])
        ),
        /Candidate journal does not match reviewed candidate playersLibrary/
      )
    } finally {
      rmSync(mismatched.root, {recursive: true, force: true})
    }
  })

  it("rejects failed, noncanonical, and future candidate receipts", async function () {
    const cases: Array<{
      label: string
      receipt: Partial<MockReceipt>
      error: RegExp
    }> = [
      {label: "failed", receipt: {status: 0}, error: /Candidate deployment failed for playersLibrary/},
      {
        label: "noncanonical",
        receipt: {blockHash: NONCANONICAL_BLOCK_HASH},
        error: /Candidate receipt is not canonical at verification block for playersLibrary/,
      },
      {
        label: "future",
        receipt: {blockNumber: VERIFICATION_BLOCK + 1},
        error: /Candidate receipt is not canonical at verification block for playersLibrary/,
      },
    ]

    for (const testCase of cases) {
      const fixture = createFixture()
      try {
        const candidateValue = candidate(fixture.deployment, "playersLibrary", "library", 210)
        const journal = writeCandidateJournal(fixture, candidateValue, testCase.receipt)
        const {provider} = candidateProvider(journal, candidateValue)
        await assert.rejects(
          verifyCompletedUpgradeCandidates(
            provider,
            fixture.deployment,
            [candidateValue],
            fixture.outputRoot,
            VERIFICATION_BLOCK,
            new Set([REVIEWED_PLAN_HASH])
          ),
          testCase.error,
          testCase.label
        )
      } finally {
        rmSync(fixture.root, {recursive: true, force: true})
      }
    }
  })

  it("rejects a deployed runtime mismatch and an address with no code", async function () {
    const cases: Array<{label: string; code: string; error: RegExp}> = [
      {label: "runtime mismatch", code: "0x6000", error: /Deployed candidate does not match playersLibrary/},
      {label: "no code", code: "0x", error: /Deployed candidate does not match playersLibrary/},
    ]

    for (const testCase of cases) {
      const fixture = createFixture()
      try {
        const candidateValue = candidate(fixture.deployment, "playersLibrary", "library", 220)
        const journal = writeCandidateJournal(fixture, candidateValue)
        const {provider} = candidateProvider(journal, candidateValue, {
          codes: new Map([[addressKey(candidateValue.candidateAddress), testCase.code]]),
        })
        await assert.rejects(
          verifyCompletedUpgradeCandidates(
            provider,
            fixture.deployment,
            [candidateValue],
            fixture.outputRoot,
            VERIFICATION_BLOCK,
            new Set([REVIEWED_PLAN_HASH])
          ),
          testCase.error,
          testCase.label
        )
      } finally {
        rmSync(fixture.root, {recursive: true, force: true})
      }
    }
  })

  it("rejects a Players delegate that is still in the old slot", async function () {
    const fixture = createFixture()
    try {
      const contractName = "playersImplRewards" as const
      const candidateValue = candidate(fixture.deployment, contractName, "implementation", 230)
      const journal = writeCandidateJournal(fixture, candidateValue)
      const implementation = PLAYERS_IMPLEMENTATIONS.find(({name}) => name === contractName)!
      const oldAddress = fixture.deployment.contracts[contractName].address
      const code = deployedRuntime(fixture.deployment, contractName, candidateValue.candidateAddress)
      const {provider} = candidateProvider(journal, candidateValue, {
        codes: new Map([[addressKey(candidateValue.candidateAddress), code]]),
        storage: new Map([
          [storageKey(fixture.deployment.contracts.players.address, implementation.slot), zeroPadValue(oldAddress, 32)],
        ]),
      })
      await assert.rejects(
        verifyCompletedUpgradeCandidates(
          provider,
          fixture.deployment,
          [candidateValue],
          fixture.outputRoot,
          VERIFICATION_BLOCK,
          new Set([REVIEWED_PLAN_HASH])
        ),
        /Candidate is not the active Players delegate for playersImplRewards/
      )
    } finally {
      rmSync(fixture.root, {recursive: true, force: true})
    }
  })

  it("rejects a UUPS candidate when the proxy implementation slot is still wrong", async function () {
    const fixture = createFixture()
    try {
      const candidateValue = candidate(fixture.deployment, "shop", "uups", 240)
      const journal = writeCandidateJournal(fixture, candidateValue)
      const code = deployedRuntime(fixture.deployment, "shop", candidateValue.candidateAddress)
      const wrongImplementation = getAddress("0x3333333333333333333333333333333333333333")
      const {provider} = candidateProvider(journal, candidateValue, {
        codes: new Map([[addressKey(candidateValue.candidateAddress), code]]),
        storage: new Map([
          [storageKey(candidateValue.target, EIP1967_IMPLEMENTATION_SLOT), zeroPadValue(wrongImplementation, 32)],
        ]),
      })
      await assert.rejects(
        verifyCompletedUpgradeCandidates(
          provider,
          fixture.deployment,
          [candidateValue],
          fixture.outputRoot,
          VERIFICATION_BLOCK,
          new Set([REVIEWED_PLAN_HASH])
        ),
        /Candidate is not the active implementation for shop/
      )
    } finally {
      rmSync(fixture.root, {recursive: true, force: true})
    }
  })
})
