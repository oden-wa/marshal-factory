import { createHash } from "node:crypto";
import { z } from "zod";
import type { IntentKind } from "../db/schema";

// What the shared runner_admission row admits, as pure functions; runner/admission.ts applies them
// with permits, and scripts/runner-admission.ts validates what an operator writes with them.
//
//   normal   every step is admitted
//   held     ordinary steps are refused; a runner at target_sha may run only the approved original
//            request_changes intents (with the job wake its delivery needs) and the approved builds
//   denied   no row, an unreadable row or a malformed one: everything is refused, heartbeats go on

export const ADMISSION_ID = "factory";

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

/** Only request_changes is replayable: its handler reaches only its own job, where answer or claim handlers resume and launch everything. */
export const REPLAYABLE_KINDS = ["request_changes"] as const satisfies readonly IntentKind[];

const replayItem = z.object({ id: z.string().min(1), kind: z.enum(REPLAYABLE_KINDS), delivery: z.string().min(1).optional() });
const uniqueIds = (items: readonly { id: string }[]) => new Set(items.map((i) => i.id)).size === items.length;
const replaySchema = z.object({
  planId: z.string().min(1),
  intents: z.array(replayItem).refine(uniqueIds, "an intent appears twice in the replay plan"),
});
export type Replay = z.infer<typeof replaySchema>;

const buildApproval = z.discriminatedUnion("kind", [
  /** The base sandbox image, built from the pins the runner at target_sha computes; inputs is their digest. */
  z.object({ id: z.string().min(1), kind: z.literal("base"), inputs: digest }),
  /** A repository's warm image built from exactly this commit of its default branch. */
  z.object({ id: z.string().min(1), kind: z.literal("repo"), repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/), commit: sha }),
]);
export type BuildApproval = z.infer<typeof buildApproval>;
export type BuildInput = { kind: "base"; inputs: string } | { kind: "repo"; repo: string; commit: string };

const recordSchema = z.discriminatedUnion("phase", [
  z.object({ id: z.literal(ADMISSION_ID), phase: z.literal("normal"), attempt: z.string().min(1) }),
  z.object({
    id: z.literal(ADMISSION_ID),
    phase: z.literal("held"),
    attempt: z.string().min(1),
    target_sha: sha,
    replay: replaySchema.nullable(),
    builds: z
      .array(buildApproval)
      .refine(uniqueIds, "a build approval appears twice")
      // A repo's build is checked against one approved commit, so a second would discard the first's image.
      .refine((builds) => {
        const repos = builds.flatMap((b) => (b.kind === "repo" ? [b.repo.toLowerCase()] : []));
        return new Set(repos).size === repos.length;
      }, "a repository has more than one build approval"),
  }),
]);

export type Admission =
  | { phase: "normal"; attempt: string }
  | { phase: "held"; attempt: string; targetSha: string; replay: Replay | null; builds: BuildApproval[] }
  | { phase: "denied"; reason: string };

export function parseAdmission(row: unknown): Admission {
  if (row === undefined || row === null) return { phase: "denied", reason: "no runner_admission row" };
  const parsed = recordSchema.safeParse(row);
  if (!parsed.success) return { phase: "denied", reason: `malformed runner_admission row: ${parsed.error.issues[0]?.message ?? "invalid"}` };
  const record = parsed.data;
  if (record.phase === "normal") return { phase: "normal", attempt: record.attempt };
  return { phase: "held", attempt: record.attempt, targetSha: record.target_sha, replay: record.replay, builds: record.builds };
}

export type Request =
  | { grant: "ordinary"; step: string }
  | { grant: "intent"; step: string; intent: { id: string; kind: IntentKind } }
  | { grant: "build"; step: string; build: BuildInput };

export type Decision = { admitted: true; grant: "ordinary" | "replay" | "build"; subject?: string } | { admitted: false; reason: string };

const sameRepo = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function approvedBuild(builds: readonly BuildApproval[], build: BuildInput) {
  return builds.find((b) =>
    b.kind === "base" ? build.kind === "base" && b.inputs === build.inputs : build.kind === "repo" && sameRepo(b.repo, build.repo) && b.commit === build.commit,
  );
}

/** Whether `request` may run under `admission` on a runner whose checkout is `runnerSha`. */
export function decide(admission: Admission, request: Request, runnerSha: string | null): Decision {
  if (admission.phase === "denied") return { admitted: false, reason: admission.reason };
  if (admission.phase === "normal") {
    if (request.grant === "build") return { admitted: true, grant: "build" };
    return { admitted: true, grant: "ordinary", ...(request.grant === "intent" && { subject: request.intent.id }) };
  }
  const held = `held for rollout ${admission.attempt}`;
  if (request.grant === "ordinary") return { admitted: false, reason: held };
  if (runnerSha !== admission.targetSha) return { admitted: false, reason: `${held}: this runner is at ${runnerSha ?? "an unknown revision"}, the hold admits ${admission.targetSha}` };
  if (request.grant === "intent") {
    if (!admission.replay) return { admitted: false, reason: `${held}: no replay is approved` };
    const planned = admission.replay.intents.find((i) => i.id === request.intent.id);
    if (!planned) return { admitted: false, reason: held };
    if (planned.kind !== request.intent.kind) return { admitted: false, reason: `${held}: intent ${planned.id} is ${request.intent.kind}, approved as ${planned.kind}` };
    return { admitted: true, grant: "replay", subject: planned.id };
  }
  const approval = approvedBuild(admission.builds, request.build);
  if (!approval) return { admitted: false, reason: `${held}: no approval for this build` };
  return { admitted: true, grant: "build", subject: approval.id };
}

/** The digest a base image approval names: what the runner would pin the image to. */
export const inputsDigest = (inputs: unknown) => createHash("sha256").update(JSON.stringify(inputs)).digest("hex");
