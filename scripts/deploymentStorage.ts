import {existsSync, mkdirSync, readFileSync} from "node:fs"
import {basename, dirname, join, resolve} from "node:path"
import {isDeepStrictEqual} from "node:util"
import {getAddress, keccak256, toUtf8Bytes} from "ethers"
import {
  assertStorageUpgradeSafe,
  getContractVersion,
  getStorageLayout,
  UpgradeableContractErrorReport,
  type ManifestData,
  type StorageLayout,
} from "@openzeppelin/upgrades-core"
import {getContractReports} from "@openzeppelin/upgrades-core/dist/cli/validate/contract-report"
import {findContract, ReferenceContractNotFound} from "@openzeppelin/upgrades-core/dist/cli/validate/find-contract"
import {withCliDefaults} from "@openzeppelin/upgrades-core/dist/cli/validate/validate-upgrade-safety"
import {
  validateBuildInfoContracts,
  type SourceContract,
} from "@openzeppelin/upgrades-core/dist/cli/validate/validations"
import {convertToWarnings} from "@openzeppelin/upgrades-core/dist/validate/run"
import {writeDeploymentJson} from "./deploymentPromotion"
import type {UpgradeCandidate} from "./upgradeReconciliation"

const root = resolve(__dirname, "..")
const builds = new Map<string, SourceContract[]>()
type BuildProfiles = Record<string, Record<string, {path: string; build_id: string}>>
type ForgeCache = Record<string, {artifacts: Record<string, BuildProfiles>}>
type Candidate = Pick<UpgradeCandidate, "fullyQualifiedName" | "creationCodeHash" | "constructorData" | "contractName">

// Use the pinned OpenZeppelin CLI's validation and report stages separately. The top-level
// validateUpgradeSafety function reads and validates the entire build on every call.
function buildContracts(buildRoot: string, id: string) {
  const file = join(buildRoot, "out/build-info", `${id}.json`)
  let contracts = builds.get(file)
  if (!contracts) {
    const {input, output, solcVersion} = JSON.parse(readFileSync(file, "utf8"))
    const selections = Object.values<Record<string, string[]>>(input.settings.outputSelection)
    if (!solcVersion || !selections.length || selections.some((s) => !s["*"]?.includes("storageLayout")))
      throw new Error(`Expected a full build with storage layouts: ${id}`)
    contracts = validateBuildInfoContracts([{input, output, solcVersion, dirShortName: "build-info"}])
    builds.set(file, contracts)
  }
  return contracts
}

function currentBuild(fullyQualifiedName: string, canonical: boolean) {
  const buildRoot = canonical ? root : join(root, "cache-foundry/reconciliation")
  const cachePath = join(buildRoot, canonical ? "cache-foundry" : "cache", "solidity-files-cache.json")
  const [source, name] = fullyQualifiedName.split(":")
  const files: ForgeCache = JSON.parse(readFileSync(cachePath, "utf8")).files
  const versions = files[source]?.artifacts[name] ?? {}
  const matches = Object.values(versions)
    .flatMap(Object.values)
    .filter(({path}) => path === `${basename(source)}/${name}.json`)
  if (matches.length !== 1) throw new Error(`Expected one current build for ${fullyQualifiedName}`)
  return {
    files,
    contracts: buildContracts(buildRoot, matches[0].build_id),
    artifactPath: join(buildRoot, "out", matches[0].path),
  }
}

export function validateArchive(fullyQualifiedName: string): string {
  const {files, contracts} = currentBuild(fullyQualifiedName, true)
  const options = withCliDefaults({
    requireReference: true,
    unsafeAllow:
      fullyQualifiedName === "contracts/Bridge/Bridge.sol:Bridge"
        ? ["external-library-linking", "constructor", "state-variable-immutable"]
        : ["external-library-linking"],
  })
  function reportFor(sources: SourceContract[]) {
    const dictionary = {"": sources}
    const contract = findContract(fullyQualifiedName, undefined, dictionary, true)
    const [report] = getContractReports(dictionary, options, {contract})
    if (!report.ok) throw new Error(report.explain(false))
    // OpenZeppelin logs warnings separately from the report. Keep the candidate's warnings
    // in its review hash without copying every unrelated reinitializer note in the build.
    const run = contract.validationData
    const warnings = [fullyQualifiedName, ...run[fullyQualifiedName].inherit]
      .flatMap((name) => run[name].errors)
      .filter(({kind}) => convertToWarnings.includes(kind) || options.unsafeAllow.includes(kind))
    return [
      report.explain(false),
      ...warnings.map((warning) => {
        const reason = options.unsafeAllow.includes(warning.kind) ? `unsafeAllow.${warning.kind}` : "Warning"
        return `${reason}: ${new UpgradeableContractErrorReport([warning]).explain(false)}`
      }),
    ].join("\n")
  }
  try {
    return reportFor(contracts)
  } catch (error) {
    // Incremental Foundry builds can put the annotated reference in a separate compilation.
    if (!(error instanceof ReferenceContractNotFound) || error.origin !== fullyQualifiedName) throw error
    const name = error.reference.split(":").pop()!
    const ids = new Set(
      Object.values(files).flatMap(({artifacts}) =>
        Object.values(artifacts[name] ?? {})
          .flatMap(Object.values)
          .map(({build_id}) => build_id)
      )
    )
    if (ids.size !== 1) throw new Error(`Expected one current build for reference ${error.reference}`)
    return reportFor([...contracts, ...buildContracts(root, [...ids][0])])
  }
}

