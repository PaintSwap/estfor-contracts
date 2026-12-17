import {createHash} from "crypto"
import {spawnSync} from "child_process"
import {appendFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from "fs"
import {tmpdir} from "os"
import {join, resolve} from "path"
import {Interface, JsonRpcProvider, Wallet, getAddress, getCreateAddress, keccak256} from "ethers"
import {bridgeConstructorData, compareDeploymentRuntime} from "./bridgeIdentity"
import {
  BytecodeClassification,
  compareRuntimeBytecode,
  libraryRegistryName,
  loadArtifactFingerprint,
  loadImplementationCreationCode,
  prepareCandidateArtifacts,
} from "./deploymentArtifacts"
import type {ContractKind, ContractName, DeploymentRegistry} from "./deploymentRegistry"
import {EIP1967_IMPLEMENTATION_SLOT, PLAYERS_IMPLEMENTATIONS, addressFromStorage} from "./deploymentSlots"
import {validateDeployedStorage} from "./deploymentStorage"
import {codeSizeLimitArguments} from "./reconciliation"
import {assertProposerFunding, proposerFundingArguments} from "./deploymentFunding"
import type {ProposerFunding} from "./deploymentFunding"
import type {ReconciliationOperation} from "./reconciliation"

const upgradeInterface = new Interface([
  "function upgradeToAndCall(address newImplementation,bytes data) payable",
  "function upgradeTo(address newImplementation)",
  "function endpoint() view returns (address)",
  "function implementation() view returns (address)",
  "function setImpls(address implQueueActions,address implProcessActions,address implRewards,address implMisc,address implMisc1)",
])

export interface UpgradeInventoryInput {
  name: ContractName
  kind: ContractKind
  address: string
  implementationAddress: string
  classification: BytecodeClassification
}

export interface UpgradeCandidate {
  contractName: ContractName
  kind: "uups" | "beacon" | "library" | "implementation"
  target: string
  currentImplementation: string
  candidateAddress: string
  deployer: string
  nonce: number
  status: "planned" | "reused"
  fullyQualifiedName: string
  creationCodeHash: string
  creationCodeSize: number
  constructorData: string
  libraryDependencies: ContractName[]
  validation: {status: "passed"; outputHash: string; output: string} | {status: "not-applicable"}
  operationId: string | null
}

export type UpgradeOperation = ReconciliationOperation<
  "uups-implementation" | "beacon-implementation" | "players-implementations",
  {type: "implementation-address"; expected: string} | {type: "players-implementations"; expected: string[]}
> & {domain: "deployment-infrastructure"; contractName: ContractName}

export interface UpgradePlan {
  candidates: UpgradeCandidate[]
  operations: UpgradeOperation[]
  blockedReasons: string[]
  validationFailures: Array<{contractName: ContractName; output: string}>
}

export interface UpgradePlanOptions {
  deployerAddress?: string
  deployerNonce?: number
  reusableCandidates?: Partial<Record<ContractName, Pick<UpgradeCandidate, "candidateAddress" | "nonce">>>
  validate?: (fullyQualifiedName: string) => {status: "passed"; outputHash: string; output: string}
  onProgress?: (message: string) => void
}

export interface CandidateDeploymentJournal {
  schemaVersion: 2
  deploymentId: string
  planHash: string
  contractName: ContractName
  deployer: string
  nonce: number
  candidateAddress: string
  creationCodeHash: string
  status: "prepared" | "submitted" | "confirmed"
  broadcastStartBlock: number | null
  transactionHash: string | null
  receipt: {blockNumber: number; blockHash: string; status: number; gasUsed: string} | null
}

const archiveValidations = new Map<string, string>()

class UpgradeValidationError extends Error {
  constructor(
    readonly output: string,
    message = "OpenZeppelin upgrade validation failed; check the archived reference"
  ) {
    super(message)
  }
}

function sha256(value: string | Buffer): string {
  return `0x${createHash("sha256").update(value).digest("hex")}`
}

function validateUpgrade(
  chainId: number,
  contract: UpgradeInventoryInput,
  creation: ReturnType<typeof loadImplementationCreationCode>,
  constructorData: string
) {
  const key = `${creation.fullyQualifiedName}:${creation.codeHash}`
  let archive = archiveValidations.get(key)
  if (!archive) {
    const validation = spawnSync("bash", ["scripts/validate-foundry-upgrade.sh", creation.fullyQualifiedName], {
      cwd: resolve(__dirname, ".."),
      encoding: "utf8",
    })
    archive = validation.stdout + validation.stderr
    if (validation.error || validation.status !== 0) throw new UpgradeValidationError(archive)
    archiveValidations.set(key, archive)
  }
  try {
    const storage = validateDeployedStorage(chainId, contract.implementationAddress, {
      contractName: contract.name,
      fullyQualifiedName: creation.fullyQualifiedName,
      creationCodeHash: creation.codeHash,
      constructorData,
    })
    const output = `${archive}\n${storage}`
    return {status: "passed" as const, outputHash: sha256(output), output}
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new UpgradeValidationError(
      reason,
      `Storage validation failed for ${contract.implementationAddress}: ${reason}`
    )
  }
}

function requiresUpgrade(classification: BytecodeClassification): boolean {
  return (
    classification === "executable-drift" || classification === "library-drift" || classification === "immutable-drift"
  )
}

function isAlignedRuntime(classification: BytecodeClassification): boolean {
  return classification === "exact-match" || classification === "build-metadata-drift"
}

function selectUpgradeContracts(contracts: readonly UpgradeInventoryInput[]): UpgradeInventoryInput[] {
  const drift = contracts.filter(({classification}) => requiresUpgrade(classification))
  const replacedLibraries = drift.filter(({kind}) => kind === "library").map(({name}) => name)
  if (replacedLibraries.length === 0) return drift

  const consumersByLibrary = new Map<ContractName, UpgradeInventoryInput[]>()
  for (const contract of contracts) {
    if (!isAlignedRuntime(contract.classification)) continue
    try {
      const links = new Set(loadArtifactFingerprint(contract.name).linkReferences.map(({library}) => library))
      for (const link of links) {
        const library = libraryRegistryName(link)
        if (!library) throw new Error(`linked library ${link} is not declared in the deployment registry`)
        const consumers = consumersByLibrary.get(library)
        if (consumers) consumers.push(contract)
        else consumersByLibrary.set(library, [contract])
      }
    } catch (error) {
      throw new Error(`${contract.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const selected = new Set(drift.map(({name}) => name))
  // A relinked library also gets a new address, so follow its consumers too.
  for (let index = 0; index < replacedLibraries.length; index++) {
    for (const consumer of consumersByLibrary.get(replacedLibraries[index]) ?? []) {
      if (selected.has(consumer.name)) continue
      selected.add(consumer.name)
      if (consumer.kind === "library") replacedLibraries.push(consumer.name)
    }
  }
  return contracts.filter(({name}) => selected.has(name))
}

function resolveReinitializerCallData(deployment: DeploymentRegistry, contractName: ContractName): string {
  const reinitializer = deployment.contracts[contractName].reinitializer
  if (reinitializer === null) return "0x"
  return reinitializer.onchainVersion < reinitializer.targetVersion ? reinitializer.callData : "0x"
}

export function withCandidateLibraries(
  deployment: DeploymentRegistry,
  candidates: readonly UpgradeCandidate[]
): DeploymentRegistry {
  const desiredDeployment = structuredClone(deployment)
  for (const candidate of candidates) {
    if (candidate.kind === "library") {
      desiredDeployment.contracts[candidate.contractName].nextAddress = candidate.candidateAddress
    }
  }
  return desiredDeployment
}

async function candidateRuntimeMatches(
  provider: JsonRpcProvider,
  candidateAddress: string,
  contractName: ContractName,
  deployment: DeploymentRegistry,
  constructorData: string,
  blockTag?: number
): Promise<boolean> {
  if (contractName === "bridge" && constructorData?.toLowerCase() !== bridgeConstructorData(deployment)) return false
  const code = await provider.getCode(candidateAddress, blockTag)
  if (code === "0x") return false
  const comparison = compareDeploymentRuntime(
    contractName,
    code,
    candidateAddress,
    loadArtifactFingerprint(contractName),
    deployment
  )
  return isAlignedRuntime(comparison.classification)
}

export async function buildUpgradePlan(
  provider: JsonRpcProvider,
  deployment: DeploymentRegistry,
  blockTag: number,
  contracts: UpgradeInventoryInput[],
  options: UpgradePlanOptions = {}
): Promise<UpgradePlan> {
  const blockedReasons: string[] = []
  const validationFailures: UpgradePlan["validationFailures"] = []
  const candidates: UpgradeCandidate[] = []
  const operations: UpgradeOperation[] = []
  const byName = new Map(contracts.map((contract) => [contract.name, contract]))
  for (const contract of contracts) {
    if (contract.classification === "unknown") blockedReasons.push(`${contract.name}: bytecode comparison is unknown`)
  }
  if (blockedReasons.length !== 0) return {candidates, operations, blockedReasons, validationFailures}

  let selected: UpgradeInventoryInput[]
  try {
    selected = selectUpgradeContracts(contracts)
  } catch (error) {
    blockedReasons.push(error instanceof Error ? error.message : String(error))
    return {candidates, operations, blockedReasons, validationFailures}
  }
  const upgradeable = selected.filter(
    (contract): contract is UpgradeInventoryInput & {kind: "uups" | "beacon"} =>
      contract.kind === "uups" || contract.kind === "beacon"
  )
  const libraries = selected.filter(
    (contract): contract is UpgradeInventoryInput & {kind: "library"} => contract.kind === "library"
  )
  const implementations = selected.filter(
    (contract): contract is UpgradeInventoryInput & {kind: "implementation"} => contract.kind === "implementation"
  )
  options.onProgress?.(
    `Upgrade selection found ${upgradeable.length} upgradeable contracts, ${libraries.length} libraries, and ${implementations.length} Players implementations requiring deployment`
  )
  if (selected.length === 0) {
    return {candidates, operations, blockedReasons, validationFailures}
  }
  if (!options.deployerAddress) {
    blockedReasons.push("Code deployments require the address derived from PROPOSER_PRIVATE_KEY")
    return {candidates, operations, blockedReasons, validationFailures}
  }
  const deployer = getAddress(options.deployerAddress)
  const baseNonce = options.deployerNonce ?? (await provider.getTransactionCount(deployer, blockTag))
  if (!Number.isSafeInteger(baseNonce) || baseNonce < 0) throw new Error("Invalid deployer nonce")

  const libraryByName = new Map(libraries.map((library) => [library.name, library]))
  const libraryCreations = new Map<ContractName, ReturnType<typeof loadImplementationCreationCode>>()
  for (const library of libraries) {
    try {
      libraryCreations.set(library.name, loadImplementationCreationCode(library.name, deployment))
    } catch (error) {
      blockedReasons.push(`${library.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (blockedReasons.length !== 0) return {candidates, operations, blockedReasons, validationFailures}
  const orderedLibraries: typeof libraries = []
  const visiting = new Set<ContractName>()
  const visited = new Set<ContractName>()
  const visitLibrary = (library: (typeof libraries)[number]): void => {
    if (visited.has(library.name)) return
    if (visiting.has(library.name)) throw new Error(`Library dependency cycle includes ${library.name}`)
    visiting.add(library.name)
    for (const dependency of libraryCreations.get(library.name)?.libraryDependencies ?? []) {
      const changedDependency = libraryByName.get(dependency)
      if (changedDependency) visitLibrary(changedDependency)
    }
    visiting.delete(library.name)
    visited.add(library.name)
    orderedLibraries.push(library)
  }
  try {
    for (const library of libraries) visitLibrary(library)
  } catch (error) {
    blockedReasons.push(error instanceof Error ? error.message : String(error))
    return {candidates, operations, blockedReasons, validationFailures}
  }

  const desiredDeployment = structuredClone(deployment)
  let nextNonce = baseNonce
  const allocateCandidate = (contractName: ContractName) => {
    const reusable = options.reusableCandidates?.[contractName]
    const nonce = reusable?.nonce ?? nextNonce++
    return {
      reusable,
      nonce,
      candidateAddress: getAddress(reusable?.candidateAddress ?? getCreateAddress({from: deployer, nonce})),
    }
  }
  const plannedLibraries = orderedLibraries.map((contract) => {
    const allocation = allocateCandidate(contract.name)
    desiredDeployment.contracts[contract.name].nextAddress = allocation.candidateAddress
    return {contract, ...allocation}
  })
  let artifacts: ReturnType<typeof prepareCandidateArtifacts>
  try {
    artifacts = prepareCandidateArtifacts(
      selected.map(({name}) => name),
      desiredDeployment,
      options.onProgress
    )
  } catch (error) {
    blockedReasons.push(error instanceof Error ? error.message : String(error))
    return {candidates, operations, blockedReasons, validationFailures}
  }
  const assertAlignedLibraries = (creation: ReturnType<typeof loadImplementationCreationCode>): void => {
    for (const libraryName of creation.libraryDependencies) {
      const candidate = candidates.find(({contractName, kind}) => contractName === libraryName && kind === "library")
      if (candidate) continue
      const library = byName.get(libraryName)
      if (libraryByName.has(libraryName) || !library || !isAlignedRuntime(library.classification)) {
        throw new Error(`desired library ${libraryName} is not aligned`)
      }
    }
  }
  for (const {contract, reusable, nonce, candidateAddress} of plannedLibraries) {
    options.onProgress?.(`Preparing library candidate ${contract.name}`)
    try {
      const creation = artifacts.loadCreationCode(contract.name)
      assertAlignedLibraries(creation)
      let status: UpgradeCandidate["status"] = "planned"
      if (reusable) {
        const code = await provider.getCode(candidateAddress, blockTag)
        if (code === "0x") throw new Error(`reusable candidate ${candidateAddress} has no code`)
        const comparison = compareRuntimeBytecode(
          code,
          candidateAddress,
          loadArtifactFingerprint(contract.name),
          desiredDeployment
        )
        if (!isAlignedRuntime(comparison.classification)) {
          throw new Error(`reusable candidate ${candidateAddress} does not match the desired artifact`)
        }
        status = "reused"
      }
      candidates.push({
        contractName: contract.name,
        kind: "library",
        target: getAddress(contract.address),
        currentImplementation: getAddress(contract.address),
        candidateAddress,
        deployer,
        nonce,
        status,
        fullyQualifiedName: creation.fullyQualifiedName,
        creationCodeHash: creation.codeHash,
        creationCodeSize: creation.codeSize,
        constructorData: "0x",
        libraryDependencies: creation.libraryDependencies,
        validation: {status: "not-applicable"},
        operationId: null,
      })
    } catch (error) {
      blockedReasons.push(`${contract.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const playersOperationId = "deployment-infrastructure:players:set-implementations"
  for (const contract of implementations) {
    options.onProgress?.(`Preparing Players implementation candidate ${contract.name}`)
    try {
      if (!PLAYERS_IMPLEMENTATIONS.some(({name}) => name === contract.name)) {
        throw new Error("standalone implementation has no declared reconciliation call")
      }
      const creation = artifacts.loadCreationCode(contract.name)
      assertAlignedLibraries(creation)
      const {reusable, nonce, candidateAddress} = allocateCandidate(contract.name)
      let status: UpgradeCandidate["status"] = "planned"
      if (reusable) {
        const code = await provider.getCode(candidateAddress, blockTag)
        if (code === "0x") throw new Error(`reusable candidate ${candidateAddress} has no code`)
        const comparison = compareRuntimeBytecode(
          code,
          candidateAddress,
          loadArtifactFingerprint(contract.name),
          desiredDeployment
        )
        if (!isAlignedRuntime(comparison.classification)) {
          throw new Error(`reusable candidate ${candidateAddress} does not match the desired artifact`)
        }
        status = "reused"
      }
      candidates.push({
        contractName: contract.name,
        kind: "implementation",
        target: getAddress(deployment.contracts.players.address),
        currentImplementation: getAddress(contract.address),
        candidateAddress,
        deployer,
        nonce,
        status,
        fullyQualifiedName: creation.fullyQualifiedName,
        creationCodeHash: creation.codeHash,
        creationCodeSize: creation.codeSize,
        constructorData: "0x",
        libraryDependencies: creation.libraryDependencies,
        validation: {status: "not-applicable"},
        operationId: playersOperationId,
      })
    } catch (error) {
      blockedReasons.push(`${contract.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  for (const contract of upgradeable) {
    options.onProgress?.(`Preparing and validating upgrade candidate ${contract.name}`)
    try {
      const upgradeCallData = contract.kind === "uups" ? resolveReinitializerCallData(deployment, contract.name) : "0x"
      const constructorData = contract.name === "bridge" ? bridgeConstructorData(deployment) : "0x"
      if (contract.name === "bridge") {
        // An ordinary implementation upgrade must not also migrate the active bridge endpoint.
        const observed = await provider.call({
          to: contract.address,
          data: upgradeInterface.encodeFunctionData("endpoint"),
          blockTag,
        })
        const [endpoint] = upgradeInterface.decodeFunctionResult("endpoint", observed)
        if (getAddress(endpoint) !== getAddress(constructorData.slice(-40))) {
          throw new Error(
            `Active Bridge endpoint ${endpoint} differs from the declared Sonic endpoint; review the migration separately`
          )
        }
      }
      const creation = artifacts.loadCreationCode(contract.name, constructorData)
      assertAlignedLibraries(creation)
      const validation = options.validate
        ? options.validate(creation.fullyQualifiedName)
        : validateUpgrade(deployment.chainId, contract, creation, constructorData)
      const {reusable, nonce, candidateAddress} = allocateCandidate(contract.name)
      let status: UpgradeCandidate["status"] = "planned"
      if (reusable) {
        if (
          !(await candidateRuntimeMatches(
            provider,
            candidateAddress,
            contract.name,
            desiredDeployment,
            constructorData,
            blockTag
          ))
        ) {
          throw new Error(`reusable candidate ${candidateAddress} does not match the desired artifact`)
        }
        status = "reused"
      }
      const operationId = `deployment-infrastructure:${contract.name}:upgrade`
      const candidate: UpgradeCandidate = {
        contractName: contract.name,
        kind: contract.kind,
        target: getAddress(contract.address),
        currentImplementation: getAddress(contract.implementationAddress),
        candidateAddress,
        deployer,
        nonce,
        status,
        fullyQualifiedName: creation.fullyQualifiedName,
        creationCodeHash: creation.codeHash,
        creationCodeSize: creation.codeSize,
        constructorData,
        libraryDependencies: creation.libraryDependencies,
        validation,
        operationId,
      }
      candidates.push(candidate)
      operations.push({
        id: operationId,
        domain: "deployment-infrastructure",
        action: "update",
        resource: contract.kind === "uups" ? "uups-implementation" : "beacon-implementation",
        contractName: contract.name,
        target: candidate.target,
        caller: getAddress(deployment.authority.address),
        value: "0",
        data:
          contract.kind === "uups"
            ? upgradeInterface.encodeFunctionData("upgradeToAndCall", [candidateAddress, upgradeCallData])
            : upgradeInterface.encodeFunctionData("upgradeTo", [candidateAddress]),
        destructive: false,
        dependencies: [],
        estimatedGas: null,
        postcondition: {type: "implementation-address", expected: candidateAddress},
      })
    } catch (error) {
      if (error instanceof UpgradeValidationError) {
        validationFailures.push({contractName: contract.name, output: error.output})
      }
      blockedReasons.push(`${contract.name}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const implementationCandidates = candidates.filter(({kind}) => kind === "implementation")
  if (implementationCandidates.length !== 0) {
    const expected = PLAYERS_IMPLEMENTATIONS.map(({name}) => {
      const candidate = implementationCandidates.find(({contractName}) => contractName === name)
      const current = byName.get(name)
      if (!candidate && !current) throw new Error(`Players implementation inventory is missing ${name}`)
      return getAddress(candidate?.candidateAddress ?? current!.address)
    })
    operations.push({
      id: playersOperationId,
      domain: "deployment-infrastructure",
      action: "update",
      resource: "players-implementations",
      contractName: "players",
      target: getAddress(deployment.contracts.players.address),
      caller: getAddress(deployment.authority.address),
      value: "0",
      data: upgradeInterface.encodeFunctionData("setImpls", expected),
      destructive: false,
      dependencies: operations.some(({contractName}) => contractName === "players")
        ? ["deployment-infrastructure:players:upgrade"]
        : [],
      estimatedGas: null,
      postcondition: {type: "players-implementations", expected},
    })
  }
  return {candidates, operations, blockedReasons, validationFailures}
}

function writeCandidateJournal(path: string, journal: CandidateDeploymentJournal): void {
  const temporaryPath = `${path}.tmp`
  writeFileSync(temporaryPath, `${JSON.stringify(journal, null, 2)}\n`, {mode: 0o600})
  renameSync(temporaryPath, path)
}

export function readCandidateJournal(path: string): CandidateDeploymentJournal {
  const journal = JSON.parse(readFileSync(path, "utf8")) as Partial<
    Omit<CandidateDeploymentJournal, "schemaVersion">
  > & {
    schemaVersion?: 1 | 2
  }
  if (
    (journal.schemaVersion !== 1 && journal.schemaVersion !== 2) ||
    !journal.candidateAddress ||
    !journal.creationCodeHash
  ) {
    throw new Error(`Unsupported or invalid candidate deployment journal: ${path}`)
  }
  return {
    ...journal,
    schemaVersion: 2,
    broadcastStartBlock: journal.broadcastStartBlock ?? null,
  } as CandidateDeploymentJournal
}

async function confirmAndWriteCandidate(
  provider: JsonRpcProvider,
  journalPath: string,
  journal: CandidateDeploymentJournal
): Promise<void> {
  if (!journal.transactionHash) throw new Error(`Candidate transaction hash is unavailable for ${journal.contractName}`)
  const [transaction, receipt] = await Promise.all([
    provider.getTransaction(journal.transactionHash),
    provider.getTransactionReceipt(journal.transactionHash),
  ])
  if (!receipt) throw new Error(`Candidate receipt is unavailable for ${journal.contractName}`)
  if (!transaction) throw new Error(`Candidate transaction not found for ${journal.contractName}`)
  if (
    getAddress(transaction.from) !== journal.deployer ||
    transaction.nonce !== journal.nonce ||
    keccak256(transaction.data) !== journal.creationCodeHash
  ) {
    throw new Error(`Candidate transaction does not match the reviewed creation intent for ${journal.contractName}`)
  }
  if (
    receipt.status !== 1 ||
    !receipt.contractAddress ||
    getAddress(receipt.contractAddress) !== journal.candidateAddress
  ) {
    throw new Error(`Candidate deployment failed for ${journal.contractName}`)
  }
  journal.status = "confirmed"
  journal.receipt = {
    blockNumber: receipt.blockNumber,
    blockHash: receipt.blockHash,
    status: receipt.status,
    gasUsed: receipt.gasUsed.toString(),
  }
  writeCandidateJournal(journalPath, journal)
}

async function findCandidateTransaction(
  provider: JsonRpcProvider,
  journal: CandidateDeploymentJournal
): Promise<string | null> {
  if (journal.broadcastStartBlock === null) return null
  const latestBlock = await provider.getBlockNumber()
  let firstBlock = journal.broadcastStartBlock + 1
  if (firstBlock > latestBlock) return null
  if ((await provider.getTransactionCount(journal.deployer, latestBlock)) <= journal.nonce) return null
  let lastBlock = latestBlock
  while (firstBlock < lastBlock) {
    const middleBlock = Math.floor((firstBlock + lastBlock) / 2)
    if ((await provider.getTransactionCount(journal.deployer, middleBlock)) > journal.nonce) {
      lastBlock = middleBlock
    } else {
      firstBlock = middleBlock + 1
    }
  }
  const block = await provider.getBlock(firstBlock, true)
  const transaction = block?.prefetchedTransactions.find(
    ({from, nonce}) => getAddress(from) === journal.deployer && nonce === journal.nonce
  )
  if (!transaction) return null
  if (keccak256(transaction.data) !== journal.creationCodeHash) {
    throw new Error(`Deployer nonce ${journal.nonce} was used by unreviewed code for ${journal.contractName}`)
  }
  return transaction.hash
}

export async function verifyCompletedUpgradeCandidates(
  provider: JsonRpcProvider,
  deployment: DeploymentRegistry,
  candidates: readonly UpgradeCandidate[],
  outputRoot: string,
  blockTag: number,
  reviewedPlanHashes: ReadonlySet<string>
): Promise<Partial<Record<ContractName, string>>> {
  const desiredDeployment = withCandidateLibraries(deployment, candidates)
  const updates: Partial<Record<ContractName, string>> = {}
  for (const candidate of candidates) {
    if (deployment.contracts[candidate.contractName].kind !== candidate.kind) {
      throw new Error(`Candidate kind changed for ${candidate.contractName}`)
    }
    const journalPath = resolve(outputRoot, `candidate-${candidate.contractName}.json`)
    if (!existsSync(journalPath)) throw new Error(`Candidate journal is missing for ${candidate.contractName}`)
    const journal = readCandidateJournal(journalPath)
    if (
      journal.deploymentId !== deployment.deploymentId ||
      !reviewedPlanHashes.has(journal.planHash) ||
      journal.contractName !== candidate.contractName ||
      getAddress(journal.deployer) !== getAddress(candidate.deployer) ||
      journal.nonce !== candidate.nonce ||
      getAddress(journal.candidateAddress) !== getAddress(candidate.candidateAddress) ||
      journal.creationCodeHash !== candidate.creationCodeHash ||
      getCreateAddress({from: candidate.deployer, nonce: candidate.nonce}) !== getAddress(candidate.candidateAddress)
    ) {
      throw new Error(`Candidate journal does not match reviewed candidate ${candidate.contractName}`)
    }
    if (!journal.transactionHash) journal.transactionHash = await findCandidateTransaction(provider, journal)
    await confirmAndWriteCandidate(provider, journalPath, journal)
    const receipt = journal.receipt!
    const receiptBlock = await provider.getBlock(receipt.blockNumber)
    if (receipt.blockNumber > blockTag || receiptBlock?.hash !== receipt.blockHash) {
      throw new Error(`Candidate receipt is not canonical at verification block for ${candidate.contractName}`)
    }
    if (
      !(await candidateRuntimeMatches(
        provider,
        candidate.candidateAddress,
        candidate.contractName,
        desiredDeployment,
        candidate.constructorData,
        blockTag
      ))
    ) {
      throw new Error(`Deployed candidate does not match ${candidate.contractName}`)
    }

    if (candidate.kind === "uups" || candidate.kind === "beacon") {
      if (getAddress(candidate.target) !== getAddress(deployment.contracts[candidate.contractName].address)) {
        throw new Error(`Candidate target changed for ${candidate.contractName}`)
      }
      const actual =
        candidate.kind === "uups"
          ? addressFromStorage(await provider.getStorage(candidate.target, EIP1967_IMPLEMENTATION_SLOT, blockTag))
          : getAddress(
              upgradeInterface.decodeFunctionResult(
                "implementation",
                await provider.call({
                  to: candidate.target,
                  data: upgradeInterface.encodeFunctionData("implementation"),
                  blockTag,
                })
              )[0]
            )
      if (actual !== getAddress(candidate.candidateAddress)) {
        throw new Error(`Candidate is not the active implementation for ${candidate.contractName}`)
      }
    } else {
      if (candidate.kind === "implementation") {
        const implementation = PLAYERS_IMPLEMENTATIONS.find(({name}) => name === candidate.contractName)
        if (!implementation) throw new Error(`Unsupported standalone implementation ${candidate.contractName}`)
        const actual = addressFromStorage(
          await provider.getStorage(deployment.contracts.players.address, implementation.slot, blockTag)
        )
        if (actual !== getAddress(candidate.candidateAddress)) {
          throw new Error(`Candidate is not the active Players delegate for ${candidate.contractName}`)
        }
      }
      updates[candidate.contractName] = getAddress(candidate.candidateAddress)
    }
  }
  return updates
}

function runForgeCandidateDeployment(arguments_: string[]) {
  const broadcastRoot = mkdtempSync(join(tmpdir(), "estfor-reconciliation-broadcast."))
  try {
    return spawnSync("forge", arguments_, {
      cwd: resolve(__dirname, ".."),
      env: {...process.env, FOUNDRY_BROADCAST: broadcastRoot},
      encoding: "utf8",
      maxBuffer: 50 * 1024 * 1024,
    })
  } finally {
    rmSync(broadcastRoot, {recursive: true, force: true})
  }
}

export async function deployUpgradeCandidates(
  provider: JsonRpcProvider,
  rpcUrl: string,
  wallet: Wallet,
  deployment: DeploymentRegistry,
  planHash: string,
  candidates: UpgradeCandidate[],
  outputRoot: string,
  onProgress?: (message: string) => void,
  funding?: ProposerFunding
): Promise<void> {
  const deployer = getAddress(await wallet.getAddress())
  if (funding) {
    if (getAddress(funding.proposer) !== deployer) throw new Error("Funding preflight uses another proposer")
    assertProposerFunding(funding, deployment.chainId)
  }
  const desiredDeployment = withCandidateLibraries(deployment, candidates)
  const artifacts = prepareCandidateArtifacts(
    candidates.map(({contractName}) => contractName),
    desiredDeployment,
    onProgress
  )
  for (const [index, candidate] of candidates.entries()) {
    onProgress?.(`Checking candidate ${candidate.contractName} (${index + 1}/${candidates.length})`)
    if (candidate.deployer !== deployer) throw new Error(`Candidate ${candidate.contractName} uses another deployer`)
    const constructorData = candidate.constructorData ?? "0x"
    if (candidate.contractName === "bridge" && constructorData.toLowerCase() !== bridgeConstructorData(deployment)) {
      throw new Error("Bridge candidate constructor data does not match the declared endpoint")
    }
    const creation = artifacts.loadCreationCode(candidate.contractName, constructorData)
    if (creation.codeHash !== candidate.creationCodeHash) {
      throw new Error(`Creation code changed for ${candidate.contractName}`)
    }
    let code = await provider.getCode(candidate.candidateAddress)
    const journalPath = resolve(outputRoot, `candidate-${candidate.contractName}.json`)
    let journal = existsSync(journalPath) ? readCandidateJournal(journalPath) : null
    if (journal) {
      if (
        journal.deploymentId !== deployment.deploymentId ||
        (candidate.status === "planned" && journal.planHash !== planHash) ||
        journal.contractName !== candidate.contractName ||
        journal.deployer !== deployer ||
        journal.nonce !== candidate.nonce ||
        journal.candidateAddress !== candidate.candidateAddress ||
        journal.creationCodeHash !== candidate.creationCodeHash
      ) {
        throw new Error(`Candidate journal does not match ${candidate.contractName}`)
      }
      if (journal.transactionHash) await confirmAndWriteCandidate(provider, journalPath, journal)
    } else if (candidate.status === "planned") {
      journal = {
        schemaVersion: 2,
        deploymentId: deployment.deploymentId,
        planHash,
        contractName: candidate.contractName,
        deployer,
        nonce: candidate.nonce,
        candidateAddress: candidate.candidateAddress,
        creationCodeHash: candidate.creationCodeHash,
        status: "prepared",
        broadcastStartBlock: null,
        transactionHash: null,
        receipt: null,
      }
      writeCandidateJournal(journalPath, journal)
    }

    if (journal && !journal.transactionHash && journal.broadcastStartBlock !== null) {
      journal.transactionHash = await findCandidateTransaction(provider, journal)
      if (journal.transactionHash) {
        journal.status = "submitted"
        writeCandidateJournal(journalPath, journal)
        await confirmAndWriteCandidate(provider, journalPath, journal)
      }
    }
    if (code !== "0x" && (!journal || journal.status !== "confirmed" || !journal.transactionHash || !journal.receipt)) {
      throw new Error(
        `Candidate code exists for ${candidate.contractName}, but its reviewed deployment transaction cannot be recovered`
      )
    }
    if (candidate.status === "reused" && code === "0x") {
      throw new Error(`Reusable candidate ${candidate.contractName} has no code at ${candidate.candidateAddress}`)
    }
    if (candidate.status === "planned" && code === "0x") {
      if (!funding?.deployments.some(({address}) => getAddress(address) === candidate.candidateAddress)) {
        throw new Error(`Candidate ${candidate.contractName} requires a current proposer funding preflight`)
      }
      if (!journal) throw new Error(`Candidate journal is unavailable for ${candidate.contractName}`)
      const latestNonce = await provider.getTransactionCount(deployer, "latest")
      const pendingNonce = await provider.getTransactionCount(deployer, "pending")
      if (latestNonce !== candidate.nonce || pendingNonce !== candidate.nonce) {
        throw new Error(
          `Deployer nonces are latest=${latestNonce}, pending=${pendingNonce}, expected=${candidate.nonce}; candidate outcome is unknown and was not retried`
        )
      }
      journal.broadcastStartBlock = await provider.getBlockNumber()
      writeCandidateJournal(journalPath, journal)
      onProgress?.(`Deploying ${candidate.contractName} with Forge`)
      const result = runForgeCandidateDeployment([
        "script",
        "scripts/ReconciliationCodeDeployment.s.sol:ReconciliationCodeDeployment",
        "--sig",
        "deployCode(string,address,bytes)",
        creation.forgeArtifactPath ?? candidate.fullyQualifiedName,
        candidate.candidateAddress,
        constructorData,
        "--rpc-url",
        rpcUrl,
        "--broadcast",
        "--slow",
        "--non-interactive",
        ...artifacts.forgeBuildOptions,
        ...codeSizeLimitArguments(deployment.chainId),
        ...proposerFundingArguments(funding),
      ])
      appendFileSync(
        resolve(outputRoot, `candidate-${candidate.contractName}-foundry.log`),
        `=== Foundry attempt from block ${journal.broadcastStartBlock} ===\n${result.stdout}${result.stderr}\n`,
        {mode: 0o600}
      )
      code = await provider.getCode(candidate.candidateAddress)
      if (result.error || result.status !== 0 || code === "0x") {
        throw new Error(`Foundry deployment failed for ${candidate.contractName}`)
      }
      onProgress?.(`Forge deployment completed for ${candidate.contractName}`)
      journal.transactionHash = await findCandidateTransaction(provider, journal)
      if (!journal.transactionHash) {
        throw new Error(`Could not recover Foundry deployment transaction for ${candidate.contractName}`)
      }
      journal.status = "submitted"
      writeCandidateJournal(journalPath, journal)
      await confirmAndWriteCandidate(provider, journalPath, journal)
      code = await provider.getCode(candidate.candidateAddress)
    }
    if (
      !(await candidateRuntimeMatches(
        provider,
        candidate.candidateAddress,
        candidate.contractName,
        desiredDeployment,
        constructorData
      ))
    ) {
      throw new Error(`Deployed candidate does not match ${candidate.contractName}`)
    }
  }
}
