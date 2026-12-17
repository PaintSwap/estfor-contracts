import {toBeHex} from "ethers"

export const DEFAULT_SAFE_BATCH_LIMITS = {maxOperations: 20, maxGas: 8_000_000n}

// Keep read concurrency bounded. Review hashes and Safe call order must not depend on RPC latency.
export async function mapConcurrent<T, R>(
  values: readonly T[],
  limit: number,
  read: (value: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let next = 0
  async function worker() {
    while (next < values.length) {
      const index = next++
      results[index] = await read(values[index], index)
    }
  }
  try {
    await Promise.all(Array.from({length: Math.min(values.length, limit)}, worker))
  } finally {
    next = values.length // Stop scheduling reads if a worker failed.
  }
  return results
}

export function codeSizeLimitArguments(chainId: number): string[] {
  // Sonic Brio permits 48 KiB runtime code; retain Foundry defaults on other chains.
  return chainId === 146 ? ["--code-size-limit", String(48 * 1024)] : []
}

export type ReconciliationAction = "add" | "update" | "remove"

export interface ReconciliationOperation<Resource extends string = string, Postcondition = unknown> {
  id: string
  domain: string
  action: ReconciliationAction
  resource: Resource
  target: string
  caller: string
  value: string
  data: string
  destructive: boolean
  dependencies: string[]
  estimatedGas: string | null
  postcondition: Postcondition
}

export interface ReconciliationPlan<Desired, Current, Changes, Limits, Operation extends ReconciliationOperation> {
  policy: "exact" | "additive"
  desired: Desired
  current: Current
  changes: Changes
  limits: Limits
  blockedReasons: string[]
  operations: Operation[]
}

export interface ReconciliationPlanOptions {
  allowRemovals?: boolean
  maxChangedItems?: number
  maxRemovals?: number
}

export function toRpcTransaction(operation: ReconciliationOperation) {
  return {
    from: operation.caller,
    to: operation.target,
    data: operation.data,
    value: toBeHex(BigInt(operation.value)),
  }
}
