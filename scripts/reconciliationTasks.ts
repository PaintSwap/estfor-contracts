import {task} from "hardhat/config"
import type {HardhatRuntimeEnvironment} from "hardhat/types"
import type {DeploymentSyncArgs} from "./deploymentSync"
import type {GameDataDiffArgs} from "./gameDataDiff"

function requireRegistryTarget(hre: HardhatRuntimeEnvironment): void {
  // Hardhat leaves this argument undefined when it uses the default network.
  if (hre.hardhatArguments.network !== undefined) {
    throw new Error("Do not set --network or HARDHAT_NETWORK. Use --deployment and the RPC environment instead.")
  }
}

function finish(exitCode: number): number {
  if (exitCode !== 0) process.exitCode = exitCode
  return exitCode
}

// Keep numeric options as strings so the workflows retain their validation and bigint precision.
task("deployment:sync", "Plan, apply, or resume reconciliation using RPC_URL (or SONIC_RPC)")
  .addParam("deployment", "Tracked deployment ID, such as sonic-live or sonic-beta")
  .addFlag("apply", "Apply a reviewed plan")
  .addOptionalParam("plan", "Path to the reviewed plan JSON (required with --apply)")
  .addOptionalParam("resume", "Resume a reconciliation run by ID")
  .addOptionalParam("block", "Observation block for a new plan")
  .addOptionalParam("output", "Output directory for a new plan")
  .addFlag("allowRemovals", "Permit supported game-data and Shop removals")
  .addOptionalParam("maxGameDataChanges", "Maximum game-data record changes")
  .addOptionalParam("maxGameDataRemovals", "Maximum game-data record removals")
  .addOptionalParam("maxShopChanges", "Maximum changed Shop items")
  .addOptionalParam("maxShopRemovals", "Maximum Shop item removals")
  .addOptionalParam("maxShopValueChange", "Maximum aggregate Shop price change")
  .addOptionalParam("maxSafeOperations", "Maximum operations per Safe batch")
  .addOptionalParam("maxSafeGas", "Maximum gas per Safe batch")
  .addOptionalParam("maxPlanAgeBlocks", "Maximum age of a reviewed plan in blocks")
  .setAction(async (args: DeploymentSyncArgs, hre) => {
    requireRegistryTarget(hre)
    const {runDeploymentSync} = await import("./deploymentSync")
    return finish(await runDeploymentSync(args))
  })

task("deployment:game-data-diff", "Write read-only game-data reports using RPC_URL")
  .addParam("deployment", "Tracked deployment ID, such as sonic-live or sonic-beta")
  .addParam("domains", "Comma-separated game-data or release domains")
  .addParam("block", "Observation block number")
  .addParam("output", "New output directory for diagnostic reports")
  .setAction(async (args: GameDataDiffArgs, hre) => {
    requireRegistryTarget(hre)
    const {runGameDataDiff} = await import("./gameDataDiff")
    return finish(await runGameDataDiff(args))
  })
