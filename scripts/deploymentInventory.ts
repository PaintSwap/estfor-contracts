import {createHash} from "crypto"
import {execFileSync} from "child_process"
import {readFileSync} from "fs"
import {resolve} from "path"
import {getAddress, Interface, JsonRpcProvider, keccak256, zeroPadValue} from "ethers"
import {
  ArtifactFingerprint,
  BytecodeComparison,
  compareRuntimeBytecode,
  loadArtifactFingerprint,
} from "./deploymentArtifacts"
import {
  CONTRACT_NAMES,
  ContractKind,
  ContractName,
  DeploymentRegistry,
  EXTERNAL_NAMES,
  hashDeploymentRegistryIntent,
} from "./deploymentRegistry"
import {buildShopPlan, deferShopPlanForUpgrade, hasShopStateGetter} from "./shopReconciliation"
import type {ShopPlan, ShopPlanOptions} from "./shopReconciliation"
import {buildGameDataPlan} from "./gameDataReconciliation"
import type {GameDataPlan} from "./gameDataReconciliation"
import type {DeploymentSimulationResult} from "./deploymentSimulation"
import {
  EIP1967_IMPLEMENTATION_SLOT,
  PLAYERS_IMPLEMENTATIONS,
  UUPS_PROXIABLE_UUID,
  addressFromStorage,
} from "./deploymentSlots"
import {DEFAULT_SAFE_BATCH_LIMITS} from "./reconciliation"
import type {ReconciliationOperation} from "./reconciliation"
import {buildUpgradePlan} from "./upgradeReconciliation"
import type {UpgradeCandidate, UpgradePlan, UpgradePlanOptions} from "./upgradeReconciliation"
import {verifyDeploymentWiring} from "./deploymentWiring"
import {DEPLOYMENT_GAS_MULTIPLIER} from "./deploymentFunding"

const readInterface = new Interface([
  "function owner() view returns (address)",
  "function implementation() view returns (address)",
  "function proxiableUUID() view returns (bytes32)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
])

export type FindingSeverity = "error" | "warning"

export interface Finding {
  severity: FindingSeverity
  code: string
  subject: string
  message: string
}

export interface CodeInventory {
  address: string
  codeSize: number
  codeHash: string
}

export interface ImplementationInventory extends CodeInventory {
  slot: string
  proxiableUUID: string | null
  artifact: Omit<ArtifactFingerprint, "runtime" | "metadataStart">
  comparison: BytecodeComparison
  legacyManifest: {implementationFound: boolean}
}

export interface ContractInventory extends CodeInventory {
  name: ContractName
  kind: ContractKind
  initializedVersion: number | null
  owner: string | null
  ownerMatchesAuthority: boolean | null
  implementation: ImplementationInventory | null
  legacyManifest: {proxyFound: boolean | null}
}

export interface DeploymentPlan {
  schemaVersion: 5
  mode: "read-only"
  deploymentId: string
  chainId: number
  networkFingerprint: {genesisHash: string}
  profile: string
  authority: {type: "safe"; address: string; codeHash: string; owners: string[]; threshold: number}
  observationBlock: {number: number; hash: string}
  inputs: {
    registryIntentHash: string
    sourceDataHash: string
    gitRevision: string
    openZeppelinManifestHash: string
  }
  execution: {safeBatchLimits: {maxOperations: number; maxGas: string}}
  contracts: ContractInventory[]
  externals: Array<CodeInventory & {name: string}>
  domains: Array<{name: string; policy: "managed" | "observed" | "unmanaged"; reason: string}>
  upgrades: UpgradePlan
  shop: ShopPlan
  gameData: GameDataPlan
  operations: ReconciliationOperation[]
  pendingOperationIds: string[]
  pendingCandidates: UpgradeCandidate[]
  simulation: DeploymentSimulationResult | {status: "blocked"; reasons: string[]} | null
  findings: Finding[]
  summary: {
    contracts: number
    externals: number
    errors: number
    warnings: number
    implementationClassifications: Record<string, number>
    domainPolicies: Record<"managed" | "observed" | "unmanaged", number>
  }
  planHash: string
}

export interface DeploymentPlanOptions extends ShopPlanOptions, UpgradePlanOptions {
  maxSafeOperations?: number
  maxSafeGas?: bigint
  maxGameDataChanges?: number
  maxGameDataRemovals?: number
}

