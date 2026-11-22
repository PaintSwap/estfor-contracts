import {ethers} from "hardhat"
import {GAME_SUBSIDISATION_REGISTRY_ADDRESS, SELECTED_DEPLOYMENT} from "./contractAddresses"
import {initialiseSafe, sendTransactionSetToSafe} from "./utils"
import {OperationType, MetaTransactionData} from "@safe-global/types-kit"
import {GameSubsidisationRegistry__factory} from "../typechain-types"
import {getSubsidyGroups} from "./data/groupSubsidyLimits"

async function main() {
  const [, , proposer] = await ethers.getSigners()
  const network = await ethers.provider.getNetwork()
  const {useSafe, apiKit, protocolKit} = await initialiseSafe(network)
  console.log(
    `Set game subsidy limits using account: ${proposer.address} on chain id ${network.chainId}, useSafe: ${useSafe}`
  )

  if (useSafe) {
    const transactionSet: MetaTransactionData[] = []
    const iface = GameSubsidisationRegistry__factory.createInterface()

    const groups = getSubsidyGroups(SELECTED_DEPLOYMENT)
    const contractAddresses = groups.flatMap((g) => g.selectors.map((s) => s.contract))
    const selectors = groups.flatMap((g) => g.selectors.map((s) => s.selector))
    const groupIds = groups.flatMap((g) => g.selectors.map((s) => s.groupId))

    const limitGroupIds = groups.map((g) => g.groupId)
    const multiplier = SELECTED_DEPLOYMENT.profile === "beta" ? 10 : 1
    const limits = groups.map((g) => g.limit * multiplier)

    transactionSet.push({
      to: GAME_SUBSIDISATION_REGISTRY_ADDRESS,
      value: "0",
      data: iface.encodeFunctionData("setFunctionGroups", [contractAddresses, selectors, groupIds]),
      operation: OperationType.Call,
    })
    transactionSet.push({
      to: GAME_SUBSIDISATION_REGISTRY_ADDRESS,
      value: "0",
      data: iface.encodeFunctionData("setGroupLimits", [limitGroupIds, limits]),
      operation: OperationType.Call,
    })
    await sendTransactionSetToSafe(network, protocolKit, apiKit, transactionSet, proposer)
  }
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
