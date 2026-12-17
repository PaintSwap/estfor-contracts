# Estfor Kingdom contracts

![Estfor Kingdom](https://github.com/user-attachments/assets/053d8e67-7e83-41ba-98cd-88d0b4bc3908)

[![Continuous integration](https://github.com/PaintSwap/estfor-contracts/actions/workflows/ci.yml/badge.svg)](https://github.com/PaintSwap/estfor-contracts/actions/workflows/ci.yml)

Estfor Kingdom runs on Sonic. Use Foundry to build and test the contracts. Hardhat exposes the two reconciliation commands. They use Foundry artifacts and do not require a Hardhat build.

## Set up the repository

Install Foundry (Forge, Cast and Anvil), Node.js 24.14.1 or later, pnpm 11 and `jq`. Initialize the submodules before installing packages so pnpm links the PaintSwap OpenZeppelin forks.

```sh
git submodule update --init --recursive
pnpm install --frozen-lockfile
forge build
forge test
pnpm test:deployment-reconciliation
```

Run one Forge or Hardhat command at a time. See [compiler profiles](docs/via-ir-stack-too-deep-discovery.md) for Solidity 0.8.28, library linking and upgrade tests.

## Choose the deployment workflow

| Goal                               | Command                                        | Effect                                                                                                    |
| ---------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Inspect the current beta contracts | `pnpm deployment:sync --deployment sonic-beta` | Reads Sonic, simulates on a fork and writes local review files. No broadcast.                             |
| Inspect selected game data         | `pnpm deployment:game-data-diff --help`        | Lists the required options for [read-only reports](docs/game-data-readiness.md#inspect-selected-domains). |
| Test a new installation locally    | `IS_BETA=true pnpm deploy:foundry:smoke`       | Starts a blank Anvil chain, deploys dependencies and the game, checks the result and stops Anvil.         |
| Create a new game                  | `pnpm deploy:foundry`                          | **Broadcasts immediately** to the configured RPC. Never use it to update beta or live.                    |

Start with the [deployment guide](docs/deployment-reconciliation.md) for environment settings, plan review, Safe execution and recovery. The [game-data guide](docs/game-data-readiness.md) describes which records sync reads, changes or leaves alone.
