import "dotenv/config"
import "@nomicfoundation/hardhat-ethers"
import "@nomicfoundation/hardhat-verify"
import "@openzeppelin/hardhat-upgrades"

import "hardhat-deploy"
import {parseEther, parseUnits} from "ethers"
import type {Addressable, JsonFragment, Signer} from "ethers"
import {existsSync, readFileSync} from "node:fs"
import {join, relative, resolve} from "node:path"
import {TASK_COMPILE, TASK_CONSOLE, TASK_RUN, TASK_TEST} from "hardhat/builtin-tasks/task-names"
import {extendEnvironment, task} from "hardhat/config"
import type {HardhatRuntimeEnvironment, HardhatUserConfig, SolcUserConfig} from "hardhat/types"

task(TASK_COMPILE).setAction(() => {
  throw new Error("Hardhat compilation is disabled. Restore the matching archived Hardhat build for legacy operations.")
})

task(TASK_TEST).setAction(() => {
  throw new Error("Hardhat tests are disabled. Use `forge test`.")
})

const deploymentScripts = new Set([
  "scripts/deploy.ts",
  "scripts/deployAccountAbstraction.ts",
  "scripts/deployBlackMarketTrader.ts",
  "scripts/deployPetNFTReroll.ts",
  "scripts/deployWinter26Release.ts",
  "scripts/impersonate.ts",
  "scripts/overhaulUpgrade.ts",
])
const abiOnlyEnv = "ESTFOR_HARDHAT_ABI_ONLY"

async function requireArchive({artifacts, config: {paths}}: HardhatRuntimeEnvironment, full: boolean) {
  if (!(await artifacts.getBuildInfoPaths()).length || !(await artifacts.getDebugFilePaths()).length) {
    throw new Error(
      "Restore the matching historical Hardhat artifacts/ with build-info and debug files. Do not copy Foundry out/ into artifacts/."
    )
  }
  if (
    full &&
    [join(paths.cache, "validations.json"), join(paths.root, "typechain-types", "index.ts")].some(
      (file) => !existsSync(file)
    )
  ) {
    throw new Error(
      "Restore cache/validations.json and typechain-types/ from the same historical Hardhat build as artifacts/."
    )
  }
}

for (const name of [TASK_RUN, TASK_CONSOLE]) {
  task(name).setAction(async (args, hre, runSuper) => {
    if (!args.noCompile) throw new Error(`Run legacy Hardhat ${name} with --no-compile.`)
    const script = name === TASK_RUN ? relative(hre.config.paths.root, resolve(args.script)) : ""
    const fullArchive =
      deploymentScripts.has(script) || (name === TASK_CONSOLE && process.env.ESTFOR_LEGACY_ARCHIVE === "1")
    const archived = fullArchive || script === "scripts/verifyContracts.ts"
    if (archived) await requireArchive(hre, fullArchive)

    // `run` and `console` load this config again in a child process.
    const previous = process.env[abiOnlyEnv]
    process.env[abiOnlyEnv] = archived ? "0" : "1"
    try {
      return await runSuper(args)
    } finally {
      if (previous === undefined) delete process.env[abiOnlyEnv]
      else process.env[abiOnlyEnv] = previous
    }
  })
}

task("verify").setAction(async (args, hre, runSuper) => {
  if (!args.listNetworks) await requireArchive(hre, false)
  return runSuper(args)
})

type FoundryProfiles = Record<string, {path: string}>
type FoundryCache = {files: Record<string, {artifacts: Record<string, Record<string, FoundryProfiles>>}>}

function foundryAbiReader(root: string) {
  const out = resolve(root, process.env.FOUNDRY_OUT ?? "out")
  const cachePath = resolve(root, process.env.FOUNDRY_CACHE_PATH ?? "cache-foundry", "solidity-files-cache.json")
  let cache: FoundryCache | undefined
  return (name: string): JsonFragment[] => {
    if (!existsSync(cachePath)) throw new Error(`Foundry cache not found at ${cachePath}. Run \`forge build\` first.`)
    cache ??= JSON.parse(readFileSync(cachePath, "utf8")) as FoundryCache
    const split = name.lastIndexOf(":")
    const contract = name.slice(split + 1)
    const paths = new Set<string>()
    for (const [source, {artifacts}] of Object.entries(cache.files)) {
      if (split === -1 ? source.startsWith("contracts/old/") : source !== name.slice(0, split)) continue
      for (const profiles of Object.values(artifacts[contract] ?? {})) {
        for (const {path} of profiles.default ? [profiles.default] : Object.values(profiles)) paths.add(path)
      }
    }
    if (paths.size !== 1) {
      throw new Error(
        paths.size > 1
          ? `Ambiguous Foundry ABI for ${name}. Use source/path.sol:Contract.`
          : `No Foundry ABI for ${name}. Run \`forge build\` first.`
      )
    }
    const path = resolve(out, [...paths][0])
    if (!existsSync(path)) throw new Error(`Foundry artifact missing at ${path}. Run \`forge build\` first.`)
    const {abi} = JSON.parse(readFileSync(path, "utf8"))
    if (!Array.isArray(abi)) throw new Error(`No ABI in Foundry artifact ${path}.`)
    return abi
  }
}