// BankFactory embeds the canonical BeaconProxy, while other candidates use the address-linked build.
function candidateLayout(candidate: Candidate): StorageLayout {
  const {contracts, artifactPath} = currentBuild(candidate.fullyQualifiedName, candidate.contractName === "bankFactory")
  const run = findContract(candidate.fullyQualifiedName, undefined, {"": contracts}, true).validationData
  const version = getContractVersion(run, candidate.fullyQualifiedName)
  const artifact = JSON.parse(readFileSync(artifactPath, "utf8"))
  const bytecode = artifact.bytecode.object
  if (
    keccak256(bytecode) !== `0x${version.withMetadata}` ||
    keccak256(bytecode + candidate.constructorData.slice(2)) !== candidate.creationCodeHash
  )
    throw new Error(`Storage layout build does not match ${candidate.contractName} creation code`)
  return getStorageLayout(run, version)
}

export function layoutFile(chainId: number, implementation: string, deployments = join(root, "deployments")): string {
  return join(deployments, String(chainId), "layouts", `${getAddress(implementation).toLowerCase()}.json`)
}

export function validateDeployedStorage(
  chainId: number,
  implementation: string,
  candidate: Candidate,
  deployments?: string
): string {
  const file = layoutFile(chainId, implementation, deployments)
  let original: StorageLayout | undefined
  if (chainId === 146) {
    const manifest: ManifestData = JSON.parse(readFileSync(join(root, ".openzeppelin/sonic.json"), "utf8"))
    const matches = Object.values(manifest.impls).filter(
      (entry) =>
        entry &&
        [entry.address, ...(entry.allAddresses ?? [])].some(
          (address) => address.toLowerCase() === implementation.toLowerCase()
        )
    )
    if (matches.length > 1) throw new Error(`Ambiguous deployed storage layout for ${implementation}`)
    original = matches[0]?.layout
  }
  if (existsSync(file)) {
    if (original) throw new Error(`Ambiguous deployed storage layout for ${implementation}`)
    original = JSON.parse(readFileSync(file, "utf8"))
  }
  if (!original?.storage?.length) throw new Error(`Missing deployed storage layout for ${implementation}`)
  const updated = candidateLayout(candidate)
  const evidence = `Deployed storage ${implementation}: ${keccak256(toUtf8Bytes(JSON.stringify(original)))}`
  let rename = ""
  if (
    candidate.contractName === "promotions" &&
    Object.values(updated.types).some((type) => type.label === "enum Promotion" && type.members?.[5] === "ANNIV3_2026")
  ) {
    // Only ANNIV3_2026 used ID 5. Keep every other member and its ordinal subject to OZ validation.
    for (const type of Object.values(original.types)) {
      if (type.label === "enum Promotion" && type.members?.[5] === "HOLIDAY4") {
        type.members[5] = "ANNIV3_2026"
        rename = " (Promotion[5]: HOLIDAY4 → ANNIV3_2026)"
      }
    }
  }
  assertStorageUpgradeSafe(original, updated, false)
  return evidence + rename
}

// Resume calls this only after verifying the creation receipts, runtime and active proxy/beacon targets.
export function recordVerifiedLayouts(chainId: number, candidates: Iterable<UpgradeCandidate>, deployments?: string) {
  for (const candidate of candidates) {
    if (candidate.kind !== "beacon" && candidate.kind !== "uups") continue
    const file = layoutFile(chainId, candidate.candidateAddress, deployments)
    const layout = candidateLayout(candidate)
    if (existsSync(file)) {
      if (!isDeepStrictEqual(JSON.parse(readFileSync(file, "utf8")), JSON.parse(JSON.stringify(layout))))
        throw new Error(`Conflicting verified storage layout for ${candidate.candidateAddress}`)
      continue
    }
    mkdirSync(dirname(file), {recursive: true})
    writeDeploymentJson(file, layout, 0o644)
  }
}
