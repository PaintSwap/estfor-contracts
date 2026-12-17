import {createHash} from "crypto"
import type {JsonRpcProvider} from "ethers"
import {gameDataAdapters} from "./gameDataAdapters"
import {
  diffGameData as discoveryDiff,
  gameDataContext as discoveryContext,
  type GameDataDomainPlan,
  type GameDataRecord,
} from "./gameDataDiscovery"
import {sonicBetaReleases} from "./data/sonicBetaReleases"
import {itemAdapters} from "./gameDataItems"
import {playerAdapters} from "./gameDataPlayer"
import {actionAdapters} from "./gameDataActions"
import {clanAdapters} from "./gameDataClan"
import {adminAdapters, createManagedAdminAdapters, type ManagedAdminManifest} from "./gameDataAdmin"
import {
  canonicalValue,
  gameDataInterface,
  type GameDataAdapter,
  type GameDataChange,
  type GameDataContext,
  type GameDataSnapshot,
} from "./gameDataAdapter"
import type {DeploymentRegistry} from "./deploymentRegistry"
import {mapConcurrent, type ReconciliationOperation} from "./reconciliation"
import {ConfigurationReadError} from "./reconciliationReader"

// Release records require explicit deployment-scoped intent. Never replay historical release scripts.
export const managedAdminManifests: readonly ManagedAdminManifest[] = [sonicBetaReleases]
export function adaptersFor(deployment: DeploymentRegistry): GameDataAdapter[] {
  const manifests = managedAdminManifests.filter(
    (m) => m.profile === deployment.profile && m.deploymentId === deployment.deploymentId
  )
  if (manifests.length > 1) throw new Error(`Expected one admin manifest for ${deployment.deploymentId}`)
  return [
    ...itemAdapters,
    ...actionAdapters,
    ...playerAdapters,
    ...clanAdapters,
    ...adminAdapters,
    ...manifests.flatMap(createManagedAdminAdapters),
  ]
}

const concurrentDomains = 3
type SyncSnapshot = GameDataSnapshot & {discovery?: GameDataDomainPlan}
type SyncAdapter = Omit<GameDataAdapter, "read" | "mutation"> & {
  read(ctx: GameDataContext): Promise<SyncSnapshot>
  mutation?: GameDataAdapter["mutation"]
}

// Sync uses indexed discovery rather than the diagnostic's known-key view. Never give two adapters the same writes.
export function syncAdaptersFor(
  provider: Pick<JsonRpcProvider, "call">,
  deployment: DeploymentRegistry,
  block: number
): SyncAdapter[] {
  const scoped = adaptersFor(deployment)
  const indexed = gameDataAdapters(deployment).filter(
    ({domain}) =>
      [
        "avatars",
        "daily-rewards",
        "weekly-rewards",
        "session-subsidy-selectors",
        "session-subsidy-limits",
        "clan-tiers",
        "raids",
        "raid-combat-actions",
        "base-pets",
        "orderbook-token-constraints:orderbookV2",
      ].includes(domain) || domain.endsWith("-battle-skills")
  )
  const replaced = new Set([
    "daily-and-weekly-rewards",
    "orderbook-token-constraints",
    "base-raids",
    ...indexed.map(({domain}) => domain),
  ])
  const records = (rows: GameDataRecord[]) =>
    Object.fromEntries(rows.map(({key, value}) => [key, canonicalValue(value)]))
  const adapters: SyncAdapter[] = scoped.filter(({domain}) => !replaced.has(domain))
  for (const adapter of indexed) {
    const {contract} = adapter
    const dense = adapter.domain === "raids" ? scoped.find(({domain}) => domain === "base-raids") : undefined
    const domain = dense?.domain ?? adapter.domain
    adapters.push({
      contract,
      domain,
      scope: dense?.scope ?? "On-chain discovery",
      mutation: dense?.mutation,
      async read(ctx) {
        const target = deployment.contracts[contract].address
        const reader = discoveryContext(provider, target, block, gameDataInterface(contract))
        if (dense && !(await reader.call("getBaseRaidSpawnIds"))[1]) return dense.read(ctx)
        const snapshot = await adapter.read(reader)
        const discovery = discoveryDiff(
          {
            ...adapter,
            domain,
            write(action, key, current) {
              if (action === "remove" && ["avatars", "daily-rewards", "weekly-rewards"].includes(domain)) {
                throw new Error("Cannot clear an avatar or reward pool used by gameplay")
              }
              return adapter.write(action, key, current)
            },
          },
          reader,
          target,
          deployment.authority.address,
          snapshot
        )
        return {current: records(snapshot.records), desired: records(discovery.desired), discovery}
      },
    })
  }
  return adapters
}

interface DomainReport {
  domain: string
  scope: string
  status: "available" | "deferred" | "unreadable"
  desiredHash: string | null
  currentHash: string | null
  changes: GameDataChange[]
  pendingKeys?: string[]
  completeness?: GameDataDomainPlan["completeness"]
}
export interface GameDataPlan {
  domains: DomainReport[]
  limits: {maxChanges: number; maxRemovals: number; allowRemovals: boolean}
  operations: ReconciliationOperation[]
  blockedReasons: string[]
}
export const DEFAULT_GAME_DATA_LIMITS = {maxChanges: 100, maxRemovals: 10, allowRemovals: false}

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalValue(value)).digest("hex")
}
export function diffGameData({current, desired}: GameDataSnapshot): GameDataChange[] {
  return [...new Set([...Object.keys(current), ...Object.keys(desired)])].sort().flatMap((key) => {
    const before = current[key] ?? null
    const after = desired[key] ?? null
    return before === after
      ? []
      : [{key, before, after, action: before === null ? "add" : after === null ? "remove" : "update"}]
  })
}

