# Runner admission

One shared row, `runner_admission` (id `factory`), decides whether runners may start work. An operator holds it during a rollout so that no runner claims, launches, resumes, merges, builds or reads a source while the fleet is being replaced, and then lets through only what the rollout approved. Runners keep heartbeating and reporting their inventory while held.

The runner side is `runner/admission.ts`; what the row admits is decided in `lib/runner-admission.ts`; the operator's side is `bun scripts/runner-admission.ts`.

## What the row says

| Phase | Ordinary work | Intents | Builds |
| --- | --- | --- | --- |
| `normal` | runs | every intent runs | run as before |
| `held` | refused | only the `request_changes` intents in the replay plan, only on a runner whose `git rev-parse HEAD` is the hold's `target_sha` | only approved builds, on a runner at the target: the base image by the digest of its pinned inputs, a repo image by repo and 40-character commit |
| denied (row missing, unreadable, or not a valid record) | refused | refused | refused |

Ordinary work is every step that can change jobs or reach a source: the registry, the startup reconcile, each tick (launch, cleanup, labels), onboarding, Slack, write-back, stop delivery and rechecks. Intents are taken from startup, from Realtime and from each tick through one path, so a Realtime notification cannot start work a tick would refuse. A held runner leaves rows it does not admit untouched: no lease, no attempt, no receipt.

Only `request_changes` can be replayed. Its delivery resumes the one job it belongs to. `answer`, `claim` and `retry_job` cannot be replayed, because their handlers resume or launch every waiting job.

An approved build runs alone. A base image that lands does not launch jobs while held. A repo image is built for that repo only and with no agent run; an image built from another commit than the approved one is discarded and the build fails.

## Permits

Each admitted step takes a permit first: a short transaction reads the row `FOR SHARE` and inserts a `runner_admission_permits` row only when the step is admitted. A `hold` therefore waits for permits that are being taken, every permit after it sees the hold, and the permits still open are the admitted steps that have not finished. A permit goes when the step itself settles, not when the runner's queue stops waiting for it. A runner that crashed leaves its permit; `status` marks it `stale` when the machine has since reported from another process.

Each runner writes `runner_admission_observations`: its machine, process, revision, and the attempt and phase it last read. A runner that predates this code writes nothing there.

## Commands

All commands use the database in `.env.local`. Each change runs in one transaction on the locked row and is refused, leaving the row as it was, when the result would not be a valid record.

- `status` shows the row, every runner's observation and its age, the open permits, the onboarding agents and image builds still running in sandboxes, and the state of the replayed intents.
- `hold --attempt <id> --target <sha>` holds the fleet for a rollout to `<sha>`. Holding again with another attempt or target drops every approval.
- `approve-replay --attempt <id> <intent id>[@<delivery id>]...` names the original `request_changes` intents to deliver. Each one must exist, be unhandled and be listed once. A delivery must be the GitHub `pull_request_review` delivery of the review the intent carries. `--none` records that nothing is to be replayed.
- `approve-build --attempt <id> base <inputs digest>` approves a base image; runners log the digest they want as `inputs` when they refuse it. `approve-build --attempt <id> repo <owner/name> <commit>` approves a repo image; a repo takes one approval per hold, and the build checks out that commit.
- `release --attempt <id>` returns to `normal`. It is refused until a replay decision is recorded, every replayed intent is handled, no approved repo build is still running and no permit is open.
- `clear-permit <id>` deletes a permit after you have checked that its step is not running.

## Rolling out under a hold

1. Let the jobs in flight finish first. `rollout.ts` refuses while a machine has a job in `queued` through `verifying`, and a held runner never moves those jobs, so `--wait` would wait out its six hours.
2. `hold --attempt <id> --target <current main>`. The target only matters for approvals, and step 5 sets the real one.
3. Wait for `status` to show no open permits, and for every runner's observation to show the hold. A sandbox run in `sandboxRuns` started before the hold and holds no permit: it keeps running until it ends or times out, and no runner advances it while held. Read the open jobs and intents, decide which `request_changes` deliveries must still go out, and stop every runner.
4. Merge. The runners must stay stopped until Vercel has deployed and migrated.
5. `hold --attempt <id> --target <origin/main after the merge>`. With merge commits, that is the merge commit, not the PR's head. Anything else that lands on `main` moves the target again, and retargeting drops the approvals.
6. Update each runner to the target and start it. It comes up held. `rollout.ts` step 7 passes on a held tick, so watch for the first normal tick after `release`. `rollout.ts` step 6 rebuilds the image itself and takes no permit.
7. `approve-build` for each image the target needs, and wait for each build to land or fail. A push that arrives while held stays unhandled until `release`; approve the rebuild it would cause as a repo build at its commit. `approve-replay` with the original intents, or `--none`.
8. When `status` shows each replayed intent handled and no permits, `release`.

Holding is an operator control, not a lock against processes outside it:

- A runner that predates this code ignores the row. Every such runner must be stopped by hand before relying on a hold; a machine with no observation row, or one at another revision, is one of them.
- Scripts the operator runs, `rollout.ts`'s image rebuild among them, do not take permits.
- A crashed runner's permit means its step may have done part of its work. Check the job and intent before clearing it.

## Introducing admission

The migration that adds the tables seeds the row as `normal`, so runners at this code behave as before until someone holds. The rollout that installs this code cannot itself be held. Roll it out normally on every host, then confirm with `status` that each host has an observation at the new revision before using `hold` for a later rollout.
