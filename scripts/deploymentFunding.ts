import {formatEther} from "ethers"
import type {JsonRpcProvider} from "ethers"

export interface CandidateGasEstimate {
  contractName: string
  address: string
  estimatedGas?: string
}

export const DEPLOYMENT_GAS_MULTIPLIER = 130

export interface ProposerFunding {
  proposer: string
  deployments: Array<{
    contractName: string
    address: string
    estimatedGas: bigint
    gasLimit: bigint
  }>
  estimatedGas: bigint
  gasLimit: bigint
  feePerGas: bigint
  priorityFeePerGas: bigint | null
  balance: bigint
  requiredBalance: bigint
  shortfall: bigint
}

type FundingProvider = Pick<JsonRpcProvider, "getCode" | "getBalance" | "getFeeData">

type FeeQuote = {
  feePerGas: bigint
  priorityFeePerGas: bigint | null
}

function isBigInt(value: unknown): value is bigint {
  return typeof value === "bigint"
}

function gasEstimate(candidate: CandidateGasEstimate): bigint {
  const value = candidate.estimatedGas
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw new Error(
      `Candidate ${candidate.contractName} at ${candidate.address} has a missing or invalid gas estimate; ` +
        "deploymentSync requires a positive decimal gas estimate for every undeployed candidate"
    )
  }

  const parsed = BigInt(value)
  if (parsed <= 0n) {
    throw new Error(
      `Candidate ${candidate.contractName} at ${candidate.address} has a non-positive gas estimate (${value}); ` +
        "deploymentSync requires a positive decimal gas estimate for every undeployed candidate"
    )
  }
  return parsed
}

function bufferedGasLimit(estimatedGas: bigint): bigint {
  const multiplier = BigInt(DEPLOYMENT_GAS_MULTIPLIER)
  return (estimatedGas * multiplier + 99n) / 100n
}

function feeQuote(feeData: unknown): FeeQuote {
  if (feeData === null || typeof feeData !== "object") {
    throw new Error("Invalid fee data: the provider did not return fee information")
  }

  const data = feeData as {
    gasPrice?: unknown
    maxFeePerGas?: unknown
    maxPriorityFeePerGas?: unknown
  }
  const maxFeePerGas = data.maxFeePerGas
  const maxPriorityFeePerGas = data.maxPriorityFeePerGas
  const eip1559Available = maxFeePerGas !== null && maxFeePerGas !== undefined
  const priorityAvailable = maxPriorityFeePerGas !== null && maxPriorityFeePerGas !== undefined

  if (eip1559Available || priorityAvailable) {
    if (
      !isBigInt(maxFeePerGas) ||
      maxFeePerGas <= 0n ||
      !isBigInt(maxPriorityFeePerGas) ||
      maxPriorityFeePerGas < 0n ||
      maxPriorityFeePerGas > maxFeePerGas
    ) {
      throw new Error(
        "Invalid EIP-1559 fee data: maxFeePerGas must be positive and " +
          "maxPriorityFeePerGas must be non-negative and no greater than maxFeePerGas"
      )
    }
    return {feePerGas: maxFeePerGas, priorityFeePerGas: maxPriorityFeePerGas}
  }

  if (!isBigInt(data.gasPrice) || data.gasPrice <= 0n) {
    throw new Error("Invalid legacy fee data: gasPrice must be a positive integer when EIP-1559 is unavailable")
  }
  return {feePerGas: data.gasPrice, priorityFeePerGas: null}
}

function balanceValue(value: unknown, blockTag: "latest" | "pending"): bigint {
  if (!isBigInt(value) || value < 0n) {
    throw new Error(`Invalid ${blockTag} proposer balance returned by the provider`)
  }
  return value
}

function zeroFunding(proposer: string): ProposerFunding {
  return {
    proposer,
    deployments: [],
    estimatedGas: 0n,
    gasLimit: 0n,
    feePerGas: 0n,
    priorityFeePerGas: null,
    balance: 0n,
    requiredBalance: 0n,
    shortfall: 0n,
  }
}

