# Runner startup control during a rollout

The rollout needs to start the updated runner and check its first tick while job starts and resumes remain paused. The same runner must be able to finish image rebuilds the owner approved for the update. This design adds a shared admission decision so every host observes the same hold, even after a process restart.

## Entry points to control

| Path | Side effects to stop while held |
| --- | --- |
| Startup reconcile, daemon and `--once` | Claims, resumes, launches, and verification triggered by the first tick |
| Periodic tick and base-image completion callback | Claims, answer resumes, queued launches, and PR verification |
| Realtime and polling intent discovery | Claim, answer, retry, change request, pairing, onboarding, and other intents that can start work |
| Onboarding timer and push or rebuild intents | Agent starts, broad build selection, and lazy rebuilds that lack a rollout approval |

The first three paths converge in [runner/index.ts](../../runner/index.ts). Keep intent admission ahead of leasing and apply it again when a queued callback executes. A deferred intent keeps its original ID, attempts, result, and retry time. Prevent `decideMerges` from launching [background verification](../../runner/verify.ts) while held. Scope image operations at their entry to [onboarding](../../runner/onboarding.ts). Calling the normal onboarding pass during the hold would admit agents and unrelated builds.

## Admission and lifecycle

Store one rollout record in the registry. It contains a unique attempt ID, phase, intended upgrade, and rebuild approvals. Serialize admission and phase changes on the same record. Each start or resume acquires a durable permit before it can change a job or call a provider. Carry the permit through asynchronous execution and result recording. Persist a unique correlation key with the permit before the provider call. Pass it as provider metadata or an idempotency key that survives acceptance and supports a lookup. If the runner restarts before saving the returned run ID, find the operation by that key and reconcile its outcome. If a provider cannot prove an ambiguous call finished or never started, keep the permit open for operator reconciliation. Recheck an approval at admission using the attempt ID, repository, build input commit, and designated runner revision. An approval for a base-image rebuild is separate from a repository rebuild approval. Claim each approval once and preserve the recorded run identity for recovery. Record the terminal outcome separately from settling the permit. Use the successful result only if it belongs to the approval for this attempt, the pinned input commit, and the target runner revision. A failed required rebuild leaves the rollout held. A retry needs a fresh approval ID for the same intended build, with the failed outcome retained in the record. Advance after a verified success or an explicitly allowed degraded state. Avoid using repo name alone as permission for whichever rebuild happens to be next in the queue.

1. In normal operation, admit jobs through the same entry points as today. Implement and deploy the admission check on every runner before using it for the reviewer-detection rollout. Old binaries do not obey the hold. Include manual starts, scheduled starts, and installed services in the fleet check.
2. During drain, keep processing work the operator has inventoried under the branch holds. At the final drain, close ordinary admission and wait for already-issued permits and their effects to settle. Make the phase change atomic with respect to issuing a permit. A stalled or crashed permit needs reconciliation with its actual external run before it can be cleared. A lease timeout alone cannot certify that the operation stopped.
3. Once ordinary permits are settled, stop the fleet and perform the update. During guarded startup, allow heartbeat and inventory, read-only health checks, and only the rebuilds approved for this attempt and revision. Route rebuilds through a build-only path with the verified inputs. Keep ordinary intents open. Avoid scheduling side effects based on a stale allow decision cached before the hold.
4. Read the hold before any work on each boot. Report the effective attempt, phase, and runner SHA in startup diagnostics so the operator can verify the hold on every host. If the registry cannot be read or the state is invalid, prevent work admission until it can be verified. A restart keeps the existing attempt and approvals.
5. When the operator has checked the target SHA, ingested events, completed rebuilds, and reconciled pending work, release the hold. For reviewed replay that must wake a job before normal intake resumes, admit only the recorded original intent IDs under the merge and intake holds. Wait for required replay outcomes, or record a verified deferral under the rollout procedure, before releasing general admission. An empty permit list alone does not show that a selected delivery ran. Recheck late arrivals and deferred work before release. Do not use a watcher or a startup tick as authority to release the hold.

Keep the PR and deployment protections in the rollout procedure. They protect other writers and destinations, while runner admission governs the work this process can start.

## Verify the design

Run `node --test docs/design/runner-rollout-hold.test.mjs`. The model exercises both orderings of closing admission and admitting a job, held startup across two hosts, intent deferral, replay by original ID, revision-bound rebuilds, a crashed permit with a provider-side correlation key, failed rebuilds, and attempted release before the selected review finishes. The source inventory above identifies where this policy must be applied. The model does not run the daemon or mutate a registry.

Before adopting the mechanism, integration verification must drive the real runner against local Postgres. Exercise both startup modes, a pending-intent snapshot and polling tick, background verification, and image rebuild completion. Assert that ordinary work never reaches its provider during the hold and that a deferred intent has the same row before and after a blocked attempt. Race two runners and the hold transition, crash an admitted operation, and verify that no subsequent phase declares the fleet idle until its effect has been reconciled. Restart against the same hold with both a valid and an unavailable registry. Finally, prove that an approved rebuild completes at its pinned inputs and that release processes the original deferred intent once.

The reviewer-detection rollout still needs the implemented and verified admission control. This PR records the design and its model.
