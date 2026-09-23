import {randomBytes} from "node:crypto"
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import {basename, dirname, join} from "node:path"
import {isDeepStrictEqual} from "node:util"
import {getAddress} from "ethers"
import {
  CONTRACT_NAMES,
  getDeploymentRegistryPath,
  hashDeploymentRegistryIntent,
  validateDeploymentRegistry,
} from "./deploymentRegistry"
import type {ContractName, DeploymentRegistry} from "./deploymentRegistry"
import {PLAYERS_IMPLEMENTATIONS} from "./deploymentSlots"

const prettier = require("prettier") as {
  format(source: string, options: Record<string, unknown>): string
  resolveConfig: {sync(path: string): Record<string, unknown> | null}
}
const HASH_PATTERN = /^0x[0-9a-fA-F]{64}$/
const JOURNAL_PREFIX = "registry-promotion-"
const MAX_REPLAY_STEPS = 128
const PLAYER_IMPLEMENTATION_NAMES = new Set<string>(PLAYERS_IMPLEMENTATIONS.map(({name}) => name))

type JsonObject = Record<string, unknown>
type JournalUpdate = {address: string; nextAddress?: null}
type JournalUpdates = Partial<Record<ContractName, JournalUpdate>>
type Transition = {deployment: DeploymentRegistry; journalUpdates: JournalUpdates}
type Journal = {before: DeploymentRegistry; afterIntentHash: string; updates: JournalUpdates}
type JournalExpectation = {before: DeploymentRegistry; afterIntentHash: string; updates: JournalUpdates}
type RegistryFile = {raw: JsonObject; deployment: DeploymentRegistry}

