# Foundry compiler profiles

[Foundry](../foundry.toml) uses Solidity 0.8.28, Cancun and the optimizer with 9,999,999 runs. It uses legacy code generation by default. `compilation_restrictions` selects the `via-ir` profile for sources that need the intermediate representation (IR), including archived implementations and a test decoder.

Foundry must scan `scripts/` to apply the IR restriction to [DeployGame](../scripts/DeployGame.s.sol). This keeps the script below the 49,152-byte limit without changing how Foundry compiles the game contracts.

## Keep restricted imports out of tests and scripts

Foundry selects a profile that satisfies the source and its imports. Importing an IR-only implementation can move a whole test fixture into the slower compiler job, even if the test deploys the contract by artifact name.

Import the contract's interface instead. Load the compiled artifact by source, contract and profile. For example, with [IOrderBook](../contracts/Bazaar/interfaces/IOrderBook.sol):

```solidity
IOrderBook orderBook = IOrderBook(vm.deployCode("contracts/Bazaar/OrderBook.sol:OrderBook:via-ir"));
```

[EstforTest](../test/utils/EstforTest.sol) installs library code at the fixed addresses in `foundry.toml`. [FullGameStack](../test/utils/FullGameStack.sol) shows how to deploy and wire the fixtures. Those fixed addresses are for tests. Fresh deployment links the new libraries, and [reconciliation](deployment-reconciliation.md) builds candidates with the target deployment's library addresses.

For an upgrade, follow the [archive and validation rules](../AGENTS.md#upgradeable-implementations). Run `forge clean` before the targeted [upgrade-safety test](../test/UpgradeSafety.t.sol), then run the behavioral tests. Keep the Foundry cache and build information together. The validator uses the current build ID to find the implementation and its reference.

Keep the archive named by each current `@custom:oz-upgrades-from` annotation, older versions that tests deploy, and their imports. When pruning an unused version, remove its compiler restriction and any archive annotations that still name it. Keep the [deployed storage layouts](deployment-reconciliation.md) independently of the source archives.

## Why the project uses selective IR

The September 2026 investigation reproduced stack errors in OrderBook, PetNFTLibrary, Clans, PlayersLibrary, CombatantsHelper, LockedBankVaultsLibrary, Quests, PlayerNFT, PassiveActions and UsageBasedSessionModule. Restricting those files alone still sent 278 of 282 sources through IR. Isolating the imports made the difference.

| Cold `forge test --force` run with Foundry 1.8.1 | Wall time | Peak memory | Tests passed |
| ------------------------------------------------ | --------: | ----------: | -----------: |
| Global IR                                        |  894.82 s |    4.56 GiB |          997 |
| Selective IR with interfaces                     |  107.35 s |    2.59 GiB |          997 |

These are historical single runs after `forge clean`, not current timing targets. See Foundry's [compilation restrictions](https://www.getfoundry.sh/config/reference/solidity-compiler#compilation-restrictions) and [artifact deployment](https://www.getfoundry.sh/reference/cheatcodes/deploy-code).