interface LegacyManifest {
  proxies?: Array<{address?: string}>
  impls?: Record<string, {address?: string}>
}

const DOMAINS: DeploymentPlan["domains"] = [
  {
    name: "deployment-infrastructure",
    policy: "managed",
    reason: "Validated UUPS and beacon implementations are reconciled through deployer candidates and Safe upgrades",
  },
  {
    name: "items",
    policy: "unmanaged",
    reason: "Contract reads and bounded uint16 key discovery are ready; the deployment adapter is not implemented",
  },
  {
    name: "quests",
    policy: "unmanaged",
    reason:
      "Quest, minimum-requirement, and bounded uint16 key reads are ready; the deployment adapter is not implemented",
  },
  {
    name: "world-actions",
    policy: "unmanaged",
    reason: "Action and choice reads are ready, but action deletion and the deployment adapter are unavailable",
  },
  {name: "shop", policy: "managed", reason: "Buyable prices and unsellable flags are reconciled exactly"},
  {
    name: "orderbook-token-constraints",
    policy: "unmanaged",
    reason: "Desired keys are readable, but arbitrary uint256 keys have no complete discovery or removal",
  },
  {
    name: "clan-tiers",
    policy: "unmanaged",
    reason: "Tier reads and complete uint8 discovery are ready, but removal and the deployment adapter are unavailable",
  },
  {
    name: "instant-actions",
    policy: "unmanaged",
    reason: "Contract reads, finite-type discovery, and mutations are ready; the deployment adapter is not implemented",
  },
  {
    name: "instant-vrf-actions",
    policy: "unmanaged",
    reason: "Action and strategy data reads are ready; the deployment adapter is not implemented",
  },
  {
    name: "passive-actions",
    policy: "unmanaged",
    reason: "Action and reward reads are ready, but removal and the deployment adapter are unavailable",
  },
  {
    name: "cosmetics",
    policy: "unmanaged",
    reason:
      "Contract reads, bounded uint16 discovery, and mutations are ready; the deployment adapter is not implemented",
  },
  {
    name: "avatars",
    policy: "unmanaged",
    reason: "Known IDs are readable and writable, but arbitrary uint256 setter keys have no complete discovery",
  },
  {
    name: "xp-threshold-rewards",
    policy: "unmanaged",
    reason: "Configured rewards are completely readable, but removal and the deployment adapter are unavailable",
  },
  {
    name: "full-attire-bonuses",
    policy: "unmanaged",
    reason: "Finite Skill-key reads are ready, but stale-value removal and the deployment adapter are unavailable",
  },
  {
    name: "daily-and-weekly-rewards",
    policy: "unmanaged",
    reason: "Desired tiers are readable, but arbitrary uint256 tier keys prevent complete stale-pool discovery",
  },
  {
    name: "base-pets",
    policy: "unmanaged",
    reason:
      "Metadata and bounded uint24 discovery are ready, but removal and enhancement-skill changes are unavailable and no adapter exists",
  },
  {
    name: "raids",
    policy: "unmanaged",
    reason:
      "Combat IDs and known base raids are readable, but arbitrary uint256 base-raid keys are not fully discoverable, removal is unavailable, and no adapter exists",
  },
  {
    name: "territories",
    policy: "unmanaged",
    reason:
      "Configuration is readable after runtime normalization, but removed ID gaps cannot be restored, the skill setter appends, and no adapter exists",
  },
  {
    name: "pvp-battle-skills",
    policy: "unmanaged",
    reason: "Skills and comparison count are readable, but the setter appends and no deployment adapter exists",
  },
  {
    name: "locked-vault-battle-skills",
    policy: "unmanaged",
    reason: "Skills are readable, but the setter appends and no deployment adapter exists",
  },
  {
    name: "promotions",
    policy: "unmanaged",
    reason: "Finite Promotion-key reads and mutations exist, but desired data is not centralized and no adapter exists",
  },
  {
    name: "activity-point-calculations",
    policy: "unmanaged",
    reason:
      "Finite ActivityType-key reads and writes are ready, but desired data is not centralized and no adapter exists",
  },
  {
    name: "global-events",
    policy: "unmanaged",
    reason:
      "Configuration reads and reversible disabling exist, but historical scripts do not define one canonical release schedule",
  },
  {
    name: "black-market-collections",
    policy: "unmanaged",
    reason:
      "Configuration-only edits exist, but managed collection IDs and release intent must be separated from initial stock/activity",
  },
  {
    name: "session-subsidy-limits",
    policy: "unmanaged",
    reason: "Desired keys are readable, but arbitrary contract-selector keys have no complete stale-entry discovery",
  },
  {
    name: "shop-supporter-packs",
    policy: "unmanaged",
    reason: "Inventory-preserving configuration APIs exist, but canonical pack IDs and fixed schedules must be defined",
  },
]

