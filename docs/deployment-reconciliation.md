# Deployment reconciliation

Use one command to inspect and manage an existing deployment:

```text
pnpm deployment:sync --deployment <deployment-id>
```

The package command runs the `deployment:sync` Hardhat task. It loads `.env` before reading the deployment registry or RPC settings. Use `--deployment`, not `--network`, to select a target. Hardhat does not compile the contracts or run Solidity tests.

## Retired and retained scripts

Edit the desired data, then plan, review, apply, and resume. A removed command is not an alias for an immediate transaction.

| Retired Hardhat scripts (names without `.ts`)                                                                                                                       | Replacement                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `deployUpgrade`, `deployImpls`, `deployBankBeaconUpgrade`, `integratePaintswapVRF` (package command `upgradeVRF`)                                                   | Reconcile implementation and library drift, Players delegates, the Bank beacon, and declared reinitializers from the deployment registry.                       |
| `addActions`, `addActionChoices`, `addInstantActions`, `editInstantActions`, `removeInstantActions`, `addInstantVRFActions`, `editInstantVRFActions`                | Change the managed action tables. The adapters do not implement arbitrary definition rewrites or hard removals.                                                 |
| `addItems`, `editItems`, `addCosmetics`, `addQuests`, `editQuests`, `removeQuests`, `addBasePets`, `editBasePets`                                                   | Change the corresponding canonical definitions. Review a plan with `--allow-removals` for a supported removal.                                                  |
| `addShopItems`, `editShopItems`, `removeShopItem`, `addUnsellableShopItems`                                                                                         | Change the Shop buyable catalog or unsellable flags. Shop has separate removal and price-change limits.                                                         |
| `setAvatars`, `setDailyRewards`, `addXPThresholdRewards`, `editXPThresholdRewards`, `editClanTiers`, `addTerritories`, `editTerritories`, `setTerritoryMinimumMMRs` | Change the avatar, reward, clan tier, or territory tables.                                                                                                      |
| `setGameSubsidyLimits`, `addActivityPointsCalculations`, `addPromotion`                                                                                             | Change the managed subsidy rules, activity calculations, or deployment-specific [release manifest](./game-data-admin.md). Only missing promotions can be added. |

Keep using separate operations for jobs that reconciliation cannot perform. Examples include minting, player-state resets, full action-definition edits, Shop flag resets, and one-time feature deployments that create proxies or allocate stock. See [game-data readiness](./game-data-readiness.md) for each adapter’s limits.

The remaining legacy package commands use `hardhat.legacy.config.ts` and skip compilation. For operations that only call deployed contracts, run `forge build` first. These commands read Foundry ABIs and do not need a Hardhat build. To update a tracked ABI after a contract change, use `forge inspect <source>:<contract> abi --json` and review the change under `data/abi`.

Historical deployments and upgrades (`deploy`, `deployAccountAbstraction`, `deployBlackMarketTrader`, `deployPetNFTReroll`, `deployWinter26Release`, `overhaulUpgrade`, and `impersonate`) still require the original Hardhat build. Restore `artifacts/` (including debug files and build-info), `cache/validations.json`, and `typechain-types/` from the same trusted build. Use the matching OpenZeppelin network manifest. Explorer verification of Hardhat deployments requires the matching source revision and artifacts. Do not substitute Foundry bytecode for a historical build. The repository-wide `pnpm typecheck` also checks the legacy scripts and needs their generated types; reconciliation itself does not.

## Modes

| Mode                    | Purpose                                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No mode option          | Refresh tracked chain state, create a plan, and simulate it. This mode does not send transactions.                                                        |
| `--apply --plan <path>` | Validate a reviewed plan, deploy required code, and submit Safe proposals.                                                                                |
| `--resume <run-id>`     | Read journals, verify completed infrastructure, promote eligible registry addresses, write a remainder plan, and report whether managed state is aligned. |

## Game-data workflow

