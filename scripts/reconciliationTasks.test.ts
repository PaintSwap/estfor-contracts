import assert from "node:assert/strict"
import {it, type TestContext} from "node:test"
import {ArgumentsParser} from "hardhat/internal/cli/ArgumentsParser"
import {HardhatContext} from "hardhat/internal/context"
import {getEnvHardhatArguments} from "hardhat/internal/core/params/env-variables"
import {HARDHAT_PARAM_DEFINITIONS} from "hardhat/internal/core/params/hardhat-params"
import type {HardhatRuntimeEnvironment} from "hardhat/types"
import "./deploymentSync"

// Register the extension without loading project config, creating a provider, or starting the Hardhat CLI.
const context = HardhatContext.createHardhatContext()
try {
  require("./reconciliationTasks")
} finally {
  HardhatContext.deleteHardhatContext()
}
const parser = new ArgumentsParser()
const tasks = context.tasksDSL.getTaskDefinitions()
const sync = ["deployment:sync", "--deployment", "sonic-beta"]
const diff = [
  "deployment:game-data-diff",
  "--deployment",
  "not-a-deployment",
  "--domains",
  "avatars,clan-tiers",
  "--block",
  "81234567",
  "--output",
  "unused",
]

function invocation(argv: string[], env: NodeJS.ProcessEnv = {}) {
  const {hardhatArguments, scopeOrTaskName, allUnparsedCLAs} = parser.parseHardhatArguments(
    HARDHAT_PARAM_DEFINITIONS,
    getEnvHardhatArguments(HARDHAT_PARAM_DEFINITIONS, env),
    argv
  )
  assert.ok(scopeOrTaskName)
  const task = tasks[scopeOrTaskName]
  assert.ok(task && !task.isSubtask)
  const args = parser.parseTaskArguments(task, allUnparsedCLAs.slice(1))
  return {
    args,
    action: () =>
      task.action(
        args,
        {hardhatArguments} as HardhatRuntimeEnvironment,
        Object.assign(
          async () => {
            assert.fail("Unexpected runSuper")
          },
          {isDefined: false}
        )
      ),
  }
}

function isolateProcess(t: TestContext) {
  const {env, exitCode} = process
  process.env = {...env}
  delete process.env.RPC_URL
  delete process.env.SONIC_RPC
  t.after(() => {
    process.env = env
    process.exitCode = exitCode
  })
  return t.mock.method(console, "error", () => {})
}

it("registers the sync CLI flags and preserves exact numeric strings", () => {
  const {args} = invocation([
    ...sync,
    "--apply",
    "--plan",
    "plan.json",
    "--resume",
    "run-id",
    "--block",
    "123",
    "--output",
    "reports",
    "--allow-removals",
    "--max-game-data-changes",
    "10",
    "--max-game-data-removals",
    "1",
    "--max-shop-changes",
    "20",
    "--max-shop-removals",
    "2",
    "--max-shop-value-change",
    "9007199254740993",
    "--max-safe-operations",
    "30",
    "--max-safe-gas",
    "9007199254740995",
    "--max-plan-age-blocks",
    "40",
  ])
  assert.deepEqual(args, {
    deployment: "sonic-beta",
    apply: true,
    plan: "plan.json",
    resume: "run-id",
    block: "123",
    output: "reports",
    allowRemovals: true,
    maxGameDataChanges: "10",
    maxGameDataRemovals: "1",
    maxShopChanges: "20",
    maxShopRemovals: "2",
    maxShopValueChange: "9007199254740993",
    maxSafeOperations: "30",
    maxSafeGas: "9007199254740995",
    maxPlanAgeBlocks: "40",
  })
})

it("requires all four diagnostic options and rejects duplicate options", () => {
  assert.deepEqual(invocation(diff).args, {
    deployment: "not-a-deployment",
    domains: "avatars,clan-tiers",
    block: "81234567",
    output: "unused",
  })
  assert.throws(() => invocation(diff.slice(0, -2)), /--output/)
  assert.throws(() => invocation([...diff, "--block", "81234568"]), /--block/)
})

it("rejects explicit network selection even when it names Hardhat's default network", async () => {
  for (const options of [sync, diff]) {
    await assert.rejects(invocation(["--network", "hardhat", ...options]).action(), /Do not set --network/)
    await assert.rejects(invocation([...options, "--network", "sonic"]).action(), /Do not set --network/)
    await assert.rejects(invocation(options, {HARDHAT_NETWORK: "sonic"}).action(), /HARDHAT_NETWORK/)
  }
})

it("preserves sync mode validation and the SONIC_RPC fallback without an explicit network", async (t) => {
  const error = isolateProcess(t)
  assert.equal(await invocation([...sync, "--apply", "--resume", "run-id"]).action(), 1)
  assert.deepEqual(error.mock.calls[0].arguments, ["Use either --apply or --resume, not both"])
  assert.equal(await invocation([...sync, "--output", "--apply"]).action(), 1)
  assert.deepEqual(error.mock.calls[1].arguments, ["--output requires a value"])
  process.env.SONIC_RPC = "https://sonic.invalid"
  assert.equal(await invocation([...sync, "--block", "-1"]).action(), 1)
  assert.deepEqual(error.mock.calls[2].arguments, ["--block must be a non-negative integer"])
  assert.equal(process.exitCode, 1)
})

it("requires RPC_URL for diagnostics and reports a safe error for registry failures", async (t) => {
  const error = isolateProcess(t)
  process.env.SONIC_RPC = "https://sonic.invalid"
  assert.equal(await invocation(diff).action(), 1)
  assert.deepEqual(error.mock.calls[0].arguments, ["Set RPC_URL to a read-only RPC endpoint"])
  process.env.RPC_URL = "https://rpc.invalid/private-token"
  assert.equal(await invocation(diff).action(), 1)
  assert.deepEqual(error.mock.calls[1].arguments, ["Game-data diagnostic failed"])
  assert.equal(process.exitCode, 1)
})
