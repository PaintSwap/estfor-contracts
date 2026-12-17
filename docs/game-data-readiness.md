# Manage game data

Edit the definitions in [scripts/data](../scripts/data), then [plan, review, apply and resume](deployment-reconciliation.md). Sync compares configuration at one block. It does not replay seed or release scripts. The [adapter registry](../scripts/gameDataReconciliation.ts) selects 27 default domains, plus three release domains on beta. The [Shop catalog](../scripts/shopReconciliation.ts) has its own planner and limits.

## Read the scope before the change count

- `available` means the reader compared the stated scope. An empty diff says nothing about keys outside it. A difference can still be blocked if the adapter has no supported write.
- `deferred` means infrastructure work prevented the comparison. Resume after Safe execution. `unreadable` means a read failed and blocks apply. Neither means the contract is empty.
- For indexed domains, `incomplete` permits desired-key additions and updates but blocks stale-key removal. `legacy-attested` relies on the owner's assertion about historical keys. Sync never makes that assertion. Check the scope and notes even when discovery is `complete`.

Sync excludes player progress, queues, balances, supply, minted pets, orders, consumed stock, claims, usage counters and pending randomness. It does not generally manage fees, cooldowns or feature flags. **Check in-flight gameplay before Safe execution.** A pending request or battle can use the new configuration at settlement.

## What sync can change