1. Plan and review `plan.md`, the hashed `plan.json`, and the simulated Safe calls. The plan covers [28 default game-data adapters and the separate Shop catalog](./game-data-readiness.md). On `sonic-beta` it also compares promotion `6`, global event `1`, and supporter pack `1` against the [beta release manifest](../scripts/data/sonicBetaReleases.ts). Other deployments need their own [release manifest](./game-data-admin.md) to manage release records.
2. Apply the reviewed plan with `--apply --plan <path>`. Apply rebuilds and simulates against current chain state before submitting proposals. A failed game-data read or unsupported change blocks apply.
3. Review, approve, and execute the proposals in the Safe. Simulation does not reserve state or check all in-flight player work. Recheck affected live state and pending work before approval and execution. If the calls are stale, coordinate with Safe signers to ensure the old proposal cannot execute before proceeding with a replacement. Replanning or editing repository data does not cancel a proposal.
4. Run `--resume <run-id>` after execution. It rebuilds from current chain state, tracks pending proposals, and writes a remainder plan when work remains. Review and apply the remainder JSON, then execute and resume again. Do not resubmit pending operations from a fresh plan.

The planner handles infrastructure first. While upgrade candidates, upgrade operations, or upgrade blockers remain, it defers all game-data adapters, including opted-in release adapters. Deferred domains have not been checked. After the infrastructure proposals execute, resume can verify and promote eligible addresses, then surface the game-data work in the remainder. The Shop catalog still uses its own read path: it defers its read when the plan upgrades a Shop implementation that lacks `getShopItemStates`. Otherwise it can plan catalog changes in the same phase, with a dependency on the Shop upgrade when one is planned.

Shop reads all 65,536 token IDs at one observation block to discover stale entries, not just IDs in the desired catalog. The reader issues eight 1,024-ID pages at a time and keeps the results in ID order. On a cold remote-state Anvil fork, each previously unseen ID can still require two upstream `eth_getStorageAt` calls. Batching the getter calls does not batch these storage misses. Use a state-local archive RPC for ordinary pinned planning when the deployed getter is available. Post-upgrade and post-write verification must read the changed fork, not the original chain.

### Inspect selected domains on an upgraded fork

Set `RPC_URL` to the fork that executed the upgrades, not its upstream RPC. Use the local block number after execution. No signer is needed. For example, with `POST_UPGRADE_BLOCK` set to that number and a new output directory:

```sh
pnpm deployment:game-data-diff --deployment sonic-beta \
  --domains avatars,clan-tiers,promotions,global-events,supporter-packs \
  --block "$POST_UPGRADE_BLOCK" --output runs/beta-five-domains
```

The diagnostic writes one JSON file per selected domain. It checks the pinned block hash after each read. Check `summary.json` for `complete` before relying on the whole run. `partial` means a domain could not be read or compared. A missing summary means the run did not finish. Discard results from an `invalidated` run. Use a new directory when retrying.

`available` compares the adapter's scoped records against repository intent. Without a matching release manifest, `observed-only` lists current configurations and makes no claim about alignment. The fallback checks promotion IDs 1–11, repo-known global event ID 1, and repo-known supporter pack ID 1; it does not discover other event or pack IDs. The diagnostic does not scan the Shop catalog, simulate writes, or produce an applyable plan.

### Limits and plan versions

The game-data defaults are `--max-game-data-changes 100` and `--max-game-data-removals 10`. Use space-separated CLI values. These limits count scoped record differences, including blocked differences, not Safe batches. Shop has separate change, removal, and aggregate price-change limits. Use `--allow-removals` to permit supported removals in either planner; it does not bypass adapter restrictions. Apply and resume use the reviewed limits, so generate and review a new plan if you need to change them.

Current plans use schema 6. The game-data format differs from earlier plans. Finish in-flight runs with the checkout that produced the plan. Preserve its review files and journals. Generate a new plan from current chain state. Do not edit the schema number.

