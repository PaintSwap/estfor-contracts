# Estfor Kingdom contracts

![EK_logomark-light_shadow_4K](https://github.com/user-attachments/assets/053d8e67-7e83-41ba-98cd-88d0b4bc3908)

[![Continuous integration](https://github.com/PaintSwap/estfor-contracts/actions/workflows/ci.yml/badge.svg)](https://github.com/PaintSwap/estfor-contracts/actions/workflows/ci.yml)

All the smart contract code for the Estfor Kingdom MMORPG game on the Sonic Blockchain.

Make sure `pnpm` is installed (or replace with equivalent npm instructions)

Foundry is the default tool for compilation, testing, and deployment reconciliation. Legacy Hardhat scripts remain for workflows that still use them. The Foundry configuration pins Solidity 0.8.28.

Install dependencies:

```shell
pnpm install
```

To compile:

```shell
forge compile
```

To run the tests:

```shell
forge test
```

## Existing deployments

Use `deployment:sync` to inspect or change a tracked deployment. The command loads `.env` automatically.

Create and simulate a read-only plan:

```shell
pnpm deployment:sync --deployment sonic-live
```

Apply a reviewed plan:

```shell
pnpm deployment:sync --deployment sonic-live --apply --plan runs/sonic-live/<run-id>/plan.json
```

Resume after an interruption:

```shell
pnpm deployment:sync --deployment sonic-live --resume <run-id>
```

On Sonic (chain 146), reconciliation automatically uses Brio's 49,152-byte runtime limit. It passes `--code-size-limit 49152` to Forge candidate apply and the shared Anvil simulation. No code-size environment override or extra option is required.

### Proposer funding and gas estimates

Plan mode records candidate deployment gas from the pinned simulation in `plan.json` and `plan.md`. It prints the proposer balance, current fee cap and priority fee (or legacy gas price), raw and 130%-buffered gas, required native balance, and shortfall; a shortage warns but does not prevent the read-only plan. Apply reruns the current-state simulation, ignores already deployed candidate addresses, and refuses before deployment or Safe proposal if remaining candidates lack valid gas or fee data or the proposer lacks funds. Forge uses `--gas-estimate-multiplier 130` with the quoted fee and priority, or legacy pricing when EIP-1559 is unavailable. Safe proposal submission is off-chain; Safe execution gas and overhead are outside this funding check. Do not use the proposer for another transaction concurrently or between plan and apply. No candidate deployments means no funding or balance read. Live fee and balance values are not hashed, and older plans without gas fields remain replayable without a schema change.

The command requires `RPC_URL` or `SONIC_RPC`. Upgrade plans and apply operations use `PROPOSER_PRIVATE_KEY`. Safe apply and resume operations use `SAFE_API_KEY`.

See the [deployment reconciliation operator guide](docs/deployment-reconciliation.md) for the command modes, files, and outputs. Tracked addresses are in [Sonic live](deployments/146/sonic-live.json) and [Sonic beta](deployments/146/sonic-beta.json).
