# Deployment reconciliation

Use one command to inspect and manage an existing deployment:

```text
pnpm deployment:sync --deployment <deployment-id>
```

The command loads `.env` before it reads configuration.

## Modes

| Mode                    | Purpose                                                                                                                                                   |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| No mode option          | Refresh tracked chain state, create a plan, and simulate it. This mode does not send transactions.                                                        |
| `--apply --plan <path>` | Validate a reviewed plan, deploy required code, and submit Safe proposals.                                                                                |
| `--resume <run-id>`     | Read journals, verify completed infrastructure, promote eligible registry addresses, write a remainder plan, and report whether managed state is aligned. |

Use `--allow-removals` to permit planned removals. Limit options reject plans that contain too many changes or too much value change.

## Game data

Plans use schema version 5. Create a new plan instead of applying or resuming a schema-4 plan.
Game-data changes are included in the source-data hash, Safe calls and fork postcondition checks.
The report lists each domain's read status, discovery completeness, policy and changes.
See [game-data readiness](./game-data-readiness.md#current-implementation-2026-09-26) for coverage and remaining limits.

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

Live fee and balance reads are not hashed into the immutable review plan. An older plan without gas fields can replay unchanged; apply gets fresh candidate gas estimates from its current-state simulation, with no schema bump.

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
replacements. A Shop difference may remain in the remainder plan; resume writes that plan and retains the existing final
nonaligned error when Shop changes are still required.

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
| `shopReconciliation.ts`              | Compare and encode managed Shop data.                                           |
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

A non-empty remainder, pending operation, candidate, or alignment error means the deployment is not aligned; resume reports
that state instead of claiming completion. When all reviewed proposals have executed, an empty remainder plan with no
errors, pending operations, or candidates is the final verification record; a remaining Shop difference therefore keeps the
deployment nonaligned and resume reports the existing final nonaligned error. No duplicate final plan is written.

Candidate journals record the block before each Foundry broadcast. If apply is interrupted after broadcast, the next run
uses historical deployer nonces to locate the transaction's block, then verifies its nonce, creation-code hash, receipt, and
deployed address. This logarithmic lookup also identifies failed deployment transactions. Existing code alone is not
accepted as evidence of a reviewed deployment.

Current Safe journals are bound to their immutable plan and derived batch. For runs created by older versions that overwrote
those plan files, resume accepts the old `safe-proposal-<batch>.json` and `safe-proposal-<plan-hash>-<batch>.json` names. It
checks the filename against the journal and re-derives the Safe transaction hash from the recorded calls and nonce before it
reads execution status.

Normal Foundry output stays in `out/` and `cache-foundry/`. Reconciliation keeps its one address-linked candidate build
under `cache-foundry/reconciliation/`; it does not use `.deployments/`, which belongs to fresh deployment workflows.
Old `reconciliation-artifacts/` and `upgrade-preparation/` trees under `.deployments/` are disposable compiler output from
earlier versions of this command. They can be removed when no older reconciliation process is running.

The command can also update `onchainVersion` values in `deployments/<chain-id>/<deployment-id>.json` before writing a plan.

An apply is not complete until the Safe executes all proposals and resume produces a current remainder plan with no managed
operations, candidates, pending operations, or errors. Registry promotion is part of that verified resume finalization; it
does not bypass Safe execution or make remaining Shop work aligned.