Game-data changes are included in the source-data hash, Safe calls and fork postcondition checks.
The report lists each domain's read status, discovery completeness, policy and changes.
See [game-data readiness](./game-data-readiness.md) for coverage and remaining limits.

- `--max-game-data-changes <count>` defaults to 100 grouped resources.
- `--max-game-data-removals <count>` defaults to 10 removals or destructive replacement calls.
- `--allow-removals` also gates deactivation and destructive replacement.
- Incomplete discovery permits desired-key additions/updates, but blocks known stale-key removals.
- An owner-attested legacy index is disclosed as an assertion, not a proof. Sync never creates an attestation.
- When reads need a planned upgrade, the domain is deferred. Execute the upgrade, then replan for data changes.
- A remainder plan does not verify keys whose calls are still pending in the Safe.

An empty additive plan does not prove that unknown historical keys match the source data.
Edits to settlement-time configuration can affect pending gameplay. Review these changes before proposing them.

## Environment

| Variable                 | Use                                                                                                                                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `RPC_URL` or `SONIC_RPC` | Read chain state and create the simulation fork.                                                                                              |
| `PROPOSER_PRIVATE_KEY`   | Derive candidate addresses, deploy code, and sign Safe proposals. A read-only plan needs this key only when it contains an upgrade candidate. |
| `SAFE_API_KEY`           | Submit or read Safe proposals during apply and resume modes.                                                                                  |

Do not put secrets in a plan or a tracked deployment file.

## Sonic Brio code-size limit

For Sonic (chain ID 146), reconciliation automatically passes `--code-size-limit 49152` to Forge when apply deploys candidate code and to the shared Anvil fork configuration used for simulation. This is the Brio runtime limit. No code-size environment override or extra command-line option is required.

## Proposer funding and gas estimates

The pinned-fork simulation records gas units for candidate deployments. It records `estimatedGas` for each undeployed candidate and `0` for a candidate address that already has code and will be reused. `plan.json` and `plan.md` include these gas-unit estimates. The plan also reports Safe target-call gas for review, but that gas is not part of proposer deployment funding.

When candidate deployments remain, default plan mode reports the proposer balance, using the lower of its `latest` and `pending` balances; the current fee cap and priority fee, or legacy gas price; raw and 130%-buffered deployment gas; the required native balance; and any shortfall. On chain 146, the native token is `S`. A shortfall prints a warning, but read-only plan generation still completes. If there are no candidate deployments, reconciliation requires no proposer funding and does not read fee data or proposer balance.

Apply rebuilds the simulation from current chain state and filters out candidate addresses that are already deployed. Before any candidate deployment or Safe proposal, it obtains a new fee quote and the lower `latest`/`pending` proposer balance. It stops before sending anything if an undeployed candidate has no valid gas estimate, fee data is missing or invalid, or the balance is below the required amount. Forge receives `--gas-estimate-multiplier 130` and the same fee cap and priority fee as the preflight quote; it uses legacy pricing when EIP-1559 data is unavailable.

The funding quote is conservative but does not guarantee actual fees or later chain state. Do not use the proposer for other transactions concurrently or between planning and apply. Safe proposal submission is off-chain and does not charge the proposer; the funding check excludes Safe execution gas and overhead.

Live fee and balance reads are not hashed into the immutable review plan. Apply gets fresh candidate gas estimates from its current-state simulation.

## Replacing linked libraries

A library address is embedded in the bytecode of every implementation that uses it. When a library differs from the desired
artifact, planning automatically assigns its future CREATE address from the proposer nonce, compiles dependent candidates
with that address, and records the complete deployment order in the plan. The operator does not declare candidate addresses
in the deployment registry.

Keep `PROPOSER_PRIVATE_KEY` set to the account that will deploy the reviewed candidates. Do not use this account for other
transactions between planning and apply because each transaction changes its nonce and predicted addresses. If its nonce
changes, discard the old plan and generate a new one.

