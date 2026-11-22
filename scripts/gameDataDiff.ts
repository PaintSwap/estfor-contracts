import {mkdir, rename, writeFile} from "node:fs/promises"
import {dirname, join, resolve} from "node:path"
import {parseArgs} from "node:util"
import {AbiCoder, FetchRequest, isHexString, JsonRpcProvider, toQuantity} from "ethers"
import {loadDeploymentRegistry, type DeploymentRegistry} from "./deploymentRegistry"
import {
  gameDataContext,
  gameDataInterface,
  type GameDataAdapter,
  type GameDataChange,
  type GameDataContext,
} from "./gameDataAdapter"
import {adaptersFor, diffGameData} from "./gameDataReconciliation"
import {observeReleaseDomain} from "./releaseObservations"

const releaseDomains = new Set(["promotions", "global-events", "shop-supporter-packs"])

function canonicalDomain(domain: string): string {
  return domain === "supporter-packs" ? "shop-supporter-packs" : domain
}

export interface GameDataDiffOptions {
  provider: JsonRpcProvider
  deployment: DeploymentRegistry
  block: number
  domains: readonly string[]
  output: string
}

interface Observation {
  mode: "diagnostic-only"
  deploymentId: string
  profile: DeploymentRegistry["profile"]
  chainId: number
  networkFingerprint: DeploymentRegistry["networkFingerprint"]
  observationBlock: {number: number; hash: string}
}

interface ManagedChange {
  key: string
  action: GameDataChange["action"]
  before: unknown
  after: unknown
  blocker: string | null
}

type DomainResult =
  | {
      status: "available"
      scope: string
      current: Record<string, unknown>
      desired: Record<string, unknown>
      changes: ManagedChange[]
      counts: {
        current: number
        desired: number
        aligned: number
        add: number
        update: number
        remove: number
        blocked: number
      }
    }
  | {
      status: "observed-only"
      scope: string
      current: Record<string, unknown>
      desired: null
      counts: {current: number}
    }
  | {status: "unreadable"; scope?: string; error: string}

export interface GameDataDiffSummary extends Observation {
  status: "complete" | "partial" | "invalidated"
  requestedDomains: readonly string[]
  domains: Array<{domain: string; file: string; status: DomainResult["status"]}>
  error?: string
}

// Never surface dependency exceptions: RPC and filesystem errors can contain credentials.
class DiagnosticError extends Error {}

async function blockHash(provider: JsonRpcProvider, number: number): Promise<string> {
  try {
    // Use send, not getBlock, so that successive checks bypass ethers' provider cache.
    const block = await provider.send("eth_getBlockByNumber", [toQuantity(number), false])
    if (block?.number === toQuantity(number) && typeof block.hash === "string" && isHexString(block.hash, 32)) {
      return block.hash.toLowerCase()
    }
  } catch {
    // Use the same safe error for missing blocks and RPC failures.
  }
  throw new DiagnosticError("Could not verify the requested block hash")
}

async function verifyChain(provider: JsonRpcProvider, deployment: DeploymentRegistry): Promise<void> {
  let chainId: unknown
  try {
    chainId = await provider.send("eth_chainId", [])
  } catch {
    throw new DiagnosticError("Could not verify the RPC chain ID")
  }
  if (chainId !== toQuantity(deployment.chainId))
    throw new DiagnosticError("RPC chain ID does not match the deployment")
  if ((await blockHash(provider, 0)) !== deployment.networkFingerprint.genesisHash.toLowerCase()) {
    throw new DiagnosticError("RPC genesis hash does not match the deployment")
  }
}

function presentRecords(adapter: GameDataAdapter, records: Record<string, string>): Record<string, unknown> {
  const getter = adapter.domain === "avatars" ? "getAvatar" : adapter.domain === "clan-tiers" ? "getTier" : null
  if (getter === null) return records
  const [tuple] = gameDataInterface(adapter.contract).getFunction(getter)!.outputs
  const coder = AbiCoder.defaultAbiCoder()
  return Object.fromEntries(
    Object.entries(records).map(([key, value]) => [key, coder.decode([tuple], value)[0].toObject()])
  )
}

async function readDomain(
  domain: string,
  adapter: GameDataAdapter | undefined,
  ctx: GameDataContext
): Promise<DomainResult> {
  try {
    if (!adapter) {
      const {scope, records} = await observeReleaseDomain(domain, ctx)
      return {
        status: "observed-only",
        scope,
        current: records,
        desired: null,
        counts: {current: Object.keys(records).length},
      }
    }
    const snapshot = await adapter.read(ctx)
    const diff = diffGameData(snapshot)
    const current = presentRecords(adapter, snapshot.current)
    const desired = presentRecords(adapter, snapshot.desired)
    const counts = {
      current: Object.keys(current).length,
      desired: Object.keys(desired).length,
      aligned: 0,
      add: 0,
      update: 0,
      remove: 0,
      blocked: 0,
    }
    const changes = diff.map((change) => {
      const {key, action, before, after} = change
      const mutation = adapter.mutation(change, ctx)
      const blocker = typeof mutation === "string" ? mutation : null
      counts[action]++
      if (blocker !== null) counts.blocked++
      return {
        key,
        action,
        before: before === null ? null : current[key],
        after: after === null ? null : desired[key],
        blocker,
      }
    })
    counts.aligned = counts.desired - counts.add - counts.update
    return {status: "available", scope: adapter.scope, current, desired, changes, counts}
  } catch {
    return {
      status: "unreadable",
      scope: adapter?.scope,
      error: "Could not read or compare this domain at the observation block",
    }
  }
}

