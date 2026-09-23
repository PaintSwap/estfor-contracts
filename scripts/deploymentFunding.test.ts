import assert from "node:assert/strict"
import {describe, it} from "node:test"
import {formatEther} from "ethers"
import type {JsonRpcProvider} from "ethers"
import {
  DEPLOYMENT_GAS_MULTIPLIER,
  assertProposerFunding,
  estimateProposerFunding,
  proposerFundingArguments,
  renderProposerFunding,
} from "./deploymentFunding"

const proposer = "0x00000000000000000000000000000000000000aa"

type ProviderCalls = {
  code: Array<{address: string; blockTag: string | undefined}>
  balance: Array<{address: string; blockTag: string | undefined}>
  feeData: number
}

interface MockProviderOptions {
  codes?: Record<string, string>
  feeData?: unknown
  latestBalance?: bigint
  pendingBalance?: bigint
  getCodeError?: Error
  getBalanceError?: Error
  getFeeDataError?: Error
}

function mockProvider(options: MockProviderOptions = {}): {
  provider: Pick<JsonRpcProvider, "getCode" | "getBalance" | "getFeeData">
  calls: ProviderCalls
} {
  const calls: ProviderCalls = {code: [], balance: [], feeData: 0}
  const provider = {
    async getCode(address: string, blockTag?: string) {
      calls.code.push({address, blockTag})
      if (options.getCodeError) throw options.getCodeError
      return options.codes?.[address] ?? "0x"
    },
    async getBalance(address: string, blockTag?: string) {
      calls.balance.push({address, blockTag})
      if (options.getBalanceError) throw options.getBalanceError
      return blockTag === "pending" ? options.pendingBalance ?? 0n : options.latestBalance ?? 0n
    },
    async getFeeData() {
      calls.feeData++
      if (options.getFeeDataError) throw options.getFeeDataError
      return (
        options.feeData ?? {
          gasPrice: 1n,
          maxFeePerGas: null,
          maxPriorityFeePerGas: null,
        }
      )
    },
  }
  return {provider: provider as unknown as Pick<JsonRpcProvider, "getCode" | "getBalance" | "getFeeData">, calls}
}

