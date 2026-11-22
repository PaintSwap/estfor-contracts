# Retire world and passive actions

Retirement prevents new player actions without deleting definitions. Do not delete or reuse an ID that queued work can still reference. Mark the canonical definition `isAvailable: false` to request retirement through reconciliation. If the canonical entry is absent, the adapter reports an available on-chain definition as a blocked removal; absence alone does not authorize retirement. An already-disabled definition can remain in storage without causing another removal. An owner can also retire a known ID directly through the availability setter.

The world and passive setters change only availability. If a canonical retirement also differs from live data in other fields, the adapter preserves those live fields. It blocks other changes to existing world action, world choice, and passive action definitions because it cannot verify that they are unused. To enable a retired definition again, the canonical values must match the retained definition apart from availability. Use a new ID for a replacement definition and retire the old ID separately.

## Why definitions must remain

- **World actions:** `PlayersImplQueueActions.checkAddToQueue` checks availability for new entries. `PlayersImplProcessActions.processActions` and `PlayersImplRewards.pendingQueuedActionStateImpl` reread the current definitions to calculate XP, consumption, and drops. `PlayersImplRewards._claimableRandomRewards` also reads the live reward table, skill, and spawn rate after the action leaves the queue. Waiting for the maximum queue length does not establish that players claimed their deferred rolls.
- **World action choices:** New queues also check choice availability. Existing queues still use the stored choice for XP, inputs, and outputs. The legacy `removeActionChoices` call deletes that data. The adapter never calls it. `Raids._fightRaid` reads live world action and shared combat choice definitions without checking these availability flags. Retirement does not remove an action or choice from a raid pool or from an already spawned raid.
- **Passive actions:** `PassiveActions.startAction` checks availability before burning inputs. `finishedInfo` and `pendingPassiveActionState` read the live duration, skip chance, random-reward flag, and reward table until the player claims. A finished but unclaimed action still needs its definition. The bridge-only import method bypasses availability so it can restore existing progress; the current bridge does not call it.

The Estfor subgraph currently refreshes availability from full edit events. It must also handle `SetActionAvailability`
and `SetActionChoiceAvailability` before indexed availability can reflect these setters. The contracts enforce retirement
even if a client uses stale indexed data.

None of these contracts lets the adapter prove that an ID has no remaining references. A future hard-delete workflow needs a way to preserve or enumerate existing references, including deferred rewards and unclaimed passive actions. A quest or raid rotation can also require separate changes before players lose access to an action.

## Choice reads

Read `getActionChoiceStates` at a pinned block after the `WorldActions` upgrade. Each call reads at most 1,024 IDs and returns configured IDs and their state together, including disabled choices. Reconciliation reads 64 pages for each of the nine canonical parents, including combat parent `0`. It makes 576 calls with no follow-up per-choice calls. It can discover stale IDs anywhere in those parents' `uint16` keyspaces. It does not scan other parents. The existing per-ID getters remain available; a failed page must not be treated as empty.
