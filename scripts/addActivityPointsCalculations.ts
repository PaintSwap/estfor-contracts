import {ethers} from "hardhat"
import {ACTIVITY_POINTS_ADDRESS} from "./contractAddresses"
import {getChainId} from "./utils"
import {ActivityType, activityPointsCalculations} from "./data/activityPointsCalculations"

async function main() {
  const [owner] = await ethers.getSigners()
  console.log(
    `Updating activity points calculationsat address ${ACTIVITY_POINTS_ADDRESS} with the account: ${
      owner.address
    } on chain id ${await getChainId(owner)}`
  )

  const activityPoints = await ethers.getContractAt("ActivityPoints", ACTIVITY_POINTS_ADDRESS)

  for (const [activityType, calculation, base, multiplier, divider, maxPointsPerDay] of activityPointsCalculations) {
    console.log(`Setting activity points for ${ActivityType[activityType]}`)
    const tx = await activityPoints.addPointsCalculation(
      activityType,
      calculation,
      base,
      multiplier,
      divider,
      maxPointsPerDay
    )
    await tx.wait()
  }

  console.log("Done")
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
