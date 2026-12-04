# Administrative game data

[`pnpm deployment:sync`](./deployment-reconciliation.md) uses `scripts/gameDataAdmin.ts` and the indexed subsidy adapters in `scripts/gameDataAdapters.ts`.

- **Session subsidy limits and assignments:** Resolve selector targets from the selected deployment registry. The adapter multiplies the [base daily limits](../scripts/data/groupSubsidyLimits.ts) by ten on beta. Sync checks indexed selectors and blocks stale selector removal if discovery is incomplete. It does not clear unlisted group limits. The read-only diagnostic checks only repository keys.
- **Activity point calculations:** Manage only the activity types in `scripts/data/activityPointsCalculations.ts`. This table is the configuration from the admin script, not the initializer defaults. The adapter does not manage checkpoints, boosts, or unlisted types.
- **Black market:** Manage the accepted currency and listed items for the repository's collection `1`. It can set an unset currency, but it blocks currency changes because pending purchases do not specify the payment item. Item comparison uses price, amount per purchase, and configured stock. It ignores current stock, activation, and item order. The adapter can add missing items as inactive entries. It blocks edits because `editShopItems` resets current stock. It does not infer removals or manage other collections.

## Opt in to release management

The [Sonic beta release manifest](../scripts/data/sonicBetaReleases.ts) manages promotion `6` (`HOLIDAY5`), global event `1`, and supporter pack `1`. The pack's configured offer price is `1` payment-token base unit, not one whole token. These records do not apply to `sonic-live`. Do not replay historical release scripts as desired state.

1. Add one reviewed `ManagedAdminManifest` for the deployment to `managedAdminManifests` in [`scripts/gameDataReconciliation.ts`](../scripts/gameDataReconciliation.ts). Set `deploymentId` and `profile` to the exact registry values. Populate `promotions`, `globalEvents`, and `supporterPacks` only as needed. An omitted or empty section is unmanaged. An unlisted ID is not a removal request.
2. Run `pnpm deployment:sync --deployment <deployment-id>`. The planner selects the matching manifest automatically. There is no CLI flag to enable release writes. For a read-only inventory before declaring intent, use the [scoped diagnostic](./deployment-reconciliation.md#inspect-selected-domains-on-an-upgraded-fork). If the data reads are deferred, finish the infrastructure work and review the remainder from `--resume`.
3. Review the scoped changes and simulated Safe calls. Apply the reviewed plan, verify the calls before Safe approval and execution, then resume to verify current state.

For promotions and global events, use new IDs and explicit Unix timestamps in seconds. Verify numeric promotion IDs against the deployed contract's `Promotion` enum; the definitions package can differ. The adapters add missing definitions but block edits to existing ones because players may already have claims or contributions.

Recheck release IDs and timing before approving or executing a pending Safe proposal. `addGlobalEvents` is an upsert. Do not execute a queued add if another release populated the ID after planning. Editing the manifest or generating another plan does not cancel a pending proposal.

## Supporter-pack offers

Supporter-pack reads and writes require an active `Shop` implementation with `getSupporterPackOfferConfig` and `setSupporterPackOffer`, and an ABI with both methods. The central workflow defers the adapter while the upgrade is pending. Before installing the upgrade, run `testShopUpgradeSafe` against the `ShopV3` archive after a clean build, then run the behavioral tests in `test/Shop.t.sol`.

For each known `packId`, set `offeredPrice` in payment-token base units as a `bigint`. Verify the configured payment token before reviewing the price. Use `0n` to disable purchases. Also record the expected `itemTokenIds`, `itemQuantities`, `startTimestamp` (Unix seconds), and `brushToGive` (BRUSH base units as a `bigint`). The adapter blocks changes if these fields differ. Before approving a live offer change, check the execution window: pending purchase calls do not specify an expected price.

`getSupporterPackOfferConfig` excludes `amountRemaining`. `setSupporterPackOffer` requires the reviewed configuration hash and only changes price and the disabled-record marker. Purchases can continue to decrease remaining inventory without invalidating the hash. Repricing, disabling, or re-enabling never replenishes the pack.

Reconciliation cannot create a pack or allocate stock. The legacy `setSupporterPacks` method can overwrite any ID, including clearing its record, so an empty slot cannot prove an ID has never been used. Do not use the legacy full-record setter or replay `deployWinter26Release.ts` for reconciliation.
