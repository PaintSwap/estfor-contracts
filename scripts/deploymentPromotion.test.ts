import assert from "node:assert/strict"
import {copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync} from "node:fs"
import {tmpdir} from "node:os"
import {join, resolve} from "node:path"
import {describe, it} from "node:test"
import {getAddress} from "ethers"
import {hashDeploymentRegistryIntent, loadDeploymentRegistry} from "./deploymentRegistry"
import {deploymentForReviewedPlan, promoteDeploymentRegistryAddresses} from "./deploymentPromotion"

const ZERO_HASH = `0x${"0".repeat(64)}`
const ONE_HASH = `0x${"1".repeat(64)}`
const TWO_HASH = `0x${"2".repeat(64)}`

interface Fixture {
  root: string
  deploymentsRoot: string
  runDirectory: string
  registryPath: string
  deployment: ReturnType<typeof loadDeploymentRegistry>
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)
}

function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), "estfor-deployment-promotion-"))
  const deploymentsRoot = join(root, "deployments")
  const chainRoot = join(deploymentsRoot, "146")
  const runDirectory = join(root, "run")
  mkdirSync(chainRoot, {recursive: true})
  mkdirSync(runDirectory)
  copyFileSync(resolve(__dirname, "../deployments/146/sonic-beta.json"), join(chainRoot, "sonic-beta.json"))
  const registryPath = join(chainRoot, "sonic-beta.json")
  return {
    root,
    deploymentsRoot,
    runDirectory,
    registryPath,
    deployment: loadDeploymentRegistry("sonic-beta", deploymentsRoot),
  }
}

function journalPath(fixtureValue: Fixture, deployment: ReturnType<typeof loadDeploymentRegistry>): string {
  return join(fixtureValue.runDirectory, `registry-promotion-${hashDeploymentRegistryIntent(deployment).slice(2)}.json`)
}

function noTemporaryFiles(directory: string): void {
  assert.deepEqual(
    readdirSync(directory).filter((name) => name.endsWith(".tmp")),
    [],
    `temporary files remain in ${directory}`
  )
}