async function publishJson(output: string, file: string, value: unknown): Promise<void> {
  const path = join(output, file)
  const temporary = `${path}.tmp`
  try {
    const contents = JSON.stringify(value, (_, entry) => (typeof entry === "bigint" ? entry.toString() : entry), 2)
    await writeFile(temporary, `${contents}\n`, {flag: "wx"})
    await rename(temporary, path)
  } catch {
    throw new DiagnosticError("Could not publish the diagnostic JSON")
  }
}

/** Write each verified domain as it completes. The run is valid only with a non-invalidated summary. */
export async function writeGameDataDiff(options: GameDataDiffOptions): Promise<GameDataDiffSummary> {
  const {provider, deployment, block} = options
  const domains = [...options.domains]
  if (!Number.isSafeInteger(block) || block < 0)
    throw new DiagnosticError("The observation block must be a non-negative safe integer")
  if (block < deployment.deploymentBlock) throw new DiagnosticError("The observation block predates the deployment")
  if (!options.output) throw new DiagnosticError("A new output directory is required")
  const adapters = new Map(adaptersFor(deployment).map((adapter) => [adapter.domain, adapter]))
  if (!domains.length || new Set(domains.map(canonicalDomain)).size !== domains.length) {
    throw new DiagnosticError("Specify one or more distinct domains")
  }
  if (domains.map(canonicalDomain).some((domain) => !adapters.has(domain) && !releaseDomains.has(domain))) {
    throw new DiagnosticError("Requested domain is not a canonical game-data or release domain")
  }

  await verifyChain(provider, deployment)
  const hash = await blockHash(provider, block)
  const observation: Observation = {
    mode: "diagnostic-only",
    deploymentId: deployment.deploymentId,
    profile: deployment.profile,
    chainId: deployment.chainId,
    networkFingerprint: deployment.networkFingerprint,
    observationBlock: {number: block, hash},
  }
  const output = resolve(options.output)
  try {
    await mkdir(dirname(output), {recursive: true})
    await mkdir(output)
  } catch {
    throw new DiagnosticError("Could not create a new output directory; use a path that does not already exist")
  }

  const summary: GameDataDiffSummary = {...observation, status: "complete", requestedDomains: domains, domains: []}
  const ctx = gameDataContext(provider, deployment, block)
  for (const domain of domains) {
    const canonical = canonicalDomain(domain)
    const report = await readDomain(canonical, adapters.get(canonical), ctx)
    try {
      if ((await blockHash(provider, block)) !== hash) throw new DiagnosticError("The observation block hash changed")
    } catch (error) {
      summary.status = "invalidated"
      summary.error = safeMessage(error)
      break
    }
    const file = `${domain}.json`
    await publishJson(output, file, {...observation, domain, ...report})
    summary.domains.push({domain, file, status: report.status})
    if (report.status === "unreadable") summary.status = "partial"
  }
  await publishJson(output, "summary.json", summary)
  return summary
}

const usage =
  "Usage: ts-node scripts/gameDataDiff.ts --deployment ID --domains DOMAIN[,DOMAIN...] --block NUMBER --output DIR (RPC_URL must be set)"

function safeMessage(error: unknown): string {
  return error instanceof DiagnosticError ? error.message : "Game-data diagnostic failed"
}

async function main(): Promise<void> {
  const {values, tokens} = parseArgs({
    options: {
      deployment: {type: "string"},
      domains: {type: "string"},
      block: {type: "string"},
      output: {type: "string"},
      help: {type: "boolean"},
    },
    tokens: true,
  })
  if (values.help) {
    console.log(usage)
    return
  }
  if (
    new Set(tokens.map((token) => token.kind === "option" && token.name)).size !== tokens.length ||
    !values.deployment ||
    !values.domains ||
    !values.block ||
    !/^\d+$/.test(values.block) ||
    !values.output
  ) {
    throw new DiagnosticError(usage)
  }
  const rpcUrl = process.env.RPC_URL
  if (!rpcUrl) throw new DiagnosticError("Set RPC_URL to a read-only RPC endpoint")
  const deployment = loadDeploymentRegistry(values.deployment)
  const request = new FetchRequest(rpcUrl)
  // Cold remote-backed forks can spend more than 30 seconds reading the clan tier ID mapping in one call.
  request.timeout = 120_000
  // writeGameDataDiff verifies the actual RPC identity independently before using this network.
  const provider = new JsonRpcProvider(request, deployment.chainId, {staticNetwork: true, cacheTimeout: -1})
  try {
    const summary = await writeGameDataDiff({
      provider,
      deployment,
      block: Number(values.block),
      domains: values.domains.split(",").map((domain) => domain.trim()),
      output: values.output,
    })
    if (summary.status === "complete") {
      console.log(`Game-data diagnostic complete: ${summary.domains.length} domain reports`)
    } else {
      console.error(
        `Game-data diagnostic ${summary.status}: ${summary.error ?? "one or more domains could not be read"}`
      )
      process.exitCode = 1
    }
  } finally {
    provider.destroy()
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(safeMessage(error))
    process.exitCode = 1
  })
}
