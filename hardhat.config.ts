import {TASK_COMPILE, TASK_TEST} from "hardhat/builtin-tasks/task-names"
import {task} from "hardhat/config"
import "./scripts/reconciliationTasks"

task(TASK_COMPILE).setAction(() => {
  throw new Error("Hardhat compilation is disabled. Use `forge build`.")
})

task(TASK_TEST).setAction(() => {
  throw new Error("Hardhat tests are disabled. Use `forge test`.")
})

// Keep Hardhat's built-in clean task away from archived deployment artifacts.
export default {paths: {artifacts: "artifacts/reconciliation-cli", cache: "cache/reconciliation-cli"}}