function sha256(value: string | Buffer): string {
  return `0x${createHash("sha256").update(value).digest("hex")}`
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (value !== null && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`)
      .join(",")}}`
  }
  return JSON.stringify(value)
}

export function hashPlan(plan: Omit<DeploymentPlan, "planHash">): string {
  return sha256(canonical(plan))
}

function codeInventory(address: string, code: string): CodeInventory {
  return {address: getAddress(address), codeSize: (code.length - 2) / 2, codeHash: keccak256(code)}
}

async function callAddress(
  provider: JsonRpcProvider,
  address: string,
  signature: string,
  blockTag: number
): Promise<string> {
  const data = readInterface.encodeFunctionData(signature)
  const result = await provider.call({to: address, data, blockTag})
  return getAddress(readInterface.decodeFunctionResult(signature, result)[0])
}

async function callBytes32(
  provider: JsonRpcProvider,
  address: string,
  signature: string,
  blockTag: number
): Promise<string> {
  const data = readInterface.encodeFunctionData(signature)
  const result = await provider.call({to: address, data, blockTag})
  return readInterface.decodeFunctionResult(signature, result)[0]
}

async function inventoryImplementation(
  provider: JsonRpcProvider,
  deployment: DeploymentRegistry,
  name: ContractName,
  address: string,
  slot: string,
  blockTag: number,
  manifestImplementations: Set<string>,
  findings: Finding[]
): Promise<ImplementationInventory> {
  const code = await provider.getCode(address, blockTag)
  if (code === "0x")
    findings.push({
      severity: "error",
      code: "IMPLEMENTATION_NO_CODE",
      subject: name,
      message: `No code at implementation ${address}`,
    })
  let proxiableUUID: string | null = null
  if (deployment.contracts[name].kind === "uups") {
    try {
      proxiableUUID = await callBytes32(provider, address, "proxiableUUID", blockTag)
      if (proxiableUUID.toLowerCase() !== UUPS_PROXIABLE_UUID) {
        findings.push({
          severity: "error",
          code: "INVALID_PROXIABLE_UUID",
          subject: name,
          message: `Implementation returned ${proxiableUUID}`,
        })
      }
    } catch {
      findings.push({
        severity: "error",
        code: "PROXIABLE_UUID_READ_FAILED",
        subject: name,
        message: "Could not read proxiableUUID() from the implementation",
      })
    }
  }
  const artifact = loadArtifactFingerprint(name)
  const comparison = compareRuntimeBytecode(code, address, artifact, deployment)
  const implementationFound = manifestImplementations.has(address.toLowerCase())
  if (!implementationFound)
    findings.push({
      severity: "warning",
      code: "IMPLEMENTATION_NOT_IN_LEGACY_MANIFEST",
      subject: name,
      message: `${address} is not in .openzeppelin/sonic.json`,
    })
  const {runtime: _runtime, metadataStart: _metadataStart, ...reportedArtifact} = artifact
  return {
    ...codeInventory(address, code),
    slot,
    proxiableUUID,
    artifact: reportedArtifact,
    comparison,
    legacyManifest: {implementationFound},
  }
}

