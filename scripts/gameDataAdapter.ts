import {Interface, JsonRpcProvider} from "ethers"
import {loadDeploymentInterface} from "./deploymentArtifacts"
import type {ContractName, DeploymentRegistry} from "./deploymentRegistry"
import {mapConcurrent, type ReconciliationAction} from "./reconciliation"

export interface GameDataContext {
  deployment: DeploymentRegistry
  read(contract: ContractName, method: string, args?: readonly unknown[]): Promise<any>
  scan(contract: ContractName, method: string, prefix?: readonly unknown[], end?: number): Promise<number[]>
  map<T, R>(values: readonly T[], fn: (value: T) => Promise<R>): Promise<R[]>
}
export interface GameDataChange {
  key: string
  action: ReconciliationAction
  before: string | null
  after: string | null
}
export interface GameDataSnapshot {
  desired: Record<string, string>
  current: Record<string, string>
}
export interface GameDataCall {
  method: string
  args: readonly unknown[]
}
export interface GameDataAdapter {
  domain: string
  contract: ContractName
  scope: string
  read(ctx: GameDataContext): Promise<GameDataSnapshot>
  mutation(change: GameDataChange, ctx: GameDataContext): GameDataCall | string
}

export function canonicalValue(value: unknown): string {
  return JSON.stringify(value, (_, entry: unknown) => {
    if (typeof entry === "bigint") return entry.toString()
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      return Object.fromEntries(Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)))
    }
    return entry
  })
}

const interfaces = new Map<ContractName, Interface>()
export function gameDataInterface(contract: ContractName): Interface {
  let abi = interfaces.get(contract)
  if (!abi) {
    abi = loadDeploymentInterface(contract)
    interfaces.set(contract, abi)
  }
  return abi
}

export function gameDataContext(
  provider: Pick<JsonRpcProvider, "call">,
  deployment: DeploymentRegistry,
  blockTag: number
): GameDataContext {
  // Whole-table reads (e.g. territories and their MMRs) can serve multiple domains at this block.
  const tables = new Map<string, Promise<string>>()
  async function read(contract: ContractName, method: string, args: readonly unknown[] = []) {
    const abi = gameDataInterface(contract)
    const data = abi.encodeFunctionData(method, args)
    const to = deployment.contracts[contract].address
    const key = `${to}:${data}`
    const raw = tables.get(key) ?? provider.call({to, blockTag, data, customData: method})
    if (!args.length) tables.set(key, raw)
    const result = abi.decodeFunctionResult(method, await raw)
    return result.length === 1 ? result[0] : result
  }
  return {
    deployment,
    read,
    map: (values, fn) => mapConcurrent(values, 16, fn),
    async scan(contract, method, prefix = [], end = 65536) {
      const starts = Array.from({length: Math.ceil(end / 1024)}, (_, i) => i * 1024)
      return (
        await mapConcurrent(starts, 16, async (start) => {
          const ids: bigint[] = await read(contract, method, [...prefix, start, Math.min(end, start + 1024)])
          return Array.from(ids, Number)
        })
      ).flat()
    },
  }
}