extendEnvironment((hre) => {
  if (process.env[abiOnlyEnv] !== "1") return
  const abi = foundryAbiReader(hre.config.paths.root)
  const getContractAt = hre.ethers.getContractAt
  hre.ethers.getContractAt = ((nameOrAbi: string | JsonFragment[], address: string | Addressable, signer?: Signer) =>
    getContractAt(typeof nameOrAbi === "string" ? abi(nameOrAbi) : nameOrAbi, address, signer)) as typeof getContractAt

  const noBytecode = () => {
    throw new Error(
      "This legacy operation uses Foundry ABIs only. Deployments require matching historical Hardhat artifacts."
    )
  }
  hre.ethers.getContractFactory = noBytecode
  hre.ethers.getContractFactoryFromArtifact = noBytecode
  hre.ethers.deployContract = noBytecode
  hre.deployments.getArtifact = noBytecode
  hre.artifacts.readArtifact = noBytecode
  hre.artifacts.readArtifactSync = noBytecode
})

// Keep these settings and source overrides aligned with the historical Hardhat build.
function historicalCompiler(runs: number): SolcUserConfig {
  return {
    version: "0.8.28",
    settings: {
      evmVersion: "cancun",
      optimizer: {enabled: true, runs, details: {yul: true}},
      viaIR: true,
      outputSelection: {"*": {"*": ["storageLayout"]}},
    },
  }
}

const defaultConfig = historicalCompiler(9_999_999)
const mediumRunsConfig = historicalCompiler(5_000)
const lowRunsConfig = historicalCompiler(1_000)
const lowestRunsConfig = historicalCompiler(320)

const {PRIVATE_KEY, PRIVATE_KEY1, PROPOSER_PRIVATE_KEY, SONIC_RPC, FANTOM_RPC} = process.env
const forkSonic = process.env.USE_HARDHAT_FORK === "true"
if (forkSonic && !SONIC_RPC) throw new Error("Set SONIC_RPC to use USE_HARDHAT_FORK.")

// Legacy scripts use fixed signer indices. Do not shift a later key into an empty slot.
const accounts = PRIVATE_KEY
  ? [PRIVATE_KEY, ...(PRIVATE_KEY1 ? [PRIVATE_KEY1, ...(PROPOSER_PRIVATE_KEY ? [PROPOSER_PRIVATE_KEY] : [])] : [])]
  : []
const layerZeroFixtures = "node_modules/@layerzerolabs/test-devtools-evm-hardhat"

const config: HardhatUserConfig = {
  solidity: {
    compilers: [defaultConfig, mediumRunsConfig, lowRunsConfig, lowestRunsConfig],
    overrides: {
      "contracts/Clans/Clans.sol": lowestRunsConfig,
      "contracts/Clans/LockedBankVaults.sol": lowRunsConfig,
      "contracts/Clans/Territories.sol": lowRunsConfig,
      "contracts/Clans/Raids.sol": lowestRunsConfig,
      "contracts/PassiveActions.sol": mediumRunsConfig,
      "contracts/Players/Players.sol": lowestRunsConfig,
      "contracts/Players/PlayersImplMisc.sol": lowRunsConfig,
      "contracts/Players/PlayersImplProcessActions.sol": lowRunsConfig,
      "contracts/Players/PlayersImplQueueActions.sol": lowestRunsConfig,
      "contracts/Players/PlayersImplRewards.sol": lowestRunsConfig,
      "contracts/Promotions.sol": mediumRunsConfig,
      "contracts/RandomnessBeacon.sol": lowRunsConfig,
      "contracts/ItemNFT.sol": mediumRunsConfig,
      "contracts/PetNFT.sol": lowestRunsConfig,
      "contracts/PlayerNFT.sol": mediumRunsConfig,
      "contracts/Bazaar/OrderBook.sol": lowestRunsConfig,
    },
  },
  networks: {
    hardhat: {
      gasPrice: 0,
      initialBaseFeePerGas: 0,
      allowUnlimitedContractSize: true,
      accounts:
        process.env.USE_PRIVATE_KEY === "true"
          ? accounts.map((privateKey) => ({privateKey, balance: parseEther("100000").toString()}))
          : {count: 20},
      forking:
        forkSonic && SONIC_RPC
          ? {
              url: SONIC_RPC,
              blockNumber: process.env.FORK_BLOCK_NUMBER ? Number(process.env.FORK_BLOCK_NUMBER) : undefined,
            }
          : undefined,
    },
    ...(SONIC_RPC && {sonic: {url: SONIC_RPC, accounts}}),
    ...(FANTOM_RPC && {
      fantom: {url: FANTOM_RPC, accounts: accounts.slice(0, 2), gasPrice: Number(parseUnits("100", "gwei"))},
    }),
  },
  external: {
    contracts: [{artifacts: `${layerZeroFixtures}/artifacts`, deploy: `${layerZeroFixtures}/deploy`}],
    deployments: {hardhat: [`${layerZeroFixtures}/deployments/hardhat`]},
  },
  etherscan: {
    apiKey: process.env.ETHERSCAN_API_KEY ?? "",
    customChains: [
      {
        network: "sonic",
        chainId: 146,
        urls: {apiURL: "https://api.etherscan.io/v2/api", browserURL: "https://sonicscan.org"},
      },
    ],
  },
}

export default config