export async function estimateProposerFunding(
  provider: FundingProvider,
  proposer: string,
  estimates: CandidateGasEstimate[]
): Promise<ProposerFunding> {
  const undeployed: CandidateGasEstimate[] = []
  for (const candidate of estimates) {
    const code = await provider.getCode(candidate.address, "latest")
    if (code === "0x") undeployed.push(candidate)
  }

  if (undeployed.length === 0) return zeroFunding(proposer)

  const deployments = undeployed.map((candidate) => {
    const estimatedGas = gasEstimate(candidate)
    return {
      contractName: candidate.contractName,
      address: candidate.address,
      estimatedGas,
      gasLimit: bufferedGasLimit(estimatedGas),
    }
  })
  const estimatedGas = deployments.reduce((total, deployment) => total + deployment.estimatedGas, 0n)
  const gasLimit = deployments.reduce((total, deployment) => total + deployment.gasLimit, 0n)
  const {feePerGas, priorityFeePerGas} = feeQuote(await provider.getFeeData())
  const [latestBalanceResult, pendingBalanceResult] = await Promise.all([
    provider.getBalance(proposer, "latest"),
    provider.getBalance(proposer, "pending"),
  ])
  const latestBalance = balanceValue(latestBalanceResult, "latest")
  const pendingBalance = balanceValue(pendingBalanceResult, "pending")
  const balance = latestBalance < pendingBalance ? latestBalance : pendingBalance
  const requiredBalance = gasLimit * feePerGas
  const shortfall = requiredBalance > balance ? requiredBalance - balance : 0n

  return {
    proposer,
    deployments,
    estimatedGas,
    gasLimit,
    feePerGas,
    priorityFeePerGas,
    balance,
    requiredBalance,
    shortfall,
  }
}

function nativeToken(chainId: number): string {
  return chainId === 146 ? "S" : "native token"
}

export function assertProposerFunding(funding: ProposerFunding, chainId: number): void {
  if (funding.shortfall === 0n) return
  const token = nativeToken(chainId)
  throw new Error(
    `Insufficient funds for proposer ${funding.proposer}: ` +
      `balance ${formatEther(funding.balance)} ${token}, ` +
      `required ${formatEther(funding.requiredBalance)} ${token}, ` +
      `shortfall ${formatEther(funding.shortfall)} ${token}`
  )
}

export function renderProposerFunding(funding: ProposerFunding, chainId: number): string {
  if (funding.deployments.length === 0) {
    return `Proposer funding: ${funding.proposer}\nNo candidate deployments remain; no proposer gas funding is required. Balance was not checked. Safe execution is separate.`
  }
  const token = nativeToken(chainId)
  const priority =
    funding.priorityFeePerGas === null ? "legacy" : `priority fee ${funding.priorityFeePerGas.toString()} wei/gas`
  return [
    `Proposer funding: ${funding.proposer}`,
    `Balance: ${formatEther(funding.balance)} ${token}`,
    `Raw estimated gas: ${funding.estimatedGas.toString()}`,
    `Buffered gas (${DEPLOYMENT_GAS_MULTIPLIER}%): ${funding.gasLimit.toString()}`,
    `Fee rate: ${funding.feePerGas.toString()} wei/gas (${priority})`,
    `Required: ${formatEther(funding.requiredBalance)} ${token}`,
    `Shortfall: ${formatEther(funding.shortfall)} ${token}`,
    "This quote excludes Safe execution gas.",
  ].join("\n")
}

export function proposerFundingArguments(funding: ProposerFunding): string[] {
  return [
    "--gas-estimate-multiplier",
    String(DEPLOYMENT_GAS_MULTIPLIER),
    "--with-gas-price",
    funding.feePerGas.toString(),
    ...(funding.priorityFeePerGas === null
      ? ["--legacy"]
      : ["--priority-gas-price", funding.priorityFeePerGas.toString()]),
  ]
}