The tables use sync domain names. [Indexed readers](../scripts/gameDataAdapters.ts) replace some of the narrower diagnostic readers. Supported removals and destructive replacements require `--allow-removals` and must fit the [plan limits](deployment-reconciliation.md#change-limits-before-review).

### Catalog, quests and actions

| Domain                             | Scope and write rules                                                                                                                                                                                                                                                                                     |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shop catalog                       | All 65,536 token IDs. Add, edit or remove buyable prices and set or clear unsellable flags. Preserve allocation and checkpoint state.                                                                                                                                                                     |
| `items`                            | All `uint16` definitions and raw token URIs. Add or replace, including clearing healing and boosts. Preserve supply and first-mint timestamps. Block removal. Equipment positions can change to or from `NONE`, or between `RIGHT_HAND` and `BOTH_HANDS`. Sync never inserts an intermediate `NONE` edit. |
| `quests`                           | Active `uint16` definitions. Add or edit all three requirement slots, including zeros. Removal hides the slots until a new add overwrites them. Existing full-mode status is fixed.                                                                                                                       |
| `cosmetics`                        | Set or remove `uint16` definitions without changing equipped cosmetics.                                                                                                                                                                                                                                   |
| `world-actions`, `passive-actions` | All `uint16` definitions, including disabled entries and rewards. Add or change availability only.                                                                                                                                                                                                        |
| `world-action-choices`             | Same write rules. Read all `uint16` choices under nine canonical parents, including shared combat parent `0`. Other parents are outside scope.                                                                                                                                                            |
| `instant-actions`                  | Available definitions under `FORGING_COMBINE` and `GENERIC`. Add, edit or remove.                                                                                                                                                                                                                         |
| `instant-vrf-actions`              | Add or edit definitions and active strategy data. Block removal. Check strategy wiring without repairing it. Orphaned strategy data is outside scope.                                                                                                                                                     |

To retire a world action, choice or passive action, keep its ID and set `isAvailable: false`. [Retirement](../scripts/gameDataActions.ts) preserves the stored definition even if other fields differ. Omitting an available entry blocks the plan. Re-enabling requires matching retained fields. Use a new ID for a different definition.

Queued actions, deferred random rewards and unclaimed passive actions still read the old definitions. Waiting for the queue to expire is insufficient. Check quest dependencies and raid pools separately: raids can use retired combat definitions. Confirm that indexers handle `SetActionAvailability` and `SetActionChoiceAvailability`.

### Players, clans and markets

| Domain                                                                                              | Scope and write rules                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `avatars`                                                                                           | Set definitions for known and indexed IDs. Do not clear an avatar.                                                                                                                                                            |
| `daily-rewards`, `weekly-rewards`                                                                   | Compare repository and indexed tiers. Replace pools with non-empty lists only.                                                                                                                                                |
| `xp-threshold-rewards`, `full-attire-bonuses`                                                       | Manage the fixed XP thresholds and on-chain skills. Empty a reward list or explicitly clear a bonus to remove it.                                                                                                             |
| `base-pets`                                                                                         | Compare repository and indexed IDs. Add or edit templates. Keep the enhancement skill pair. No removal.                                                                                                                       |
| `orderbook-token-constraints:orderbookV2`                                                           | Compare listed and tracked token IDs on the active order book. A tick stays fixed even after removal. Removal requires complete discovery and empty bid and ask books.                                                        |
| `clan-tiers`                                                                                        | Add, edit, reactivate or deactivate profile-specific tiers. Deactivation preserves existing clan settings.                                                                                                                    |
| `territories`, `territory-minimum-mmrs`                                                             | Update emission shares and the total, append contiguous IDs, then set minimum MMRs. Preserve occupancy, accruals and claim times. No deletion or recreation of removed IDs.                                                   |
| `base-raids`                                                                                        | With an explicit spawn pool, compare tracked and scanned templates, activity and pool order. Wait for pending spawns before pool replacement. Deactivation requires complete discovery. Otherwise use the prefix rules below. |
| `raid-combat-actions`, `territory-battle-skills`, `pvp-battle-skills`, `locked-vault-battle-skills` | Replace ordered pools. PVP includes the comparison count. Dropping entries counts as destructive.                                                                                                                             |

New PetNFT deployments index every template. Upgraded proxies start with `incomplete` discovery. Adds and edits populate the index. Sync also reads every repository ID, but it cannot detect an unindexed historical ID missing from the repository. For complete historical coverage, independently verify the inventory, register existing IDs with `registerLegacyBasePetIds`, then have the owner call `attestLegacyDiscovery` with the evidence hash. Sync does neither step. The range getter `getBasePetIds` remains available for an independent audit.

Without an explicit spawn pool, [base raids](../scripts/gameDataClan.ts) use a non-empty contiguous prefix starting at ID 1. Shortening it requests one tail removal. `retireBaseRaids` checks the current maximum and preserves the stored templates. Reactivation requires an exact match. Editing an active template can change loot for spawned raids.

### Administration and releases

| Domain                                                | Scope and write rules                                                                                                                                                                   |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `session-subsidy-limits`, `session-subsidy-selectors` | Use registry targets and [group limits](../scripts/data/groupSubsidyLimits.ts). Beta multiplies limits by ten. Include indexed selectors. Unlisted group limits remain unmanaged.       |
| `activity-point-calculations`                         | Set [listed activity types](../scripts/data/activityPointsCalculations.ts) only. Exclude boosts and checkpoints.                                                                        |
| `black-market-collections`                            | Collection 1 only. Set an unset currency or add missing items as inactive. Block currency changes and item edits that reset stock. Ignore activation, current stock and unlisted items. |
| `promotions`, `global-events`                         | Add missing manifest IDs only. Do not edit records that may have claims or contributions.                                                                                               |
| `shop-supporter-packs`                                | Reprice, disable or re-enable an existing offer. No creation, stock allocation or replenishment.                                                                                        |

The [beta manifest](../scripts/data/sonicBetaReleases.ts) selects promotion 6, event 1 and pack 1. It does not apply to live. To opt in, register one `ManagedAdminManifest` in `managedAdminManifests` with the exact deployment ID and profile. Omitted sections and IDs stay unmanaged. Use Unix seconds and check promotion IDs against the deployed enum. Recheck timing and unused IDs before execution: `addGlobalEvents` can overwrite an entry created after review.

For a pack, check the payment token. `offeredPrice: 1n` means one base unit and `0n` disables purchases. The [offer adapter](../scripts/gameDataAdmin.ts) checks the contents, quantities, start time and BRUSH reward. The setter checks a configuration hash that excludes remaining inventory. Pending purchases do not specify an expected price. Never replay the full-record setter to change an offer.

## Inspect selected domains

Use the [diagnostic](../scripts/gameDataDiff.ts) for a read-only comparison without a signer. Export `RPC_URL` explicitly and set `BLOCK` to a block served by that RPC. To inspect upgraded contracts on a separate fork, use the fork RPC and its **post-upgrade** block. The sync simulation closes its temporary fork.

```sh
forge build
pnpm deployment:game-data-diff --deployment sonic-beta \
  --domains avatars,clan-tiers,promotions,global-events,supporter-packs \
  --block "$BLOCK" --output "runs/sonic-beta/diagnostic-$BLOCK"
```

Use a new output directory each time. Check `summary.json`: `complete` means all requested reads finished, `partial` means at least one failed, and `invalidated` means discard the results. A missing summary indicates an unfinished run. Without a matching manifest, `observed-only` reports promotions 1–11, event 1 or pack 1 without asserting alignment.

The diagnostic cannot produce an apply plan. It skips the Shop catalog and uses narrower scopes: known avatars, `daily-and-weekly-rewards`, repository pet pages, `orderbook-token-constraints` for listed IDs on `orderbookV2`, and `session-subsidy-limits` including listed selectors. It omits tier activity and uses the raid prefix. A complete report does not replace sync.

Both commands use the [RPC limit](deployment-reconciliation.md#select-the-target). If you point the diagnostic at a separate Anvil fork, the limit covers calls to that fork only. Configure its upstream limit separately.