async function inventoryContract(
  provider: JsonRpcProvider,
  deployment: DeploymentRegistry,
  name: ContractName,
  blockTag: number,
  manifestProxies: Set<string>,
  manifestImplementations: Set<string>,
  findings: Finding[],
  observedAddress?: string
): Promise<ContractInventory> {
  const tracked = deployment.contracts[name]
  const address = getAddress(observedAddress ?? tracked.address)
  const code = await provider.getCode(address, blockTag)
  if (code === "0x")
    findings.push({severity: "error", code: "CONTRACT_NO_CODE", subject: name, message: `No code at ${address}`})

  let owner: string | null = null
  let ownerMatchesAuthority: boolean | null = null
  let implementation: ImplementationInventory | null = null
  let proxyFound: boolean | null = null
  if (tracked.kind === "uups" || tracked.kind === "beacon") {
    try {
      owner = await callAddress(provider, address, "owner", blockTag)
      ownerMatchesAuthority = owner === getAddress(deployment.authority.address)
      if (!ownerMatchesAuthority)
        findings.push({
          severity: "error",
          code: "OWNER_MISMATCH",
          subject: name,
          message: `Owner ${owner} is not tracked Safe ${getAddress(deployment.authority.address)}`,
        })
    } catch {
      findings.push({
        severity: "error",
        code: "OWNER_READ_FAILED",
        subject: name,
        message: `Could not read owner() at ${address}`,
      })
    }
  }
  if (tracked.kind === "uups") {
    const stored = await provider.getStorage(address, EIP1967_IMPLEMENTATION_SLOT, blockTag)
    const implementationAddress = addressFromStorage(stored)
    if (implementationAddress === getAddress(zeroPadValue("0x00", 20))) {
      findings.push({
        severity: "error",
        code: "EMPTY_IMPLEMENTATION_SLOT",
        subject: name,
        message: "EIP-1967 implementation slot is empty",
      })
    }
    implementation = await inventoryImplementation(
      provider,
      deployment,
      name,
      implementationAddress,
      EIP1967_IMPLEMENTATION_SLOT,
      blockTag,
      manifestImplementations,
      findings
    )
    proxyFound = manifestProxies.has(address.toLowerCase())
    if (!proxyFound)
      findings.push({
        severity: "warning",
        code: "PROXY_NOT_IN_LEGACY_MANIFEST",
        subject: name,
        message: `${address} is not in .openzeppelin/sonic.json`,
      })
  } else if (tracked.kind === "beacon") {
    const implementationAddress = await callAddress(provider, address, "implementation", blockTag)
    implementation = await inventoryImplementation(
      provider,
      deployment,
      name,
      implementationAddress,
      "beacon.implementation()",
      blockTag,
      manifestImplementations,
      findings
    )
  } else {
    const artifact = loadArtifactFingerprint(name)
    const comparison = compareRuntimeBytecode(code, address, artifact, deployment)
    const {runtime: _runtime, metadataStart: _metadataStart, ...reportedArtifact} = artifact
    implementation = {
      ...codeInventory(address, code),
      slot: "tracked-address",
      proxiableUUID: null,
      artifact: reportedArtifact,
      comparison,
      legacyManifest: {implementationFound: manifestImplementations.has(address.toLowerCase())},
    }
  }
  return {
    ...codeInventory(address, code),
    name,
    kind: tracked.kind,
    initializedVersion: tracked.reinitializer?.onchainVersion ?? null,
    owner,
    ownerMatchesAuthority,
    implementation,
    legacyManifest: {proxyFound},
  }
}