Apply deploys libraries first, then standalone Players delegates and upgradeable implementations. It submits the generated
`Players.setImpls(...)`, UUPS, and beacon calls to the Safe only after every candidate deployment is verified. Do not
manually copy candidate addresses or promote them before Safe execution.

After all run Safe operations are executed (all Safe proposal journals report `executed`), `--resume <run-id>` verifies each
candidate journal's reviewed transaction, successful receipt for the expected candidate, canonical receipt block, and
matching deployed runtime. It also verifies the active UUPS or beacon implementation and Players delegate at the pinned
current block. Resume then builds an independent current plan from a proposed registry with verified library and Players
delegate addresses and no reusable candidate hints. It requires infrastructure alignment before persisting the registry.
Only library and Players delegate addresses are promoted; proxy and beacon addresses are never used as registry
replacements. Shop and other game-data differences can remain after registry promotion. Review the remainder before proceeding.

## Bank and Bridge identity

`BankFactory` embeds the creation code for its child `BeaconProxy`. Because it uses `CREATE2`, even the child's compiler metadata affects the address of a future bank. Reconciliation uses the canonical `BankFactory` artifact, which has no library links, for review, simulation, broadcast, and verification. Do not reuse a plan or candidate journal produced with a different creation hash. Existing clan banks keep their addresses; look them up with `getBankAddress(clanId)`. Off-chain predictions for new banks must use the child creation code from the active factory build.

For Sonic live and beta, the declared LayerZero endpoint is `0x6F475642a6e85809B1c36Fa62763669b1b48DD5B`. Inventory and candidate verification compare every compiler-identified `endpoint` and UUPS `__self` immutable against the declared endpoint and the actual implementation address, respectively. An unrecognized immutable layout blocks planning. A Bridge upgrade also checks the current proxy endpoint at the observation block. A mismatch blocks the upgrade instead of silently migrating the endpoint.

## Reinitializers

For a UUPS contract with a reinitializer, the contract's `reinitializer` object separates observed state from desired intent:

- `onchainVersion` is the OpenZeppelin initialized version read from the proxy.
- `targetVersion` and `callData` are the reviewed reinitializer intent for the next implementation upgrade.

Before it builds or rebuilds a plan, reconciliation uses Foundry `cast` commands to read the latest initialized-version
storage and update `onchainVersion` in the tracked deployment file. An upgrade includes `callData` only when
`onchainVersion` is lower than `targetVersion`. Equal or higher on-chain versions omit the calldata and do not block
reconciliation. This makes a rerun refresh stale registry state without associating old calldata with a newer on-chain
version. When `--block` or a reviewed plan selects a historical block, reconciliation uses a separate non-writing observation
for that plan; historical data never overwrites the latest tracked state.

Promotion uses the refreshed registry intent. It refuses to overwrite unrelated registry edits or changed observed
reinitializer versions, changes only the eligible address fields, and preserves the rest of the registry.

## Main files

| File                                 | Purpose                                                                         |
| ------------------------------------ | ------------------------------------------------------------------------------- |
| `deploymentSync.ts`                  | Own the command workflow and mode selection.                                    |
| `deploymentRegistry.ts`              | Load, refresh, and validate tracked deployment state.                           |
| `deploymentInventory.ts`             | Read chain state and create the deployment plan.                                |
| `deploymentArtifacts.ts`             | Compare deployed bytecode with Foundry artifacts.                               |
| `deploymentSimulation.ts`            | Execute the complete plan on a pinned Anvil fork.                               |
| `deploymentWiring.ts`                | Check required contract links and roles.                                        |
| `shopReconciliation.ts`              | Compare and encode the Shop catalog.                                            |
| `gameDataReconciliation.ts`          | Register game-data scopes, compare records, and verify simulated writes.        |
| `upgradeReconciliation.ts`           | Validate and prepare implementation and library candidates.                     |
| `safeReconciliation.ts`              | Build, submit, and inspect Safe proposal batches.                               |
| `deploymentPromotion.ts`             | Verify and atomically persist library and Players delegate registry promotions. |
| `reconciliation.ts`                  | Define the shared operation and limit types.                                    |
| `ReconciliationCodeDeployment.s.sol` | Deploy validated candidate code through Foundry.                                |

