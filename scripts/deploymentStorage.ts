import {existsSync, mkdirSync, readFileSync} from "node:fs"
import {basename, dirname, join, resolve} from "node:path"
import {isDeepStrictEqual} from "node:util"
import {getAddress, keccak256, toUtf8Bytes} from "ethers"
import {
  assertStorageUpgradeSafe,
  getContractVersion,
  getStorageLayout,
  solcInputOutputDecoder,
  validate,
  type ManifestData,
  type StorageLayout,
  type ValidationRunData,
} from "@openzeppelin/upgrades-core"
import {writeDeploymentJson} from "./deploymentPromotion"
import type {UpgradeCandidate} from "./upgradeReconciliation"

const root = resolve(__dirname, "..")
const builds = new Map<string, ValidationRunData>()
type BuildProfiles = Record<string, Record<string, {path: string; build_id: string}>>
type Candidate = Pick<UpgradeCandidate, "fullyQualifiedName" | "creationCodeHash" | "constructorData" | "contractName">

// BankFactory embeds the canonical BeaconProxy, while other candidates use the address-linked build.
function candidateLayout(candidate: Candidate): StorageLayout {
  const canonical = candidate.contractName === "bankFactory"
  const buildRoot = canonical ? root : join(root, "cache-foundry/reconciliation")
  const cachePath = join(buildRoot, canonical ? "cache-foundry" : "cache", "solidity-files-cache.json")
  const [source, name] = candidate.fullyQualifiedName.split(":")
  const cache = JSON.parse(readFileSync(cachePath, "utf8"))
  const versions: BuildProfiles = cache.files[source]?.artifacts[name] ?? {}
  const matches = Object.values(versions)
    .flatMap(Object.values)
    .filter(({path}) => path === `${basename(source)}/${name}.json`)
  if (matches.length !== 1) throw new Error(`Expected one current build for ${candidate.fullyQualifiedName}`)
  const file = join(buildRoot, "out/build-info", `${matches[0].build_id}.json`)
  let run = builds.get(file)
  if (!run) {
    const {input, output, solcVersion} = JSON.parse(readFileSync(file, "utf8"))
    run = validate(output, solcInputOutputDecoder(input, output), solcVersion, input)
    builds.set(file, run)
  }
  const version = getContractVersion(run, candidate.fullyQualifiedName)
  const artifact = JSON.parse(readFileSync(join(buildRoot, "out", matches[0].path), "utf8"))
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
