import {Interface, JsonRpcProvider} from "ethers"
import {loadDeploymentInterface} from "./deploymentArtifacts"
import type {ContractName, DeploymentRegistry} from "./deploymentRegistry"
import type {ReconciliationAction} from "./reconciliation"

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

// Issue bounded batches, not one request per round-trip or thousands of concurrent calls.
async function map<T, R>(values: readonly T[], fn: (value: T) => Promise<R>): Promise<R[]> {
  const result: R[] = []
  for (let i = 0; i < values.length; i += 16) result.push(...(await Promise.all(values.slice(i, i + 16).map(fn))))
  return result
}

export function gameDataContext(
  provider: JsonRpcProvider,
  deployment: DeploymentRegistry,
  blockTag: number
): GameDataContext {
  async function read(contract: ContractName, method: string, args: readonly unknown[] = []) {
    const abi = gameDataInterface(contract)
    const data = abi.encodeFunctionData(method, args)
    const raw = await provider.call({to: deployment.contracts[contract].address, blockTag, data})
    const result = abi.decodeFunctionResult(method, raw)
    return result.length === 1 ? result[0] : result
  }
  return {
    deployment,
    read,
    map,
    async scan(contract, method, prefix = [], end = 65536) {
      const starts = Array.from({length: Math.ceil(end / 1024)}, (_, i) => i * 1024)
      return (
        await map(starts, async (start) => {
          const ids: bigint[] = await read(contract, method, [...prefix, start, Math.min(end, start + 1024)])
          return Array.from(ids, Number)
        })
      ).flat()
    },
  }
}