function object(value: unknown, label: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`${label} must be an object`)
  return value as JsonObject
}
function text(value: unknown, label: string, pattern?: RegExp): string {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${label} must be a non-empty string`)
  if (pattern && !pattern.test(value)) throw new Error(`${label} must be a 32-byte hash`)
  return value
}
function integer(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || Number(value) < 0) throw new Error(`${label} must be a non-negative integer`)
  return Number(value)
}
function address(value: unknown, label: string): string {
  try {
    return getAddress(text(value, label))
  } catch {
    throw new Error(`${label} must be a valid Ethereum address`)
  }
}
function exactKeys(value: JsonObject, allowed: readonly string[], label: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key))
  if (unknown.length !== 0) throw new Error(`${label} contains unknown field(s): ${unknown.join(", ")}`)
}
const sameAddress = (left: string, right: string): boolean => left.toLowerCase() === right.toLowerCase()
function journalPath(runDirectory: string, afterIntentHash: string): string {
  return join(runDirectory, `${JOURNAL_PREFIX}${afterIntentHash.slice(2)}.json`)
}
function requireDirectory(path: string, label: string): void {
  if (!existsSync(path) || !statSync(path).isDirectory())
    throw new Error(`${label} must be an existing directory: ${path}`)
}
function allowed(deployment: DeploymentRegistry, name: ContractName): void {
  const kind = deployment.contracts[name].kind
  if (kind === "library" || (kind === "implementation" && PLAYER_IMPLEMENTATION_NAMES.has(name))) return
  throw new Error(
    `Cannot promote ${name}: only library contracts or implementation names in PLAYERS_IMPLEMENTATIONS may be promoted`
  )
}
function observation(value: unknown, label: string): {number: number; hash: string} {
  const raw = object(value, label)
  exactKeys(raw, ["number", "hash"], label)
  return {number: integer(raw.number, `${label}.number`), hash: text(raw.hash, `${label}.hash`, HASH_PATTERN)}
}
function readRegistry(file: string, deploymentId: string): RegistryFile {
  const raw = object(JSON.parse(readFileSync(file, "utf8")), "deployment registry")
  return {raw, deployment: validateDeploymentRegistry(raw, deploymentId)}
}
function normalizedSnapshot(value: unknown, deploymentId: string, label: string): DeploymentRegistry {
  const normalized = validateDeploymentRegistry(value, deploymentId)
  if (!isDeepStrictEqual(value, normalized))
    throw new Error(`${label} must be a full normalized deployment registry snapshot`)
  return normalized
}
function transition(before: DeploymentRegistry, rawUpdates: JsonObject, fromJournal = false): Transition {
  const after = structuredClone(before)
  const journalUpdates: JournalUpdates = {}
  for (const [rawName, rawValue] of Object.entries(rawUpdates)) {
    if (!(CONTRACT_NAMES as readonly string[]).includes(rawName))
      throw new Error(`Cannot promote unknown contract ${rawName}`)
    const name = rawName as ContractName
    allowed(before, name)
    const update = fromJournal ? object(rawValue, `journal updates.${name}`) : {address: rawValue}
    if (fromJournal) {
      exactKeys(update, ["address", "nextAddress"], `journal updates.${name}`)
      if (!Object.prototype.hasOwnProperty.call(update, "address")) {
        throw new Error(`journal updates.${name}.address is required`)
      }
    }
    if (typeof update.address !== "string") throw new Error(`promotion updates.${name} must be an Ethereum address`)
    const promotedAddress = address(
      update.address,
      fromJournal ? `journal updates.${name}.address` : `promotion updates.${name}`
    )
    const hasNextAddress = fromJournal && Object.prototype.hasOwnProperty.call(update, "nextAddress")
    if (fromJournal && hasNextAddress && update.nextAddress !== null) {
      throw new Error(`journal updates.${name}.nextAddress must be null when present`)
    }
    const beforeContract = before.contracts[name]
    if (beforeContract.nextAddress !== null && !sameAddress(beforeContract.nextAddress, promotedAddress)) {
      throw new Error(
        `Cannot promote ${name}: nextAddress ${beforeContract.nextAddress} conflicts with ${promotedAddress}`
      )
    }
    const addressChanged = !sameAddress(beforeContract.address, promotedAddress)
    const nextAddressChanged = beforeContract.nextAddress !== null
    if (fromJournal && hasNextAddress !== nextAddressChanged) {
      throw new Error(`journal updates.${name} must contain only its changed nextAddress field`)
    }
    const resultingAddress = addressChanged || nextAddressChanged ? promotedAddress : beforeContract.address
    after.contracts[name].address = resultingAddress
    after.contracts[name].nextAddress = null
    if (!addressChanged && !nextAddressChanged) {
      if (fromJournal) throw new Error(`journal updates.${name} is not a change`)
      continue
    }
    journalUpdates[name] = nextAddressChanged
      ? {address: resultingAddress, nextAddress: null}
      : {address: resultingAddress}
  }
  return {deployment: validateDeploymentRegistry(after, before.deploymentId), journalUpdates}
}
function readJournal(file: string, expected?: JournalExpectation): Journal {
  const label = `registry promotion journal ${file}`
  const raw = object(JSON.parse(readFileSync(file, "utf8")), label)
  exactKeys(
    raw,
    ["schemaVersion", "deploymentId", "chainId", "before", "afterIntentHash", "updates", "observationBlock"],
    label
  )
  if (raw.schemaVersion !== 1) throw new Error(`${label} schemaVersion must be 1`)
  const deploymentId = text(raw.deploymentId, `${label}.deploymentId`)
  const chainId = integer(raw.chainId, `${label}.chainId`)
  if (chainId === 0) throw new Error(`${label}.chainId must be greater than zero`)
  const before = normalizedSnapshot(raw.before, deploymentId, `${label}.before`)
  if (before.chainId !== chainId || before.deploymentId !== deploymentId)
    throw new Error(`${label} identity does not match before`)
  const afterIntentHash = text(raw.afterIntentHash, `${label}.afterIntentHash`, HASH_PATTERN)
  if (basename(file) !== `${JOURNAL_PREFIX}${afterIntentHash.slice(2)}.json`)
    throw new Error(`${label} has an afterIntentHash that does not match its filename`)
  const updates = object(raw.updates, `${label}.updates`)
  if (Object.keys(updates).length === 0) throw new Error(`${label}.updates must not be empty`)
  observation(raw.observationBlock, `${label}.observationBlock`)
  const result = transition(before, updates, true)
  if (hashDeploymentRegistryIntent(result.deployment) !== afterIntentHash) {
    throw new Error(`${label} does not derive its afterIntentHash from before and updates`)
  }
  const journal = {before, afterIntentHash, updates: result.journalUpdates}
  if (expected && hashDeploymentRegistryIntent(before) !== hashDeploymentRegistryIntent(expected.before)) {
    throw new Error(`Conflicting registry promotion journal ${file}: before intent does not match the registry`)
  }
  if (
    expected &&
    (afterIntentHash !== expected.afterIntentHash || !isDeepStrictEqual(journal.updates, expected.updates))
  ) {
    throw new Error(`Conflicting registry promotion journal ${file}: updates do not match the requested promotion`)
  }
  return journal
}
function formatJson(file: string, value: unknown): string {
  const options = prettier.resolveConfig.sync(file) ?? {}
  return prettier.format(JSON.stringify(value), {...options, parser: "json"})
}
function syncDirectory(directory: string): void {
  const descriptor = openSync(directory, "r")
  try {
    fsyncSync(descriptor)
  } finally {
    closeSync(descriptor)
  }
}
function atomicWrite(file: string, contents: string, mode: number): void {
  const temporary = `${file}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`
  try {
    const descriptor = openSync(temporary, "wx", mode)
    try {
      writeFileSync(descriptor, contents, {encoding: "utf8"})
      fsyncSync(descriptor)
    } finally {
      closeSync(descriptor)
    }
    renameSync(temporary, file)
    syncDirectory(dirname(file))
  } catch (error) {
    try {
      unlinkSync(temporary)
    } catch {
      // The rename may have succeeded before directory synchronization failed.
    }
    throw error
  }
}
function applyRawUpdates(raw: JsonObject, updates: JournalUpdates): JsonObject {
  const result = structuredClone(raw)
  const contracts = object(result.contracts, "contracts")
  for (const [name, update] of Object.entries(updates) as Array<[ContractName, JournalUpdate]>) {
    const contract = object(contracts[name], `contracts.${name}`)
    contract.address = update.address
    if (update.nextAddress === null && Object.prototype.hasOwnProperty.call(contract, "nextAddress")) {
      contract.nextAddress = null
    }
  }
  return result
}
function mismatch(deploymentId: string, expected: string, actual: string, detail?: string): Error {
  return new Error(
    `Deployment registry intent mismatch for ${deploymentId}: expected ${expected}, found ${actual}${
      detail ? `; ${detail}` : ""
    }`
  )
}

export function promoteDeploymentRegistryAddresses(
  expected: DeploymentRegistry,
  updates: Partial<Record<ContractName, string>>,
  runDirectory: string,
  observationBlock: {number: number; hash: string},
  deploymentsRoot?: string
): {deployment: DeploymentRegistry; updatedContracts: ContractName[]} {
  requireDirectory(runDirectory, "runDirectory")
  const expectedDeployment = validateDeploymentRegistry(expected, expected.deploymentId)
  const registryFile = getDeploymentRegistryPath(expectedDeployment.deploymentId, deploymentsRoot)
  const currentFile = readRegistry(registryFile, expectedDeployment.deploymentId)
  const expectedHash = hashDeploymentRegistryIntent(expectedDeployment)
  const currentHash = hashDeploymentRegistryIntent(currentFile.deployment)
  const requested = object(updates, "promotion updates")
  const observedBlock = observation(observationBlock, "observationBlock")
  if (currentHash !== expectedHash) {
    const alreadyApplied = transition(expectedDeployment, requested)
    const alreadyAppliedHash = hashDeploymentRegistryIntent(alreadyApplied.deployment)
    if (Object.keys(alreadyApplied.journalUpdates).length !== 0 && alreadyAppliedHash === currentHash) {
      const file = journalPath(runDirectory, alreadyAppliedHash)
      if (!existsSync(file))
        throw mismatch(expectedDeployment.deploymentId, expectedHash, currentHash, "the promotion journal is missing")
      readJournal(file, {
        before: expectedDeployment,
        afterIntentHash: alreadyAppliedHash,
        updates: alreadyApplied.journalUpdates,
      })
      return {deployment: currentFile.deployment, updatedContracts: []}
    }
    throw mismatch(expectedDeployment.deploymentId, expectedHash, currentHash)
  }
  const planned = transition(currentFile.deployment, requested)
  if (Object.keys(planned.journalUpdates).length === 0)
    return {deployment: currentFile.deployment, updatedContracts: []}
  const afterIntentHash = hashDeploymentRegistryIntent(planned.deployment)
  const file = journalPath(runDirectory, afterIntentHash)
  if (!existsSync(file))
    atomicWrite(
      file,
      formatJson(file, {
        schemaVersion: 1,
        deploymentId: currentFile.deployment.deploymentId,
        chainId: currentFile.deployment.chainId,
        before: structuredClone(currentFile.deployment),
        afterIntentHash,
        updates: planned.journalUpdates,
        observationBlock: observedBlock,
      }),
      0o600
    )
  readJournal(file, {before: currentFile.deployment, afterIntentHash, updates: planned.journalUpdates})
  const latestFile = readRegistry(registryFile, expectedDeployment.deploymentId)
  const latestHash = hashDeploymentRegistryIntent(latestFile.deployment)
  if (latestHash !== expectedHash) throw mismatch(expectedDeployment.deploymentId, expectedHash, latestHash)
  const latest = transition(latestFile.deployment, requested)
  if (hashDeploymentRegistryIntent(latest.deployment) !== afterIntentHash) {
    throw new Error(`Registry promotion journal ${file} does not match the current registry transition`)
  }
  const editedRaw = applyRawUpdates(latestFile.raw, latest.journalUpdates)
  const editedDeployment = validateDeploymentRegistry(editedRaw, expectedDeployment.deploymentId)
  if (hashDeploymentRegistryIntent(editedDeployment) !== afterIntentHash) {
    throw new Error(`Registry promotion ${file} produced an invalid after intent`)
  }
  atomicWrite(registryFile, formatJson(registryFile, editedRaw), 0o644)
  return {deployment: editedDeployment, updatedContracts: Object.keys(latest.journalUpdates) as ContractName[]}
}

export function deploymentForReviewedPlan(
  current: DeploymentRegistry,
  reviewedIntentHash: string,
  runDirectory: string
): DeploymentRegistry {
  requireDirectory(runDirectory, "runDirectory")
  const target = text(reviewedIntentHash, "reviewedIntentHash", HASH_PATTERN)
  let replayed = validateDeploymentRegistry(current, current.deploymentId)
  if (hashDeploymentRegistryIntent(replayed) === target) return replayed

  const visited = new Set<string>()
  for (let step = 0; step < MAX_REPLAY_STEPS; step++) {
    const currentHash = hashDeploymentRegistryIntent(replayed)
    if (visited.has(currentHash)) throw mismatch(replayed.deploymentId, target, currentHash, "journal replay cycle")
    visited.add(currentHash)
    const file = journalPath(runDirectory, currentHash)
    if (!existsSync(file))
      throw mismatch(
        replayed.deploymentId,
        target,
        currentHash,
        "no promotion journal leads backwards from this intent"
      )
    const journal = readJournal(file)
    if (journal.before.deploymentId !== replayed.deploymentId || journal.before.chainId !== replayed.chainId) {
      throw new Error(`Invalid registry promotion journal ${file}: deployment identity does not match current registry`)
    }
    const previous = structuredClone(replayed)
    for (const name of Object.keys(journal.updates) as ContractName[]) {
      const beforeContract = journal.before.contracts[name]
      const currentContract = previous.contracts[name]
      if (currentContract.kind !== beforeContract.kind) {
        throw new Error(`Invalid registry promotion journal ${file}: ${name} kind changed across the promotion`)
      }
      currentContract.address = beforeContract.address
      currentContract.nextAddress = beforeContract.nextAddress
    }
    replayed = validateDeploymentRegistry(previous, replayed.deploymentId)
    if (hashDeploymentRegistryIntent(replayed) !== hashDeploymentRegistryIntent(journal.before)) {
      throw new Error(`Invalid registry promotion journal ${file}: reverse updates do not restore its before intent`)
    }
    if (hashDeploymentRegistryIntent(replayed) === target) return replayed
  }
  throw mismatch(
    replayed.deploymentId,
    target,
    hashDeploymentRegistryIntent(replayed),
    `promotion journal replay exceeded the ${MAX_REPLAY_STEPS}-step limit`
  )
}