export async function buildDeploymentPlan(
  provider: JsonRpcProvider,
  deployment: DeploymentRegistry,
  requestedBlock?: number,
  options: DeploymentPlanOptions = {}
): Promise<DeploymentPlan> {
  options.onProgress?.("Checking RPC chain identity")
  const network = await provider.getNetwork()
  if (network.chainId !== BigInt(deployment.chainId))
    throw new Error(`RPC chain ID ${network.chainId} does not match deployment chain ID ${deployment.chainId}`)
  const genesis = await provider.getBlock(0)
  if (!genesis?.hash || genesis.hash.toLowerCase() !== deployment.networkFingerprint.genesisHash.toLowerCase()) {
    throw new Error("RPC network fingerprint does not match deployment registry")
  }
  const block = await provider.getBlock(requestedBlock ?? "latest")
  if (!block?.hash) throw new Error("Could not resolve observation block")
  if (block.number < deployment.deploymentBlock)
    throw new Error(`Observation block ${block.number} predates deployment block ${deployment.deploymentBlock}`)
  options.onProgress?.(`Using observation block ${block.number}`)

  const manifestPath = resolve(__dirname, "../.openzeppelin/sonic.json")
  const manifestRaw = readFileSync(manifestPath)
  const manifest = JSON.parse(manifestRaw.toString()) as LegacyManifest
  const manifestProxies = new Set(
    (manifest.proxies ?? []).flatMap(({address}) => (address ? [address.toLowerCase()] : []))
  )
  const manifestImplementations = new Set(
    Object.values(manifest.impls ?? {}).flatMap(({address}) => (address ? [address.toLowerCase()] : []))
  )
  const findings: Finding[] = []

  const safeAddress = getAddress(deployment.authority.address)
  options.onProgress?.("Reading Safe authority owners and threshold")
  const safeCode = await provider.getCode(safeAddress, block.number)
  if (safeCode === "0x") throw new Error(`Tracked Safe has no code at observation block ${block.number}`)
  const ownersResult = await provider.call({
    to: safeAddress,
    data: readInterface.encodeFunctionData("getOwners"),
    blockTag: block.number,
  })
  const owners = (readInterface.decodeFunctionResult("getOwners", ownersResult)[0] as string[]).map(getAddress).sort()
  const thresholdResult = await provider.call({
    to: safeAddress,
    data: readInterface.encodeFunctionData("getThreshold"),
    blockTag: block.number,
  })
  const threshold = Number(readInterface.decodeFunctionResult("getThreshold", thresholdResult)[0])
  if (threshold < 2 || owners.length < threshold) throw new Error("Tracked authority is not a multisignature Safe")

  const playersAddress = deployment.contracts.players.address
  options.onProgress?.("Reading Players implementation slots")
  const playersImplementations = new Map<ContractName, string>(
    await Promise.all(
      PLAYERS_IMPLEMENTATIONS.map(
        async ({name, slot}) =>
          [name, addressFromStorage(await provider.getStorage(playersAddress, slot, block.number))] as const
      )
    )
  )
  const contracts: ContractInventory[] = []
  for (const [index, name] of CONTRACT_NAMES.entries()) {
    options.onProgress?.(`Inventorying contract ${name} (${index + 1}/${CONTRACT_NAMES.length})`)
    contracts.push(
      await inventoryContract(
        provider,
        deployment,
        name,
        block.number,
        manifestProxies,
        manifestImplementations,
        findings,
        playersImplementations.get(name)
      )
    )
  }
  const externals = []
  for (const [index, name] of EXTERNAL_NAMES.entries()) {
    options.onProgress?.(`Inventorying external ${name} (${index + 1}/${EXTERNAL_NAMES.length})`)
    const address = getAddress(deployment.externals[name])
    const code = await provider.getCode(address, block.number)
    if (code === "0x")
      findings.push({severity: "error", code: "EXTERNAL_NO_CODE", subject: name, message: `No code at ${address}`})
    externals.push({name, ...codeInventory(address, code)})
  }
  options.onProgress?.("Building upgrade plan")
  const upgrades = await buildUpgradePlan(
    provider,
    deployment,
    block.number,
    contracts.flatMap((contract) =>
      contract.implementation
        ? [
            {
              name: contract.name,
              kind: contract.kind,
              address: contract.address,
              implementationAddress: contract.implementation.address,
              classification: contract.implementation.comparison.classification,
            },
          ]
        : []
    ),
    options
  )
  options.onProgress?.("Verifying deployment wiring")
  for (const failure of await verifyDeploymentWiring(provider, deployment, block.number)) {
    findings.push({severity: "error", code: "WIRING_MISMATCH", subject: "infrastructure", message: failure})
  }
  for (const reason of upgrades.blockedReasons) {
    findings.push({
      severity: "error",
      code: "IMPLEMENTATION_UPGRADE_BLOCKED",
      subject: "infrastructure",
      message: reason,
    })
  }
  const shopUpgrade = upgrades.operations.find(({contractName}) => contractName === "shop")
  const shopInventory = contracts.find(({name}) => name === "shop")
  const shopImplementationCode = shopInventory?.implementation
    ? await provider.getCode(shopInventory.implementation.address, block.number)
    : "0x"
  const shop =
    shopUpgrade && !hasShopStateGetter(shopImplementationCode)
      ? deferShopPlanForUpgrade(deployment, options)
      : await buildShopPlan(provider, deployment, block.number, options)
  if (shopUpgrade) {
    for (const operation of shop.operations) operation.dependencies.push(shopUpgrade.id)
  }
  for (const reason of shop.blockedReasons) {
    findings.push({severity: "error", code: "SHOP_CHANGE_BLOCKED", subject: "shop", message: reason})
  }
  const gameData = await buildGameDataPlan(provider, deployment, block.number, upgrades.operations, {
    allowRemovals: options.allowRemovals,
    maxChangedItems: options.maxGameDataChanges,
    maxRemovals: options.maxGameDataRemovals,
    onProgress: options.onProgress,
  })
  for (const reason of gameData.blockedReasons) {
    findings.push({severity: "error", code: "GAME_DATA_CHANGE_BLOCKED", subject: "game-data", message: reason})
  }
  const implemented = new Set(gameData.domains.map(({domain}) => domain))
  const domains: DeploymentPlan["domains"] = [
    ...DOMAINS.filter(
      ({name}) => !implemented.has(name) && !["daily-and-weekly-rewards", "orderbook-token-constraints"].includes(name)
    ),
    ...gameData.domains.map((domain) => ({
      name: domain.domain,
      policy: domain.readStatus === "available" ? ("managed" as const) : ("unmanaged" as const),
      reason: `${domain.readStatus}; ${domain.policy}; discovery ${domain.completeness}. ${(domain.notes ?? []).join(
        " "
      )}`,
    })),
  ]
  options.onProgress?.(
    `Deployment plan built with ${upgrades.candidates.length} candidates and ${
      upgrades.operations.length + shop.operations.length + gameData.operations.length
    } operations`
  )

  const classifications: Record<string, number> = {}
  for (const contract of contracts) {
    if (!contract.implementation) continue
    const classification = contract.implementation.comparison.classification
    classifications[classification] = (classifications[classification] ?? 0) + 1
  }
  const withoutHash: Omit<DeploymentPlan, "planHash"> = {
    schemaVersion: 5,
    mode: "read-only",
    deploymentId: deployment.deploymentId,
    chainId: deployment.chainId,
    networkFingerprint: deployment.networkFingerprint,
    profile: deployment.profile,
    authority: {type: "safe", address: safeAddress, codeHash: keccak256(safeCode), owners, threshold},
    observationBlock: {number: block.number, hash: block.hash},
    inputs: {
      registryIntentHash: hashDeploymentRegistryIntent(deployment),
      sourceDataHash: sha256(
        canonical({shop: shop.desired, gameData: gameData.domains.map(({domain, desired}) => ({domain, desired}))})
      ),
      gitRevision: execFileSync("git", ["rev-parse", "HEAD"], {encoding: "utf8"}).trim(),
      openZeppelinManifestHash: sha256(manifestRaw),
    },
    execution: {
      safeBatchLimits: {
        maxOperations: options.maxSafeOperations ?? DEFAULT_SAFE_BATCH_LIMITS.maxOperations,
        maxGas: (options.maxSafeGas ?? DEFAULT_SAFE_BATCH_LIMITS.maxGas).toString(),
      },
    },
    contracts,
    externals,
    domains,
    upgrades,
    shop,
    gameData,
    operations: [...upgrades.operations, ...shop.operations, ...gameData.operations],
    pendingOperationIds: [],
    pendingCandidates: [],
    simulation: null,
    findings,
    summary: {
      contracts: contracts.length,
      externals: externals.length,
      errors: findings.filter(({severity}) => severity === "error").length,
      warnings: findings.filter(({severity}) => severity === "warning").length,
      implementationClassifications: Object.fromEntries(
        Object.entries(classifications).sort(([a], [b]) => a.localeCompare(b))
      ),
      domainPolicies: {
        managed: domains.filter(({policy}) => policy === "managed").length,
        observed: domains.filter(({policy}) => policy === "observed").length,
        unmanaged: domains.filter(({policy}) => policy === "unmanaged").length,
      },
    },
  }
  return {...withoutHash, planHash: hashPlan(withoutHash)}
}