export async function buildGameDataPlan(
  ctx: GameDataContext,
  defer: boolean,
  limits: GameDataPlan["limits"],
  progress?: (message: string) => void,
  adapters: SyncAdapter[] = adaptersFor(ctx.deployment)
): Promise<GameDataPlan> {
  const plan: GameDataPlan = {limits, domains: [], operations: [], blockedReasons: []}
  let changed = 0,
    removals = 0
  const snapshots = await mapConcurrent(adapters, concurrentDomains, async (adapter) => {
    if (defer) return
    progress?.(`Reading ${adapter.domain}: ${adapter.scope}`)
    try {
      return await adapter.read(ctx)
    } catch (error) {
      // RPC errors can include credentials and unstable request IDs. Do not persist them in review files.
      const detail = error instanceof ConfigurationReadError ? error.message : "read error"
      progress?.(`Failed to read ${adapter.domain} (${detail})`)
    }
  })
  for (const [index, adapter] of adapters.entries()) {
    const {domain, scope, contract} = adapter
    const report: DomainReport = {
      domain,
      scope,
      status: defer ? "deferred" : "available",
      desiredHash: null,
      currentHash: null,
      changes: [],
    }
    plan.domains.push(report)
    if (defer) continue
    const snapshot = snapshots[index]
    if (!snapshot) {
      report.status = "unreadable"
      plan.blockedReasons.push(`${domain}: failed to read configured state at the observation block`)
      continue
    }
    report.desiredHash = digest(snapshot.desired)
    report.currentHash = digest(snapshot.current)
    report.changes = diffGameData(snapshot)
    changed += report.changes.length
    removals += report.changes.filter(({action}) => action === "remove").length
    if (snapshot.discovery) {
      const {operations, blockedReasons, policy, completeness, notes} = snapshot.discovery
      report.completeness = completeness
      report.scope = `${policy}; discovery ${completeness}. ${(notes ?? []).join(" ")}`
      plan.operations.push(...operations)
      plan.blockedReasons.push(...blockedReasons)
      removals += operations.filter((op) => op.destructive && op.action !== "remove").length
      continue
    }
    if (!adapter.mutation) throw new Error(`Missing mutation adapter: ${domain}`)
    for (const change of report.changes) {
      const {key, action} = change
      const call = adapter.mutation(change, ctx)
      if (typeof call === "string") {
        plan.blockedReasons.push(`${domain}/${key}: ${call}`)
        continue
      }
      const data = gameDataInterface(contract).encodeFunctionData(call.method, call.args)
      plan.operations.push({
        id: `game:${domain}:${key}:${digest(change)}`,
        domain,
        resource: key,
        action,
        caller: ctx.deployment.authority.address,
        target: ctx.deployment.contracts[contract].address,
        value: "0",
        data,
        destructive: action === "remove",
        estimatedGas: null,
        dependencies: [],
        postcondition: {key, expected: change.after},
      })
    }
  }
  if (removals && !limits.allowRemovals)
    plan.blockedReasons.push(`${removals} game-data removals require --allow-removals`)
  if (changed > limits.maxChanges)
    plan.blockedReasons.push(`${changed} game-data changes exceed limit ${limits.maxChanges}`)
  if (removals > limits.maxRemovals)
    plan.blockedReasons.push(`${removals} game-data removals exceed limit ${limits.maxRemovals}`)
  return plan
}

export async function verifyGameData(
  ctx: GameDataContext,
  plan: GameDataPlan,
  adapters: SyncAdapter[] = adaptersFor(ctx.deployment)
): Promise<number> {
  const counts = await mapConcurrent(plan.domains, concurrentDomains, async (report) => {
    if (report.status !== "available") return 0
    const operations = plan.operations.filter((op) => op.domain === report.domain)
    if (!operations.length && !report.completeness) return 0
    const adapter = adapters.find((a) => a.domain === report.domain)
    if (!adapter) throw new Error(`Missing postcondition adapter: ${report.domain}`)
    const {current, discovery} = await adapter.read(ctx)
    if (report.completeness !== discovery?.completeness) throw new Error(`Discovery changed for ${report.domain}`)
    // Undo the simulated writes in the observation, then compare the whole scoped set. This also verifies
    // a partial remainder without assuming that pending Safe calls have already executed.
    const byKey = new Map(report.changes.map((c) => [c.key, c]))
    const keys = new Set(operations.map(({resource}) => resource))
    for (const key of keys) {
      const change = byKey.get(key)!
      if ((current[key] ?? null) !== change.after)
        throw new Error(`Game-data postcondition failed: ${report.domain}/${key}`)
      if (change.before === null) delete current[key]
      else current[key] = change.before
    }
    if (digest(current) !== report.currentHash)
      throw new Error(`Unexpected change to ${report.domain} outside the reviewed records`)
    return keys.size
  })
  return counts.reduce((total, count) => total + count, 0)
}
