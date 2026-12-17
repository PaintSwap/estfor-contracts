# Manage an existing Sonic deployment

Use `deployment:sync` for upgrades and [managed game data](game-data-readiness.md). **Stop after planning for a read-only beta test.** Apply broadcasts code deployments and submits proposals. Safe signers approve and execute them separately.

## Select the target

[Beta](../deployments/146/sonic-beta.json) and [live](../deployments/146/sonic-live.json) share chain 146 **and the same Safe**. Check the deployment ID, profile and target addresses before you approve a batch. Use `--deployment`; the tasks reject `--network` and `HARDHAT_NETWORK`. `IS_BETA` does not select a sync target.

Complete the [repository setup](../README.md#set-up-the-repository). Sync loads `.env` automatically. Keep credentials out of the registry and review files.

| Setting                  | When required                                                                                                                                                                                         |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RPC_URL` or `SONIC_RPC` | Every sync. `RPC_URL` takes priority. Use an archive RPC that can serve the original block throughout review and recovery.                                                                            |
| `PROPOSER_PRIVATE_KEY`   | To predict candidate addresses, deploy code or sign proposals. Keep the same key for replay and resume of a plan with candidates. The proposer must be a Safe owner or authorized delegate to submit. |
| `SAFE_API_KEY`           | To submit proposals and refresh their status during resume.                                                                                                                                           |

Sync and `deployment:game-data-diff` each limit upstream requests to **five calls per second** by default. A run shares one budget across its clients, including Cast, Forge and Anvil. Each call in a batch and each retry counts separately. Run one command at a time per endpoint. Set `RECONCILIATION_RPC_CALLS_PER_SECOND` to a positive integer to match your provider's limit.

Each read attempt times out after 60 seconds. The adapter retries only failed reads. It waits 1, 2 and 4 seconds for transient connection errors, timeouts, rate limits and HTTP 408, 500, 502, 503 or 504. A longer `Retry-After` takes precedence. If the requested wait exceeds 60 seconds, the read fails. The adapter never retries broadcasts or contract reverts.

Forks that share one adapter reuse identical balance, nonce, code and storage reads pinned to the same block hash. The cache lasts only for that run. Block numbers, `latest`, canonicality checks, failed reads and `eth_call` results bypass the cache.

Sync requires `eth_call` with a block hash and `code` and `stateDiff` overrides. It groups up to eight action, action-choice or item ID pages, or 32 inexpensive single-record getters. An item definition page shares one call with up to 32 token URIs. Shop, quest and other unclassified reads stay at four per call. If a batch fails, check the reported block, contract addresses and getters before rerunning the plan.

Anvil executes the transactions and checks upgrades, ownership and wiring. Sync checks Shop and game data at the original block with the fork's simulated writes overlaid. This avoids fetching each storage slot through Anvil. The temporary reader is never deployed.

## Plan without broadcasting

```sh
pnpm deployment:sync --deployment sonic-beta
```

Sync builds the contracts, reads a pinned block and simulates unblocked changes on a temporary Anvil fork. It can update observed `onchainVersion` values in the local registry. `--block <number>` selects a historical observation for the plan, but sync still refreshes the registry from the latest block first.

Keep the entire `runs/sonic-beta/<run-id>/` directory. Git ignores it. Use the default path for a run you intend to resume. Save the checkout and build outputs with the run: replay checks the Git revision, registry intent, artifacts, build information and plan hash. Finish the run on the same revision before committing registry updates.

1. Read `plan.md` for the block, Safe, errors, warnings, candidate addresses and data scopes. A plan with errors exits with status 2. If the command fails before writing a plan, fix the reported failure and plan again.
2. Check `plan.json` for the exact changes, validation results, dependencies, limits and simulation. Require zero errors and a `passed` simulation for writes. `no-op` means there was nothing to simulate.
3. Review each `safe-transaction-builder-*.json` in order. The fork executes individual calls as the Safe. Batching can move dependent calls together **after** simulation. Check the final order and batch boundaries separately. The fork does not test Safe service submission, signatures or the full multisend transaction.
4. Check the funding estimate. Apply rechecks fees and the lower of the latest and pending proposer balances. It requires 130% of estimated gas at the quoted fee for outstanding deployments. A shortfall warns during planning and blocks apply. Safe execution costs are separate.

**Deferred means unchecked.** Upgrade candidates, upgrade calls or upgrade blockers defer all game-data adapters. The Shop catalog can run alongside upgrades unless the planned Shop upgrade needs to install `getShopItemStates`. Expect a second review after execution. A passing upgrade simulation alone cannot establish data alignment.

### What the upgrade plan covers

The [inventory](../scripts/deploymentInventory.ts) reads UUPS implementation slots, the Bank beacon's `implementation()` and five Players delegate slots. It checks code, Safe ownership, UUPS UUIDs and [selected roles and strategy links](../scripts/deploymentWiring.ts). It reports wiring errors without repairing them. A missing [historical OpenZeppelin manifest](../.openzeppelin/sonic.json) entry can produce a warning even when no upgrade is planned.

The [upgrade planner](../scripts/upgradeReconciliation.ts) selects candidates for executable, library or immutable differences. Metadata alone does not trigger an upgrade, but a changed library also selects its consumers. Unknown comparisons and failed OpenZeppelin validation block the plan.

- Sync predicts CREATE addresses from the proposer nonce. It links dependent candidates to replacement libraries, then deploys libraries before delegates and upgradeable implementations. Reserve the proposer for this run. If an unrelated transaction changes its nonce, replan before applying.
- The Safe calls `upgradeToAndCall`, beacon `upgradeTo` or `Players.setImpls`. A UUPS upgrade includes declared reinitializer calldata only when `onchainVersion < targetVersion`. A version difference alone does not schedule an upgrade.
- A [Bridge](../scripts/bridgeIdentity.ts) upgrade must retain the declared LayerZero endpoint. For BankFactory, use the active build's embedded `BeaconProxy` creation code to predict new CREATE2 addresses. Look up existing banks with `getBankAddress(clanId)`.
- Sonic Brio permits 49,152 bytes of runtime code and 98,304 bytes of init code. Sync sets the Sonic runtime limit for Anvil simulation and Forge candidate deployment.

### Storage checks run for every UUPS and beacon candidate

Sync runs [OpenZeppelin validation](../scripts/deploymentStorage.ts) once per compiler build in each process. It checks each candidate against its annotated archive and separately against the active implementation. The review includes the archive name, candidate warnings and deployed layout hash. Build-wide diagnostics go to the console.

The active implementation can predate the archive. Sync matches its address to `address` or `allAddresses` in the Sonic manifest or to `deployments/<chain-id>/layouts/<lowercase-implementation-address>.json`. It verifies the candidate build against the creation code.

Missing, ambiguous or incompatible layouts block the upgrade. Recover a missing OpenZeppelin `StorageLayout` from the verified original build. Never substitute the latest archive. Check representative stored records on a fork as well. Layout checks cannot verify business meaning.

If Foundry has duplicate builds after switching sources, run `forge clean` and generate a new plan before review. Do not clean the build during an active run.

- Only `orderbookV2` uses [OrderBook](../contracts/Bazaar/OrderBook.sol). The retired Bazaar proxy has a different storage layout. Keep it out of both deployment registries.
- Only `ANNIV3_2026` used [Promotion](../contracts/globals/promotions.sol) ID 5. Sync accepts the historical name `HOLIDAY4` at this ordinal only. It does not rewrite chain data.

### Change limits before review

Use `pnpm deployment:sync --help` for all options. Supply values after a space. Apply and resume reuse the plan's change and batch limits. Generate a new plan to change them.

| Plan options                                          | Defaults and units                                                                                                                           |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `--max-game-data-changes`, `--max-game-data-removals` | 100 changed records, 10 removals including destructive replacements. A grouped record can generate multiple calls.                           |
| `--max-shop-changes`, `--max-shop-removals`           | 100 changed token IDs, 10 removals across buyable entries and unsellable flags.                                                              |
| `--max-shop-value-change`                             | Sum of absolute price differences, including additions and removals. Default 10,000 BRUSH. Pass base units.                                  |
| `--max-safe-operations`, `--max-safe-gas`             | 20 calls and 8,000,000 estimated target-call gas per batch. Declared dependencies stay together. A group that exceeds a cap blocks batching. |

Removals are off by default. Review the affected keys before planning with `--allow-removals`. It applies to both Shop and game data. It cannot override an unsupported write or incomplete discovery.

## Apply only after approval

Set `RUN_ID` to the directory name printed by the planner. **This command can spend S and submit Safe proposals.**

```sh
pnpm deployment:sync --deployment sonic-beta --apply --plan "runs/sonic-beta/$RUN_ID/plan.json"
```

Apply replays the original block and checks the immutable review files. It checks plan age (default `--max-plan-age-blocks 3600`), rebuilds and simulates current state, and checks the authority, candidates and calls. If the plan is stale, review a new one. Apply verifies candidate deployments before submitting the Safe batches. It never executes those batches.

In the Safe, match each proposal to its reviewed calls and nonce. Check pending gameplay, release timing and any competing proposals again before execution. Execute batches in order. Replanning does not cancel an old proposal. Coordinate with signers to prevent stale calls from executing.

## Resume and verify

```sh
pnpm deployment:sync --deployment sonic-beta --resume "$RUN_ID"
```

Resume refreshes the run's Safe journals and writes `remainder-plan-<hash>.json`, Markdown and any new batch files. It does not send transactions. Inspect the result even if the command exits successfully. Resume cannot verify keys that still await Safe execution.

| Result                                                        | Next step                                                                                                                                                                                                                              |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Interrupted apply                                             | Preserve `candidate-*.json` and `safe-proposal-*.json`. Check the recorded transactions and proposals before retrying. Apply can recover a broadcast from historical nonces and receipts. Existing code alone is insufficient.         |
| Pending or failed proposal                                    | Resolve it with the signers. Never resubmit pending work from a fresh plan. A failed journal prevents registry promotion.                                                                                                              |
| All proposals executed, but final verification is not aligned | Read the remainder even on a nonzero exit. Check for newly available data, unsupported changes or errors. For approved work, use `--apply --plan` with the exact new remainder JSON path, execute in the Safe and resume the same run. |
| Empty remainder                                               | Confirm zero errors, candidates and pending operations. Run a fresh plan to confirm that managed state stays aligned. Review and commit verified registry changes.                                                                     |

After all Safe operations and journals have executed, resume verifies creation transactions, canonical receipts, runtime code and active implementation references. It saves verified UUPS and beacon layouts and replans without candidate hints. If infrastructure aligns, it promotes **only library and Players delegate addresses**. Proxy and beacon addresses stay fixed. Data differences can remain after promotion.

Commit the new layout files with the registry after verification. The next upgrade needs them. Keep `registry-promotion-*.json` with the original plans and journals for replay. Never copy candidate addresses by hand.

## Fresh deployments and legacy commands

The [fresh deployment wrapper](../scripts/deploy-foundry.sh) broadcasts eight phases: libraries, three contract groups, wiring and three seed phases. It generates linked bytecode and calldata from [repository data](../scripts/prepareForgeDeployData.ts), then [checks the deployment](../scripts/VerifyDeployment.s.sol). Use the [local smoke test](../scripts/deploy-local-smoke.sh) for a blank chain.

For a new network installation, export `RPC_URL`, `PRIVATE_KEY` and the dependency addresses listed at the top of the wrapper. Set `IS_BETA=true` for beta settings. Use `ADD_TEST_DATA=true` only on a beta test chain with `ALICE_PRIVATE_KEY` and RPC time controls. Save `.deployments/deployment.json` before another run. The deployer owns the fresh installation. The wrapper does not transfer it to the Safe, create a tracked registry or resume a partial installation.

Keep minting, player resets, new proxies, stock allocation and settings outside the managed scopes separate. Legacy commands that use `contractAddresses.ts` select `DEPLOYMENT_ID` and need `forge build` for Foundry ABIs. Historical Hardhat deployments, upgrades and explorer verification require the matching source, artifacts, build info and OpenZeppelin manifest. Restore `cache/validations.json` and `typechain-types/` from that build where required. Do not replay release scripts to reconcile existing data.
