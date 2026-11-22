import {readFileSync, readdirSync} from "fs"
import {join, resolve} from "path"
import {getAddress, zeroPadValue} from "ethers"
import {compareRuntimeBytecode, type ArtifactFingerprint, type BytecodeComparison} from "./deploymentArtifacts"
import type {ContractName, DeploymentRegistry} from "./deploymentRegistry"

const BRIDGE_SOURCE = "contracts/Bridge/Bridge.sol"
const SONIC_GENESIS = "0x411c75a1b1c2f2f458bcf243e7743d114e0117a4233cc13d91e7efc8fe8b0f3b"
// The legacy manifest tracks both proxies but does not store constructor arguments.
// The Sonic branches of deploy.ts and deployUpgrade.ts specify the same endpoint.
const SONIC_ENDPOINT = "0x6F475642a6e85809B1c36Fa62763669b1b48DD5B"
const declarations = {
  endpoint: {
    source: "node_modules/@layerzerolabs/oapp-evm-upgradeable/contracts/oapp/OAppCoreUpgradeable.sol",
    contract: "OAppCoreUpgradeable",
    name: "endpoint",
  },
  self: {
    source: "node_modules/@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol",
    contract: "UUPSUpgradeable",
    name: "__self",
  },
} as const

type ByteRange = ArtifactFingerprint["immutableReferences"][number]
type ImmutableGroups = Record<keyof typeof declarations, ByteRange[]>

type AstNode = {
  id: number
  nodeType: string
  name?: string
  nodes?: AstNode[]
  linearizedBaseContracts?: number[]
  mutability?: string
  stateVariable?: boolean
}

type SolcOutput = {
  contracts?: Record<
    string,
    {Bridge?: {evm?: {deployedBytecode?: {object?: string; immutableReferences?: Record<string, ByteRange[]>}}}}
  >
  sources?: Record<string, {ast?: AstNode}>
}

export function bridgeConstructorData(deployment: DeploymentRegistry): string {
  if (
    deployment.chainId !== 146 ||
    deployment.networkFingerprint.genesisHash.toLowerCase() !== SONIC_GENESIS ||
    (deployment.deploymentId !== "sonic-live" && deployment.deploymentId !== "sonic-beta")
  ) {
    throw new Error(`No declared Bridge endpoint for ${deployment.deploymentId}`)
  }
  return zeroPadValue(SONIC_ENDPOINT, 32)
}

function contractNode(output: SolcOutput, source: string, name: string): AstNode | undefined {
  return output.sources?.[source]?.ast?.nodes?.find(
    (node) => node.nodeType === "ContractDefinition" && node.name === name
  )
}

function groupFor(output: SolcOutput, references: Record<string, ByteRange[]>, role: keyof ImmutableGroups) {
  const {source, contract, name} = declarations[role]
  const bridge = contractNode(output, BRIDGE_SOURCE, "Bridge")
  const base = contractNode(output, source, contract)
  if (!base || !bridge?.linearizedBaseContracts?.includes(base.id)) return undefined
  const declaration = base.nodes?.find(
    (node) =>
      node.nodeType === "VariableDeclaration" &&
      node.name === name &&
      node.stateVariable &&
      node.mutability === "immutable"
  )
  return declaration && references[declaration.id]
}

const verifiedGroups = new Map<string, ImmutableGroups>()

function loadGroups(artifact: ArtifactFingerprint, outRoot: string): ImmutableGroups {
  if (artifact.fullyQualifiedName !== `${BRIDGE_SOURCE}:Bridge`) throw new Error("Artifact is not Bridge")
  const key = `${outRoot}:${artifact.runtime}`
  const cached = verifiedGroups.get(key)
  if (cached) return cached

  const runtime = artifact.runtime.slice(2).toLowerCase()
  const buildInfoRoot = join(outRoot, "build-info")
  for (const file of readdirSync(buildInfoRoot).sort()) {
    if (!file.endsWith(".json")) continue
    const raw = readFileSync(join(buildInfoRoot, file), "utf8")
    // Avoid parsing unrelated compiler outputs. Verify the exact Bridge runtime after parsing.
    if (!raw.includes(`"${runtime}"`) && !raw.includes(`"0x${runtime}"`)) continue
    const {output} = JSON.parse(raw) as {output?: SolcOutput}
    const code = output?.contracts?.[BRIDGE_SOURCE]?.Bridge?.evm?.deployedBytecode
    if (!output || code?.object?.replace(/^0x/, "").toLowerCase() !== runtime) continue
    const references = code.immutableReferences ?? {}
    const endpoint = groupFor(output, references, "endpoint")
    const self = groupFor(output, references, "self")
    if (Object.keys(references).length !== 2 || !endpoint?.length || !self?.length || endpoint === self) {
      throw new Error("Bridge must have only the declared endpoint and UUPS self immutable groups")
    }
    const groups = {endpoint, self}
    verifiedGroups.set(key, groups)
    return groups
  }
  throw new Error("No compiler build info matches the Bridge runtime artifact")
}

function expectedImmutables(
  artifact: ArtifactFingerprint,
  address: string,
  deployment: DeploymentRegistry,
  outRoot: string
): ReadonlyMap<number, string> {
  const endpoint = bridgeConstructorData(deployment).toLowerCase()
  const self = zeroPadValue(getAddress(address), 32).toLowerCase()
  const groups = loadGroups(artifact, outRoot)
  const ranges = [
    ...groups.endpoint.map((range) => ({...range, value: endpoint})),
    ...groups.self.map((range) => ({...range, value: self})),
  ].sort((a, b) => a.start - b.start)
  const fingerprintRanges = [...artifact.immutableReferences].sort((a, b) => a.start - b.start)
  const otherRanges = [...artifact.linkReferences, ...artifact.selfAddressReferences]
  const executableEnd = artifact.metadataStart ?? artifact.runtimeSize
  if (
    ranges.length !== fingerprintRanges.length ||
    ranges.some(({start, length}, index) => {
      const end = start + length
      return (
        !Number.isSafeInteger(start) ||
        start < 0 ||
        length !== 32 ||
        end > executableEnd ||
        (index > 0 && start < ranges[index - 1].start + ranges[index - 1].length) ||
        otherRanges.some((other) => start < other.start + other.length && other.start < end) ||
        fingerprintRanges[index].start !== start ||
        fingerprintRanges[index].length !== length ||
        artifact.runtime.slice(2 + start * 2, 2 + end * 2) !== "00".repeat(32)
      )
    })
  ) {
    throw new Error("Unexpected Bridge immutable ranges in the runtime artifact")
  }
  return new Map(ranges.map(({start, value}) => [start, value]))
}

export function compareDeploymentRuntime(
  name: ContractName,
  runtime: string,
  address: string,
  artifact: ArtifactFingerprint,
  deployment: DeploymentRegistry,
  outRoot = resolve(__dirname, "../out")
): BytecodeComparison {
  if (name !== "bridge") return compareRuntimeBytecode(runtime, address, artifact, deployment)

  let expected: ReadonlyMap<number, string>
  try {
    expected = expectedImmutables(artifact, address, deployment, outRoot)
  } catch (error) {
    return {
      classification: "unknown",
      artifactRuntimeHash: artifact.runtimeHash,
      linkedLibraries: [],
      immutables: [],
      selfAddresses: [],
      reason: error instanceof Error ? error.message : String(error),
    }
  }
  return compareRuntimeBytecode(runtime, address, artifact, deployment, expected)
}