export function buildRemainderPlan(plan: DeploymentPlan, pendingOperationIds: ReadonlySet<string>): DeploymentPlan {
  const allPendingOperationIds = [...new Set([...plan.pendingOperationIds, ...pendingOperationIds])].sort()
  const allPendingOperationIdSet = new Set(allPendingOperationIds)
  const keepOperation = ({id}: ReconciliationOperation) => !allPendingOperationIdSet.has(id)
  const upgradeOperations = plan.upgrades.operations.filter(keepOperation)
  const upgradeOperationIds = new Set(upgradeOperations.map(({id}) => id))
  const requiredCandidates = new Set(
    plan.upgrades.candidates
      .filter(({operationId}) => operationId !== null && upgradeOperationIds.has(operationId))
      .map(({contractName}) => contractName)
  )
  const candidatesByName = new Map(plan.upgrades.candidates.map((candidate) => [candidate.contractName, candidate]))
  const addDependencies = (contractName: ContractName): void => {
    const candidate = candidatesByName.get(contractName)
    if (!candidate) return
    for (const dependency of candidate.libraryDependencies) {
      if (requiredCandidates.has(dependency)) continue
      requiredCandidates.add(dependency)
      addDependencies(dependency)
    }
  }
  for (const contractName of [...requiredCandidates]) addDependencies(contractName)
  const activeCandidates = plan.upgrades.candidates.filter(({contractName}) => requiredCandidates.has(contractName))
  const pendingCandidates = [
    ...new Map(
      [...plan.pendingCandidates, ...plan.upgrades.candidates]
        .filter(({contractName}) => !requiredCandidates.has(contractName))
        .map((candidate) => [candidate.contractName, candidate])
    ).values(),
  ]

  return {
    ...plan,
    upgrades: {
      ...plan.upgrades,
      operations: upgradeOperations,
      candidates: activeCandidates,
    },
    shop: {...plan.shop, operations: plan.shop.operations.filter(keepOperation)},
    gameData: {
      ...plan.gameData,
      operations: plan.gameData.operations.filter(keepOperation),
      domains: plan.gameData.domains.map((domain) => ({
        ...domain,
        operations: domain.operations.filter(keepOperation),
        pendingKeys: [
          ...new Set([
            ...(domain.pendingKeys ?? []),
            ...domain.operations.filter((op) => !keepOperation(op)).map((op) => op.resource),
          ]),
        ],
      })),
    },
    operations: plan.operations.filter(keepOperation),
    pendingOperationIds: allPendingOperationIds,
    pendingCandidates,
    simulation: null,
  }
}

