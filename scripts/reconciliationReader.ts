import {readFileSync} from "node:fs"
import {resolve} from "node:path"
import {gunzipSync} from "node:zlib"
import {Interface, JsonRpcProvider, ZeroHash, dataSlice, id, isError, toBeHex} from "ethers"

const readerAddress = dataSlice(id("estfor.reconciliation.reader"), 12)
type Overrides = Record<string, {stateDiff?: Record<string, string>; code?: string}>

// Keep expensive pages (especially Shop and quests) and unknown getters at four.
const batchSizes = new Map<string, number>([
  ["getActionChoiceStates", 8],
  ["getActionIds", 8],
  ["getItemTokenIds", 8],
  // The item adapter requests one definition page and its 32 URIs together.
  ["getItems", 33],
  ["getTokenURI", 33],
  ["functionToLimitGroup", 32],
  ["groupDailyLimits", 32],
  ["getAvatar", 32],
  ["getTier", 32],
  ["getFullAttireBonus", 32],
  ["getImmutableTick", 32],
  ["getTokenIdInfo", 32],
  ["getCosmetic", 32],
  ["allFixedQuests", 32],
  ["getMinimumRequirements", 32],
  ["getAction", 32],
  ["getActionInfo", 32],
  ["getActionRewards", 32],
  ["getCombatStats", 32],
])

// Anvil's dump includes explicit zero writes. Use stateDiff, not state: all untouched
// slots must still come from the observation block, including records outside the plan.
export async function forkOverrides(fork: JsonRpcProvider, shopImplementation?: string): Promise<Overrides> {
  const dump = await fork.send("anvil_dumpState", [])
  const {accounts} = JSON.parse(gunzipSync(Buffer.from(dump.slice(2), "hex")).toString()) as {
    accounts: Record<string, {storage: Record<string, string>}>
  }
  const overrides: Overrides = {}
  for (const [address, {storage}] of Object.entries(accounts)) {
    if (Object.keys(storage).length) overrides[address] = {stateDiff: storage}
  }
  // Shop is the only data reader that can run in the same plan as an upgrade.
  if (shopImplementation) {
    const address = shopImplementation.toLowerCase()
    overrides[address] = {...overrides[address], code: await fork.getCode(address)}
  }
  return overrides
}

interface PendingRead {
  target: string
  data: string
  getter: string
  resolve: (data: string) => void
  reject: (error: unknown) => void
}

// Only report local diagnostics. Ethers exceptions can contain the entire request and RPC credentials.
export class ConfigurationReadError extends Error {}

function readFailure(error: unknown): string {
  if (error instanceof ConfigurationReadError) return error.message
  if (isError(error, "CALL_EXCEPTION")) {
    const rpc = error.info?.error
    if (
      /^(HTTP \d{3}|RPC (timeout|connection failure|rate limit exceeded)) after \d+ ms \(attempt \d+\)$/.test(
        rpc?.message
      )
    )
      return rpc.message
    if (Number.isInteger(rpc?.code)) return `eth_call failed (RPC ${rpc.code})`
  }
  if (isError(error, "TIMEOUT")) return "eth_call timed out"
  return "Invalid configuration response; check eth_call state override support"
}

// Only for storage-backed configuration getters. Transactions, owner checks and gas
// estimation always use the actual caller and EVM on the fork.
export function reconciliationReader(
  provider: JsonRpcProvider,
  block: {number: number; hash: string},
  overrides: Overrides = {}
): Pick<JsonRpcProvider, "call"> {
  const artifact = JSON.parse(
    readFileSync(resolve(__dirname, "../out/ReconciliationReader.sol/ReconciliationReader.json"), "utf8")
  )
  const abi = new Interface(artifact.abi)
  const state = {
    ...overrides,
    [readerAddress]: {code: artifact.deployedBytecode.object, stateDiff: {[ZeroHash]: toBeHex(block.number, 32)}},
  }
  const queues = new Map<number, PendingRead[]>()

  async function flush(batch: PendingRead[]) {
    try {
      const data = abi.encodeFunctionData("read", [batch])
      const result = await provider.send("eth_call", [{to: readerAddress, data}, {blockHash: block.hash}, state])
      const [rows] = abi.decodeFunctionResult("read", result)
      if (rows.length !== batch.length) throw new ConfigurationReadError("Incomplete configuration read")
      for (const [i, request] of batch.entries()) {
        if (rows[i].success) request.resolve(rows[i].data)
        else
          request.reject(
            new ConfigurationReadError(`${request.target}.${request.getter} reverted at block ${block.number}`)
          )
      }
    } catch (error) {
      const getters = new Set(batch.map(({target, getter}) => `${target}.${getter}`))
      const failure = new ConfigurationReadError(
        `${readFailure(error)} at block ${block.number}: ${[...getters].join(", ")}`
      )
      for (const request of batch) request.reject(failure)
    }
  }

  return {
    async call({to, data, blockTag, from, value, customData}) {
      if (blockTag !== block.number || typeof to !== "string" || !data || from != null || value != null)
        throw new Error("Expected a pinned, caller-independent configuration read")
      const getter = typeof customData === "string" ? customData : data.slice(0, 10)
      const size = batchSizes.get(getter) ?? 4
      return new Promise<string>((resolve, reject) => {
        const pending = queues.get(size) ?? []
        if (!pending.length) {
          queues.set(size, pending)
          setImmediate(() => {
            while (pending.length) void flush(pending.splice(0, size))
          })
        }
        pending.push({target: to, data, getter, resolve, reject})
      })
    },
  }
}