The `deploy-foundry.sh` and `DeployGame.s.sol` files create a new deployment. They are not modes of existing-deployment reconciliation.

## Outputs

Plan mode writes review files under `runs/<deployment-id>/<run-id>/`:

- `plan.json` is the hashed machine-readable plan.
- `plan.md` is the review summary.
- `safe-transaction-builder-*.json` contains Safe calls.

Apply validates `plan.json` and checks that its derived Markdown and Transaction Builder files are unchanged. It does not
rewrite the review files. Apply and resume add only durable execution evidence to the same run directory:

- `candidate-<contractName>.json` journals bind each candidate deployment to the reviewed plan before submission;
- `safe-proposal-<plan-hash>-<batch>.json` journals bind each Safe proposal to its reviewed batch and execution status;
- `registry-promotion-<afterIntentHash>.json` is written by finalizing resume before the registry swap and records the
  original registry snapshot, address edits, and observation block;
- candidate Forge logs retain command diagnostics.

Foundry still creates its own broadcast record while it sends a candidate, but reconciliation places that duplicate data in
a temporary system directory and removes it after the command. The journal is the durable transaction record; the append-only
Forge log is retained for diagnostics.

Resume updates the journals and writes immutable `remainder-plan-<hash>.json`, `remainder-plan-<hash>.md`, and derived Safe
Transaction Builder files from current chain state. The hash suffix preserves each reviewed remainder when the run needs
more than one apply/resume cycle.

When all run Safe operations are executed and all Safe proposal journals report `executed`, resume verifies every reviewed
candidate journal. It checks the successful creation receipt and canonical receipt block, the expected deployed runtime, and
the active UUPS or beacon implementation or Players delegate at the pinned current block. It then builds an independent
current plan using a proposed registry with the verified library and Players delegate addresses and no reusable candidate
hints. Resume persists registry changes only when infrastructure is aligned. It writes
`registry-promotion-<afterIntentHash>.json` before atomically swapping the eligible addresses in
`deployments/<chain-id>/<deployment-id>.json`. The journal records the original registry snapshot and address edits. Keep
it with the run: repeated resume is idempotent, and historical reviewed plans can replay the journal without modifying the
original review artifacts. Proxy and beacon addresses are never promoted. A fresh plan after verified resume reads the
promoted addresses and does not redeploy unchanged libraries.

When all reviewed proposals have executed, resume reports a final nonalignment error if managed changes, pending
operations, candidates, or errors remain. This includes Shop and game-data differences. Review the written remainder even
when resume exits with this error. An empty, error-free remainder with no pending operations or candidates is the final
verification record for the managed scopes. No duplicate final plan is written.

Candidate journals record the block before each Foundry broadcast. If apply is interrupted after broadcast, the next run
uses historical deployer nonces to locate the transaction's block, then verifies its nonce, creation-code hash, receipt, and
deployed address. This logarithmic lookup also identifies failed deployment transactions. Existing code alone is not
accepted as evidence of a reviewed deployment.

Safe journals are bound to their immutable plan and derived batch. Legacy journal filename handling does not make older
plan schemas compatible.

Normal Foundry output stays in `out/` and `cache-foundry/`. Reconciliation keeps its one address-linked candidate build
under `cache-foundry/reconciliation/`; it does not use `.deployments/`, which belongs to fresh deployment workflows.
Old `reconciliation-artifacts/` and `upgrade-preparation/` trees under `.deployments/` are disposable compiler output from
earlier versions of this command. They can be removed when no older reconciliation process is running.

The command can also update `onchainVersion` values in `deployments/<chain-id>/<deployment-id>.json` before writing a plan.

Registry promotion does not bypass Safe execution or verify remaining game-data work.