export function renderFindings(findings: Finding[]): string {
  if (findings.length === 0) return "No findings."
  const renderSeverity = (severity: FindingSeverity): string[] => {
    const matching = findings.filter((finding) => finding.severity === severity)
    if (matching.length === 0) return []
    return [
      `${severity === "error" ? "Errors" : "Warnings"}:`,
      ...matching.map(({code, subject, message}) => `- ${code} (${subject}): ${message}`),
    ]
  }
  return [...renderSeverity("error"), ...renderSeverity("warning")].join("\n")
}

export function renderPlanMarkdown(plan: DeploymentPlan): string {
  const simulated = plan.simulation?.status === "passed" ? plan.simulation : null
  const deployments = simulated?.candidateDeployments ?? []
  const hasGasEstimates = deployments.length > 0 && deployments.every(({estimatedGas}) => estimatedGas !== undefined)
  const gasLines = hasGasEstimates
    ? [
        "## Gas estimates",
        "",
        `- Candidate deployment gas: ${deployments.reduce(
          (total, {estimatedGas}) => total + BigInt(estimatedGas!),
          0n
        )}`,
        `- Safe target-call gas: ${simulated!.calls.reduce(
          (total, {estimatedGas}) => total + BigInt(estimatedGas),
          0n
        )} (excludes Safe execution overhead)`,
        `- Apply checks proposer funding at current fees with a ${
          DEPLOYMENT_GAS_MULTIPLIER - 100
        }% deployment gas allowance. Safe execution is separate.`,
        "",
        "| Candidate | Deployment gas |",
        "| --- | ---: |",
        ...deployments.map(({contractName, estimatedGas}) => `| ${contractName} | ${estimatedGas} |`),
        "",
      ]
    : []
  const lines = [
    `# Deployment inventory: ${plan.deploymentId}`,
    "",
    `- Chain: ${plan.chainId}`,
    `- Observation block: ${plan.observationBlock.number} (${plan.observationBlock.hash})`,
    `- Plan hash: \`${plan.planHash}\``,
    `- Findings: ${plan.summary.errors} errors, ${plan.summary.warnings} warnings`,
    `- Operations: ${plan.operations.length} (read-only; simulated only)`,
    `- Simulation: ${plan.simulation?.status ?? "not run"}`,
    "",
    "## Implementation classifications",
    "",
    "| Classification | Count |",
    "| --- | ---: |",
    ...Object.entries(plan.summary.implementationClassifications).map(
      ([classification, count]) => `| ${classification} | ${count} |`
    ),
    "",
    "## Findings",
    "",
    ...(plan.findings.length === 0
      ? ["No findings."]
      : plan.findings.map(
          (finding) =>
            `- **${finding.severity.toUpperCase()} ${finding.code}** (${finding.subject}): ${finding.message}`
        )),
    "",
    "## Shop reconciliation",
    "",
    `- Current state: ${
      plan.shop.readStatus === "available"
        ? "paginated `getShopItemStates` reads at the observation block"
        : "deferred until the introspection upgrade executes"
    }`,
    `- Buyable items: ${plan.shop.changes.buyableItems.add.length} add, ${plan.shop.changes.buyableItems.update.length} update, ${plan.shop.changes.buyableItems.remove.length} remove, ${plan.shop.changes.buyableItems.noOp.length} no-op`,
    `- Unsellable flags: ${plan.shop.changes.unsellableItems.add.length} add, ${plan.shop.changes.unsellableItems.remove.length} remove, ${plan.shop.changes.unsellableItems.noOp.length} no-op`,
    `- Change limits: ${plan.shop.limits.changedItems}/${plan.shop.limits.maxChangedItems} items, ${plan.shop.limits.removals}/${plan.shop.limits.maxRemovals} removals, ${plan.shop.limits.aggregatePriceChange}/${plan.shop.limits.maxAggregatePriceChange} aggregate price change`,
    "",
    "### Removals",
    "",
    ...(plan.shop.changes.buyableItems.remove.length === 0 && plan.shop.changes.unsellableItems.remove.length === 0
      ? ["No removals."]
      : [
          ...plan.shop.changes.buyableItems.remove.map(({tokenId, price}) => `- Buyable item ${tokenId} at ${price}`),
          ...plan.shop.changes.unsellableItems.remove.map((tokenId) => `- Unsellable flag ${tokenId}`),
        ]),
    "",
    "## Game data reconciliation",
    "",
    "| Domain | Read status | Policy / discovery | Add | Update | Remove |",
    "| --- | --- | --- | ---: | ---: | ---: |",
    ...plan.gameData.domains.map(
      (d) =>
        `| ${d.domain} | ${d.readStatus} | ${d.policy} / ${d.completeness} | ${d.changes.add.length} | ${d.changes.update.length} | ${d.changes.remove.length} |`
    ),
    "",
    ...plan.gameData.domains.flatMap((d) => [
      ...(d.notes ?? []).map((note) => `- **${d.domain}:** ${note}`),
      ...(d.pendingKeys?.length
        ? [
            `- **${d.domain}:** ${d.pendingKeys.length} keys await pending Safe calls; their final postconditions are not verified by this remainder plan.`,
          ]
        : []),
    ]),
    "",
    ...gasLines,
    "## Implementation upgrades",
    "",
    ...(plan.upgrades.candidates.length === 0
      ? ["No validated implementation candidates."]
      : plan.upgrades.candidates.map(
          (candidate) =>
            `- **${candidate.contractName}**: ${candidate.currentImplementation} → ${candidate.candidateAddress} (${candidate.status}, nonce ${candidate.nonce})`
        )),
    "",
    "## Contracts",
    "",
    "| Name | Kind | Address | Owner aligned | Implementation | Classification |",
    "| --- | --- | --- | --- | --- | --- |",
    ...plan.contracts.map(
      (contract) =>
        `| ${contract.name} | ${contract.kind} | \`${contract.address}\` | ${
          contract.ownerMatchesAuthority === null ? "n/a" : contract.ownerMatchesAuthority ? "yes" : "no"
        } | ${contract.implementation ? `\`${contract.implementation.address}\`` : "n/a"} | ${
          contract.implementation?.comparison.classification ?? "n/a"
        } |`
    ),
    "",
    "## Externals",
    "",
    "| Name | Address | Code bytes | Code hash |",
    "| --- | --- | ---: | --- |",
    ...plan.externals.map(
      (external) => `| ${external.name} | \`${external.address}\` | ${external.codeSize} | \`${external.codeHash}\` |`
    ),
    "",
    "## Domain policies",
    "",
    "| Domain | Policy | Reason |",
    "| --- | --- | --- |",
    ...plan.domains.map(({name, policy, reason}) => `| ${name} | ${policy} | ${reason} |`),
    "",
  ]
  return `${lines.join("\n")}\n`
}