describe("deployment registry promotion", function () {
  it("promotes a library and Players implementation while preserving unrelated raw state and versions", function () {
    const value = fixture()
    try {
      const libraryAddress = "0x1111111111111111111111111111111111111111"
      const playersAddress = "0x2222222222222222222222222222222222222222"
      const raw = JSON.parse(readFileSync(value.registryPath, "utf8")) as Record<string, unknown>
      raw.rawMetadata = {review: "keep this field"}
      ;((raw.contracts as Record<string, unknown>).playersLibrary as Record<string, unknown>).nextAddress =
        libraryAddress
      ;((raw.contracts as Record<string, unknown>).shop as Record<string, unknown>).rawMetadata = "keep shop field"
      ;(
        ((raw.contracts as Record<string, unknown>).clans as Record<string, unknown>).reinitializer as Record<
          string,
          unknown
        >
      ).onchainVersion = 8
      writeJson(value.registryPath, raw)

      const expected = loadDeploymentRegistry("sonic-beta", value.deploymentsRoot)
      const oldShop = expected.contracts.shop.address
      const oldExternal = expected.externals.vrf
      const oldClansTarget = expected.contracts.clans.reinitializer!.targetVersion
      const oldClansCallData = expected.contracts.clans.reinitializer!.callData
      const result = promoteDeploymentRegistryAddresses(
        expected,
        {playersLibrary: libraryAddress, playersImplQueueActions: playersAddress},
        value.runDirectory,
        {number: 2_000_000, hash: ONE_HASH},
        value.deploymentsRoot
      )

      assert.deepEqual(result.updatedContracts, ["playersLibrary", "playersImplQueueActions"])
      assert.equal(result.deployment.contracts.playersLibrary.address, getAddress(libraryAddress))
      assert.equal(result.deployment.contracts.playersImplQueueActions.address, getAddress(playersAddress))
      assert.equal(result.deployment.contracts.playersLibrary.nextAddress, null)
      assert.equal(result.deployment.contracts.playersImplQueueActions.nextAddress, null)
      assert.equal(result.deployment.contracts.shop.address, oldShop)
      assert.equal(result.deployment.externals.vrf, oldExternal)
      assert.equal(result.deployment.contracts.clans.reinitializer?.onchainVersion, 8)
      assert.equal(result.deployment.contracts.clans.reinitializer?.targetVersion, oldClansTarget)
      assert.equal(result.deployment.contracts.clans.reinitializer?.callData, oldClansCallData)

      const written = JSON.parse(readFileSync(value.registryPath, "utf8")) as Record<string, unknown>
      assert.deepEqual(written.rawMetadata, {review: "keep this field"})
      assert.equal(
        ((written.contracts as Record<string, unknown>).shop as Record<string, unknown>).rawMetadata,
        "keep shop field"
      )
      assert.equal(
        (
          ((written.contracts as Record<string, unknown>).clans as Record<string, unknown>).reinitializer as Record<
            string,
            unknown
          >
        ).onchainVersion,
        8
      )
      assert.match(readFileSync(value.registryPath, "utf8"), /\n$/)
      noTemporaryFiles(value.runDirectory)
      noTemporaryFiles(resolve(value.registryPath, ".."))

      const journal = JSON.parse(readFileSync(journalPath(value, result.deployment), "utf8")) as Record<string, unknown>
      assert.equal(journal.schemaVersion, 1)
      assert.equal(journal.deploymentId, "sonic-beta")
      assert.equal(journal.chainId, 146)
      assert.equal(journal.afterIntentHash, hashDeploymentRegistryIntent(result.deployment))
      assert.deepEqual(journal.observationBlock, {number: 2_000_000, hash: ONE_HASH})
      assert.deepEqual(Object.keys(journal.updates as object).sort(), ["playersImplQueueActions", "playersLibrary"])
      assert.equal(
        ((journal.before as Record<string, unknown>).contracts as Record<string, unknown>).playersLibrary !== undefined,
        true
      )
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })

  it("rejects a mixed invalid batch before mutating the registry or creating a journal", function () {
    const value = fixture()
    try {
      const expectedRaw = readFileSync(value.registryPath, "utf8")
      const expected = value.deployment
      assert.throws(
        () =>
          promoteDeploymentRegistryAddresses(
            expected,
            {
              playersLibrary: "0x3333333333333333333333333333333333333333",
              players: "0x4444444444444444444444444444444444444444",
            },
            value.runDirectory,
            {number: 2_000_001, hash: ONE_HASH},
            value.deploymentsRoot
          ),
        /only library contracts or implementation names/
      )
      assert.equal(readFileSync(value.registryPath, "utf8"), expectedRaw)
      assert.deepEqual(readdirSync(value.runDirectory), [])
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })

  it("rejects a conflicting nextAddress and a concurrent unrelated intent edit", function () {
    const conflicting = fixture()
    try {
      const raw = JSON.parse(readFileSync(conflicting.registryPath, "utf8")) as Record<string, unknown>
      ;((raw.contracts as Record<string, unknown>).playersLibrary as Record<string, unknown>).nextAddress =
        "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
      writeJson(conflicting.registryPath, raw)
      const expected = loadDeploymentRegistry("sonic-beta", conflicting.deploymentsRoot)
      const before = readFileSync(conflicting.registryPath, "utf8")
      assert.throws(
        () =>
          promoteDeploymentRegistryAddresses(
            expected,
            {playersLibrary: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"},
            conflicting.runDirectory,
            {number: 2_000_002, hash: ONE_HASH},
            conflicting.deploymentsRoot
          ),
        /conflicts with/
      )
      assert.equal(readFileSync(conflicting.registryPath, "utf8"), before)
      assert.deepEqual(readdirSync(conflicting.runDirectory), [])
    } finally {
      rmSync(conflicting.root, {recursive: true, force: true})
    }

    const concurrent = fixture()
    try {
      const expected = concurrent.deployment
      const raw = JSON.parse(readFileSync(concurrent.registryPath, "utf8")) as Record<string, unknown>
      ;((raw.externals as Record<string, unknown>).vrf as string) = "0xcccccccccccccccccccccccccccccccccccccccc"
      writeJson(concurrent.registryPath, raw)
      const before = readFileSync(concurrent.registryPath, "utf8")
      assert.throws(
        () =>
          promoteDeploymentRegistryAddresses(
            expected,
            {playersLibrary: "0xdddddddddddddddddddddddddddddddddddddddd"},
            concurrent.runDirectory,
            {number: 2_000_003, hash: ONE_HASH},
            concurrent.deploymentsRoot
          ),
        /Deployment registry intent mismatch/
      )
      assert.equal(readFileSync(concurrent.registryPath, "utf8"), before)
      assert.deepEqual(readdirSync(concurrent.runDirectory), [])
    } finally {
      rmSync(concurrent.root, {recursive: true, force: true})
    }
  })

  it("is idempotent and does not rewrite an existing journal for a no-op retry", function () {
    const value = fixture()
    try {
      const expected = value.deployment
      const updates = {playersLibrary: "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee"}
      const first = promoteDeploymentRegistryAddresses(
        expected,
        updates,
        value.runDirectory,
        {number: 2_000_004, hash: ONE_HASH},
        value.deploymentsRoot
      )
      const promotionJournal = journalPath(value, first.deployment)
      const firstJournal = readFileSync(promotionJournal, "utf8")
      const firstJournalMtime = statSync(promotionJournal).mtimeMs

      const sameState = promoteDeploymentRegistryAddresses(
        first.deployment,
        updates,
        value.runDirectory,
        {number: 2_000_005, hash: TWO_HASH},
        value.deploymentsRoot
      )
      assert.deepEqual(sameState.updatedContracts, [])
      assert.equal(readFileSync(promotionJournal, "utf8"), firstJournal)
      assert.equal(statSync(promotionJournal).mtimeMs, firstJournalMtime)

      const repeatedOriginalCall = promoteDeploymentRegistryAddresses(
        expected,
        updates,
        value.runDirectory,
        {number: 2_000_006, hash: ZERO_HASH},
        value.deploymentsRoot
      )
      assert.deepEqual(repeatedOriginalCall.updatedContracts, [])
      assert.equal(readFileSync(promotionJournal, "utf8"), firstJournal)
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })

  it("replays the old intent without restoring newer observed reinitializer versions", function () {
    const value = fixture()
    try {
      const original = value.deployment
      const first = promoteDeploymentRegistryAddresses(
        original,
        {
          playersLibrary: "0x1212121212121212121212121212121212121212",
          playersImplRewards: "0x1313131313131313131313131313131313131313",
        },
        value.runDirectory,
        {number: 2_000_007, hash: ONE_HASH},
        value.deploymentsRoot
      )

      const raw = JSON.parse(readFileSync(value.registryPath, "utf8")) as Record<string, unknown>
      ;(
        ((raw.contracts as Record<string, unknown>).clans as Record<string, unknown>).reinitializer as Record<
          string,
          unknown
        >
      ).onchainVersion = 11
      writeJson(value.registryPath, raw)
      const current = loadDeploymentRegistry("sonic-beta", value.deploymentsRoot)
      const replayed = deploymentForReviewedPlan(current, hashDeploymentRegistryIntent(original), value.runDirectory)

      assert.equal(hashDeploymentRegistryIntent(replayed), hashDeploymentRegistryIntent(original))
      assert.equal(replayed.contracts.playersLibrary.address, original.contracts.playersLibrary.address)
      assert.equal(replayed.contracts.playersImplRewards.address, original.contracts.playersImplRewards.address)
      assert.equal(replayed.contracts.clans.reinitializer?.onchainVersion, 11)
      assert.equal(
        replayed.contracts.clans.reinitializer?.targetVersion,
        original.contracts.clans.reinitializer?.targetVersion
      )
      assert.equal(replayed.contracts.clans.reinitializer?.callData, original.contracts.clans.reinitializer?.callData)
      assert.equal(
        first.deployment.contracts.clans.reinitializer?.onchainVersion,
        original.contracts.clans.reinitializer?.onchainVersion
      )

      const repeated = deploymentForReviewedPlan(replayed, hashDeploymentRegistryIntent(original), value.runDirectory)
      assert.deepEqual(repeated, replayed)
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })

  it("reuses a durable journal after an interruption before the registry swap", function () {
    const value = fixture()
    try {
      const expectedRaw = readFileSync(value.registryPath, "utf8")
      const expected = value.deployment
      const updates = {playersImplMisc: "0x1414141414141414141414141414141414141414"}
      const first = promoteDeploymentRegistryAddresses(
        expected,
        updates,
        value.runDirectory,
        {number: 2_000_008, hash: ONE_HASH},
        value.deploymentsRoot
      )
      const promotionJournal = journalPath(value, first.deployment)
      const journalBeforeRetry = readFileSync(promotionJournal, "utf8")
      writeFileSync(value.registryPath, expectedRaw)

      const retry = promoteDeploymentRegistryAddresses(
        expected,
        updates,
        value.runDirectory,
        {number: 2_000_009, hash: TWO_HASH},
        value.deploymentsRoot
      )
      assert.equal(retry.deployment.contracts.playersImplMisc.address, getAddress(updates.playersImplMisc))
      assert.equal(readFileSync(promotionJournal, "utf8"), journalBeforeRetry)
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })

  it("does not hide an unrelated configuration edit during historical replay", function () {
    const value = fixture()
    try {
      const original = value.deployment
      const promoted = promoteDeploymentRegistryAddresses(
        original,
        {playersLibrary: "0x1515151515151515151515151515151515151515"},
        value.runDirectory,
        {number: 2_000_010, hash: ONE_HASH},
        value.deploymentsRoot
      )
      const raw = JSON.parse(readFileSync(value.registryPath, "utf8")) as Record<string, unknown>
      ;(raw.externals as Record<string, unknown>).vrf = "0x1616161616161616161616161616161616161616"
      writeJson(value.registryPath, raw)
      const current = loadDeploymentRegistry("sonic-beta", value.deploymentsRoot)
      assert.notEqual(hashDeploymentRegistryIntent(current), hashDeploymentRegistryIntent(promoted.deployment))
      assert.throws(
        () => deploymentForReviewedPlan(current, hashDeploymentRegistryIntent(original), value.runDirectory),
        /Deployment registry intent mismatch/
      )
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })

  it("rejects a corrupted promotion journal", function () {
    const value = fixture()
    try {
      const original = value.deployment
      const promoted = promoteDeploymentRegistryAddresses(
        original,
        {playersImplMisc1: "0x1717171717171717171717171717171717171717"},
        value.runDirectory,
        {number: 2_000_011, hash: ONE_HASH},
        value.deploymentsRoot
      )
      const promotionJournal = journalPath(value, promoted.deployment)
      const journal = JSON.parse(readFileSync(promotionJournal, "utf8")) as Record<string, unknown>
      ;(((journal.updates as Record<string, unknown>).playersImplMisc1 as Record<string, unknown>).address as string) =
        "0x1818181818181818181818181818181818181818"
      writeJson(promotionJournal, journal)

      const current = loadDeploymentRegistry("sonic-beta", value.deploymentsRoot)
      assert.throws(
        () => deploymentForReviewedPlan(current, hashDeploymentRegistryIntent(original), value.runDirectory),
        /promotion journal.*derive|afterIntentHash|Invalid registry promotion journal/i
      )
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })

  it("replays a multi-promotion journal chain", function () {
    const value = fixture()
    try {
      const original = value.deployment
      const first = promoteDeploymentRegistryAddresses(
        original,
        {
          playersLibrary: "0x1919191919191919191919191919191919191919",
          playersImplQueueActions: "0x1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a",
        },
        value.runDirectory,
        {number: 2_000_012, hash: ONE_HASH},
        value.deploymentsRoot
      )
      const second = promoteDeploymentRegistryAddresses(
        first.deployment,
        {
          playersLibrary: "0x1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b",
          playersImplRewards: "0x1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c1c",
        },
        value.runDirectory,
        {number: 2_000_013, hash: TWO_HASH},
        value.deploymentsRoot
      )
      const current = loadDeploymentRegistry("sonic-beta", value.deploymentsRoot)
      const replayed = deploymentForReviewedPlan(current, hashDeploymentRegistryIntent(original), value.runDirectory)

      assert.equal(hashDeploymentRegistryIntent(replayed), hashDeploymentRegistryIntent(original))
      assert.equal(replayed.contracts.playersLibrary.address, original.contracts.playersLibrary.address)
      assert.equal(
        replayed.contracts.playersImplQueueActions.address,
        original.contracts.playersImplQueueActions.address
      )
      assert.equal(replayed.contracts.playersImplRewards.address, original.contracts.playersImplRewards.address)
      assert.ok(existsInDirectory(value.runDirectory, journalPath(value, first.deployment)))
      assert.ok(existsInDirectory(value.runDirectory, journalPath(value, second.deployment)))
    } finally {
      rmSync(value.root, {recursive: true, force: true})
    }
  })
})

function existsInDirectory(directory: string, path: string): boolean {
  return readdirSync(directory).includes(path.slice(directory.length + 1))
}