describe("deployment funding", function () {
  it("quotes EIP-1559 funding and accepts an exact conservative balance", async function () {
    const first = "0x0000000000000000000000000000000000000001"
    const second = "0x0000000000000000000000000000000000000002"
    const {provider, calls} = mockProvider({
      feeData: {gasPrice: 999n, maxFeePerGas: 2n, maxPriorityFeePerGas: 1n},
      latestBalance: 780n,
      pendingBalance: 900n,
    })

    const funding = await estimateProposerFunding(provider, proposer, [
      {contractName: "First", address: first, estimatedGas: "100"},
      {contractName: "Second", address: second, estimatedGas: "200"},
    ])

    assert.deepEqual(funding, {
      proposer,
      deployments: [
        {contractName: "First", address: first, estimatedGas: 100n, gasLimit: 130n},
        {contractName: "Second", address: second, estimatedGas: 200n, gasLimit: 260n},
      ],
      estimatedGas: 300n,
      gasLimit: 390n,
      feePerGas: 2n,
      priorityFeePerGas: 1n,
      balance: 780n,
      requiredBalance: 780n,
      shortfall: 0n,
    })
    assert.deepEqual(calls.code, [
      {address: first, blockTag: "latest"},
      {address: second, blockTag: "latest"},
    ])
    assert.deepEqual(calls.balance, [
      {address: proposer, blockTag: "latest"},
      {address: proposer, blockTag: "pending"},
    ])
    assert.equal(calls.feeData, 1)
    assert.doesNotThrow(() => assertProposerFunding(funding, 146))
  })

  it("uses bigint arithmetic and rounds each deployment gas limit upward", async function () {
    const candidates = [
      {contractName: "One", address: "0x0000000000000000000000000000000000000011", estimatedGas: "1"},
      {contractName: "OneHundredOne", address: "0x0000000000000000000000000000000000000012", estimatedGas: "101"},
      {
        contractName: "Large",
        address: "0x0000000000000000000000000000000000000013",
        estimatedGas: "9007199254740993",
      },
    ]
    const {provider} = mockProvider({
      feeData: {gasPrice: 1n, maxFeePerGas: null, maxPriorityFeePerGas: null},
      latestBalance: 0n,
      pendingBalance: 0n,
    })

    const funding = await estimateProposerFunding(provider, proposer, candidates)
    const largeEstimate = 9_007_199_254_740_993n
    const largeLimit = (largeEstimate * BigInt(DEPLOYMENT_GAS_MULTIPLIER) + 99n) / 100n

    assert.deepEqual(
      funding.deployments.map(({estimatedGas, gasLimit}) => ({estimatedGas, gasLimit})),
      [
        {estimatedGas: 1n, gasLimit: 2n},
        {estimatedGas: 101n, gasLimit: 132n},
        {estimatedGas: largeEstimate, gasLimit: largeLimit},
      ]
    )
    assert.equal(funding.estimatedGas, 1n + 101n + largeEstimate)
    assert.equal(funding.gasLimit, 2n + 132n + largeLimit)
  })

  it("uses the legacy fee when EIP-1559 is unavailable and the lower balance", async function () {
    const {provider} = mockProvider({
      feeData: {gasPrice: 7n, maxFeePerGas: null, maxPriorityFeePerGas: null},
      latestBalance: 100n,
      pendingBalance: 80n,
    })

    const funding = await estimateProposerFunding(provider, proposer, [
      {contractName: "Legacy", address: "0x0000000000000000000000000000000000000021", estimatedGas: "10"},
    ])

    assert.equal(funding.gasLimit, 13n)
    assert.equal(funding.feePerGas, 7n)
    assert.equal(funding.priorityFeePerGas, null)
    assert.equal(funding.balance, 80n)
    assert.equal(funding.requiredBalance, 91n)
    assert.equal(funding.shortfall, 11n)
    assert.throws(() => assertProposerFunding(funding, 1), /native token/)
  })

  it("ignores reused candidates before validating their old or zero estimate", async function () {
    const reusedZero = "0x0000000000000000000000000000000000000031"
    const reusedOldPlan = "0x0000000000000000000000000000000000000032"
    const fresh = "0x0000000000000000000000000000000000000033"
    const {provider, calls} = mockProvider({
      codes: {[reusedZero]: "0x6000", [reusedOldPlan]: "0x6001"},
      feeData: {gasPrice: 3n, maxFeePerGas: null, maxPriorityFeePerGas: null},
      latestBalance: 100n,
      pendingBalance: 100n,
    })

    const funding = await estimateProposerFunding(provider, proposer, [
      {contractName: "ReusedZero", address: reusedZero, estimatedGas: "0"},
      {contractName: "ReusedOldPlan", address: reusedOldPlan},
      {contractName: "Fresh", address: fresh, estimatedGas: "3"},
    ])

    assert.deepEqual(funding.deployments, [{contractName: "Fresh", address: fresh, estimatedGas: 3n, gasLimit: 4n}])
    assert.equal(funding.requiredBalance, 12n)
    assert.equal(calls.feeData, 1)
    assert.equal(calls.balance.length, 2)
  })

  it("returns zero funding and does not request fees or balances for no-op work", async function () {
    const empty = mockProvider({
      getFeeDataError: new Error("fee data must not be requested"),
      getBalanceError: new Error("balance must not be requested"),
    })
    assert.deepEqual(await estimateProposerFunding(empty.provider, proposer, []), {
      proposer,
      deployments: [],
      estimatedGas: 0n,
      gasLimit: 0n,
      feePerGas: 0n,
      priorityFeePerGas: null,
      balance: 0n,
      requiredBalance: 0n,
      shortfall: 0n,
    })
    assert.equal(empty.calls.feeData, 0)
    assert.equal(empty.calls.balance.length, 0)

    const reused = mockProvider({
      codes: {"0x0000000000000000000000000000000000000041": "0x6000"},
      getFeeDataError: new Error("fee data must not be requested"),
      getBalanceError: new Error("balance must not be requested"),
    })
    const funding = await estimateProposerFunding(reused.provider, proposer, [
      {contractName: "Reused", address: "0x0000000000000000000000000000000000000041", estimatedGas: "0"},
    ])
    assert.equal(funding.shortfall, 0n)
    assert.equal(reused.calls.feeData, 0)
    assert.equal(reused.calls.balance.length, 0)
  })

  it("rejects missing, non-positive, and invalid gas for undeployed candidates", async function () {
    const cases: Array<{label: string; estimatedGas?: string}> = [
      {label: "missing"},
      {label: "zero", estimatedGas: "0"},
      {label: "negative", estimatedGas: "-1"},
      {label: "fractional", estimatedGas: "1.5"},
      {label: "non-numeric", estimatedGas: "not-a-gas-value"},
    ]

    for (const [index, candidate] of cases.entries()) {
      const provider = mockProvider()
      await assert.rejects(
        estimateProposerFunding(provider.provider, proposer, [
          {
            contractName: `Invalid${candidate.label}`,
            address: `0x${String(index + 5).padStart(40, "0")}`,
            estimatedGas: candidate.estimatedGas,
          },
        ]),
        (error: unknown) =>
          error instanceof Error &&
          error.message.includes(`Invalid${candidate.label}`) &&
          error.message.includes("gas estimate") &&
          error.message.includes("positive")
      )
      assert.equal(provider.calls.feeData, 0)
      assert.equal(provider.calls.balance.length, 0)
    }
  })

  it("fails closed for invalid fee data instead of falling back to gasPrice", async function () {
    const invalidFeeData = [
      {gasPrice: 3n, maxFeePerGas: 10n, maxPriorityFeePerGas: 11n},
      {gasPrice: 3n, maxFeePerGas: 0n, maxPriorityFeePerGas: 0n},
      {gasPrice: 3n, maxFeePerGas: 10n, maxPriorityFeePerGas: null},
      {gasPrice: null, maxFeePerGas: null, maxPriorityFeePerGas: null},
    ]

    for (const feeData of invalidFeeData) {
      const provider = mockProvider({feeData, latestBalance: 1_000n, pendingBalance: 1_000n})
      await assert.rejects(
        estimateProposerFunding(provider.provider, proposer, [
          {contractName: "FeeData", address: "0x0000000000000000000000000000000000000051", estimatedGas: "1"},
        ]),
        /Invalid (?:EIP-1559|legacy) fee data/
      )
      assert.equal(provider.calls.balance.length, 0)
    }
  })

  it("propagates provider failures from code, fee, and balance reads", async function () {
    const codeError = new Error("code RPC unavailable")
    await assert.rejects(
      estimateProposerFunding(mockProvider({getCodeError: codeError}).provider, proposer, [
        {contractName: "CodeRPC", address: "0x0000000000000000000000000000000000000061", estimatedGas: "1"},
      ]),
      (error: unknown) => error === codeError
    )

    const feeError = new Error("fee RPC unavailable")
    await assert.rejects(
      estimateProposerFunding(mockProvider({getFeeDataError: feeError}).provider, proposer, [
        {contractName: "FeeRPC", address: "0x0000000000000000000000000000000000000062", estimatedGas: "1"},
      ]),
      (error: unknown) => error === feeError
    )

    const balanceError = new Error("balance RPC unavailable")
    await assert.rejects(
      estimateProposerFunding(mockProvider({getBalanceError: balanceError}).provider, proposer, [
        {contractName: "BalanceRPC", address: "0x0000000000000000000000000000000000000063", estimatedGas: "1"},
      ]),
      (error: unknown) => error === balanceError
    )
  })

  it("renders funding without secrets and emits explicit Forge arguments", function () {
    const funding = {
      proposer,
      deployments: [
        {
          contractName: "Candidate",
          address: "0x0000000000000000000000000000000000000071",
          estimatedGas: 11n,
          gasLimit: 15n,
        },
      ],
      estimatedGas: 11n,
      gasLimit: 15n,
      feePerGas: 2_000_000_000_000_000n,
      priorityFeePerGas: 1_000_000_000_000_000n,
      balance: 1_000_000_000_000_000_000n,
      requiredBalance: 30_000_000_000_000_000n,
      shortfall: 0n,
    }
    const summary = renderProposerFunding(funding, 146)

    assert.match(summary, /Balance: 1\.0 S/)
    assert.match(summary, /Raw estimated gas: 11/)
    assert.ok(summary.includes("Buffered gas (130%): 15"))
    assert.match(summary, /Fee rate: 2000000000000000 wei\/gas/)
    assert.match(summary, /Required: 0\.03 S/)
    assert.match(summary, /Shortfall: 0\.0 S/)
    assert.match(summary, /excludes Safe execution gas/)
    assert.deepEqual(proposerFundingArguments(funding), [
      "--gas-estimate-multiplier",
      "130",
      "--with-gas-price",
      "2000000000000000",
      "--priority-gas-price",
      "1000000000000000",
    ])
    assert.deepEqual(proposerFundingArguments({...funding, priorityFeePerGas: null}), [
      "--gas-estimate-multiplier",
      "130",
      "--with-gas-price",
      "2000000000000000",
      "--legacy",
    ])

    const insufficient = {...funding, balance: 1n, requiredBalance: 30n, shortfall: 29n}
    assert.throws(
      () => assertProposerFunding(insufficient, 1),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(proposer) &&
        error.message.includes(`balance ${formatEther(1n)} native token`) &&
        error.message.includes(`required ${formatEther(30n)} native token`) &&
        error.message.includes(`shortfall ${formatEther(29n)} native token`)
    )
  })
})
