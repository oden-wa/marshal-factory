import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { parseArgs } from "node:util";

// The operator's side of runner admission (runner/admission.ts), against the database in .env.local:
//   bun scripts/runner-admission.ts status
//   bun scripts/runner-admission.ts hold --attempt <id> --target <runner sha>
//   bun scripts/runner-admission.ts approve-replay --attempt <id> <intent id>[@<delivery id>]... | --none
//   bun scripts/runner-admission.ts approve-build --attempt <id> base <inputs digest>
//   bun scripts/runner-admission.ts approve-build --attempt <id> repo <owner/name> <commit>
//   bun scripts/runner-admission.ts release --attempt <id>
//   bun scripts/runner-admission.ts clear-permit <permit id>
// Each change runs in one transaction on the locked row, so a change that fails validation keeps
// the previous record. Holding or retargeting drops every earlier approval. Holding only stops
// runners that run this code: runners without it ignore the row and must be stopped by hand.

process.chdir(join(import.meta.dirname, ".."));
process.loadEnvFile(".env.local");

const { asc, eq, inArray } = await import("drizzle-orm");
const { db } = await import("../db/client");
const { intents, repoSettings, runnerAdmission, runnerAdmissionObservations, runnerAdmissionPermits, webhookDeliveries } = await import("../db/schema");
const { ADMISSION_ID, parseAdmission, REPLAYABLE_KINDS } = await import("../lib/runner-admission");
const { feedbackDetailSchema } = await import("../lib/inbox");
const { parseDetail } = await import("../lib/onboarding");
type Admission = import("../lib/runner-admission").Admission;

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { attempt: { type: "string" }, target: { type: "string" }, none: { type: "boolean" }, by: { type: "string" } },
});
const [command, ...rest] = positionals;
const by = values.by ?? `operator ${process.env.USER ?? "unknown"}`;

class Refusal extends Error {}
const refuse = (reason: string): never => {
  throw new Refusal(reason);
};

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Runs `change` on the locked row; it returns the new column values, or null to leave the row alone. */
async function change(apply: (current: Admission, tx: Tx) => Promise<Partial<typeof runnerAdmission.$inferInsert> | null>) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(runnerAdmission).where(eq(runnerAdmission.id, ADMISSION_ID)).for("update");
    const current = parseAdmission(row);
    const next = await apply(current, tx);
    if (!next) return current;
    const values = { ...next, updated_at: new Date(), updated_by: by };
    if (row) await tx.update(runnerAdmission).set(values).where(eq(runnerAdmission.id, ADMISSION_ID));
    else await tx.insert(runnerAdmission).values({ id: ADMISSION_ID, phase: "held", attempt: "", ...values });
    const [after] = await tx.select().from(runnerAdmission).where(eq(runnerAdmission.id, ADMISSION_ID));
    const parsed = parseAdmission(after);
    // A record the runners would refuse must not be written.
    if (parsed.phase === "denied") refuse(parsed.reason);
    return parsed;
  });
}

function heldFor(current: Admission, attempt: string | undefined) {
  if (!attempt) refuse("--attempt is required");
  if (current.phase !== "held") refuse(`admission is ${current.phase}, not held`);
  const held = current as Extract<Admission, { phase: "held" }>;
  if (held.attempt !== attempt) refuse(`the hold is for attempt ${held.attempt}, not ${attempt}`);
  return held;
}

const normalizeDelivery = (id: string) => (id.includes(":") ? id : `github:${id}`);

/** Checks each original intent and, when given, that its GitHub delivery is the review it carries. */
async function replayPlan(tx: Tx, items: readonly string[]) {
  const parsed = items.map((item) => {
    const [id, delivery] = item.split("@");
    return { id: id!, ...(delivery && { delivery: normalizeDelivery(delivery) }) };
  });
  if (new Set(parsed.map((p) => p.id)).size !== parsed.length) refuse("an intent is listed twice");
  const rows = parsed.length === 0 ? [] : await tx.select().from(intents).where(inArray(intents.id, parsed.map((p) => p.id)));
  return Promise.all(
    parsed.map(async (item) => {
      const row = rows.find((r) => r.id === item.id) ?? refuse(`no intent ${item.id}`);
      const kind = REPLAYABLE_KINDS.find((k) => k === row.kind) ?? refuse(`intent ${item.id} is ${row.kind}; only ${REPLAYABLE_KINDS.join(", ")} can be replayed`);
      if (row.handled_at) refuse(`intent ${item.id} was already handled at ${row.handled_at.toISOString()}`);
      if (item.delivery) {
        const [delivery] = await tx.select().from(webhookDeliveries).where(eq(webhookDeliveries.delivery_id, item.delivery));
        if (!delivery) refuse(`no delivery ${item.delivery}`);
        const feedback = feedbackDetailSchema.parse(JSON.parse(row.detail ?? "null"));
        const reviewId = (delivery!.payload as { review?: { id?: unknown } }).review?.id;
        if (delivery!.event !== "pull_request_review" || feedback.from !== "github" || reviewId !== feedback.reviewId) {
          refuse(`delivery ${item.delivery} is not the review intent ${item.id} carries`);
        }
      }
      return { id: item.id, kind, ...(item.delivery && { delivery: item.delivery }) };
    }),
  );
}

async function status() {
  const [row] = await db.select().from(runnerAdmission).where(eq(runnerAdmission.id, ADMISSION_ID));
  const admission = parseAdmission(row);
  const observations = await db.select().from(runnerAdmissionObservations).orderBy(asc(runnerAdmissionObservations.machine_id));
  const permits = await db.select().from(runnerAdmissionPermits).orderBy(asc(runnerAdmissionPermits.started_at));
  const boots = new Map(observations.map((o) => [o.machine_id, o.boot_id]));
  const planned = admission.phase === "held" && admission.replay ? admission.replay.intents.map((i) => i.id) : [];
  const replay = planned.length === 0 ? [] : await db.select().from(intents).where(inArray(intents.id, planned));
  // Onboarding agents and image builds run in a sandbox past the step that started them, so they hold no permit.
  const runs = (await db.select().from(repoSettings)).flatMap((r) => {
    const run = parseDetail(r.onboarding_detail).run;
    return run ? [{ repo: r.repo, kind: run.kind, machine: run.machine, startedAt: run.startedAt, sandboxId: run.sandboxId }] : [];
  });
  console.log(
    JSON.stringify(
      {
        admission,
        updated: row ? { at: row.updated_at, by: row.updated_by } : null,
        observations: observations.map((o) => ({ ...o, ageSeconds: Math.round((Date.now() - o.observed_at.getTime()) / 1000) })),
        sandboxRuns: runs,
        permits: permits.map((p) => ({ ...p, ...(boots.get(p.machine_id) !== p.boot_id && { stale: "the process that took it is no longer the one reporting for this machine" }) })),
        replay: replay.map((i) => ({ id: i.id, kind: i.kind, handledAt: i.handled_at, attempts: i.attempts, leasedBy: i.leased_by, result: i.result })),
      },
      null,
      2,
    ),
  );
}

async function main() {
  switch (command) {
    case "status":
      return status();
    case "hold": {
      const { attempt, target } = values;
      if (!attempt || !target || !/^[0-9a-f]{40}$/.test(target)) refuse("hold needs --attempt and a 40-character --target sha");
      const held = await change(async (current) =>
        current.phase === "held" && current.attempt === attempt && current.targetSha === target
          ? null
          : { phase: "held", attempt, target_sha: target, replay: null, builds: [] },
      );
      console.log(JSON.stringify({ held }, null, 2));
      // Steps admitted before the hold are still running until their permits go.
      return status();
    }
    case "approve-replay": {
      if (!values.none && rest.length === 0) refuse("name the original intents, or pass --none for an explicit empty replay");
      if (values.none && rest.length > 0) refuse("--none takes no intents");
      const held = await change(async (current, tx) => {
        heldFor(current, values.attempt);
        return { replay: { planId: randomUUID(), intents: await replayPlan(tx, rest) } };
      });
      return console.log(JSON.stringify({ replay: held.phase === "held" ? held.replay : null }, null, 2));
    }
    case "approve-build": {
      const [kind, ...args] = rest;
      const held = await change(async (current) => {
        const { builds } = heldFor(current, values.attempt);
        const build =
          kind === "base" && args.length === 1
            ? { id: randomUUID(), kind: "base" as const, inputs: args[0]! }
            : kind === "repo" && args.length === 2
              ? { id: randomUUID(), kind: "repo" as const, repo: args[0]!, commit: args[1]! }
              : refuse("approve-build takes: base <inputs digest> | repo <owner/name> <commit>");
        const same = builds.find((b) => (b.kind === "base" ? build.kind === "base" && b.inputs === build.inputs : build.kind === "repo" && b.repo.toLowerCase() === build.repo.toLowerCase()));
        if (same) refuse(`already approved as ${same.id}${same.kind === "repo" ? ` at ${same.commit}; hold again to approve another commit` : ""}`);
        return { builds: [...builds, build] };
      });
      return console.log(JSON.stringify({ builds: held.phase === "held" ? held.builds : null }, null, 2));
    }
    case "release": {
      const released = await change(async (current, tx) => {
        const held = heldFor(current, values.attempt);
        if (!held.replay) refuse("no replay decision is recorded; approve the original intents or pass --none");
        const planned = held.replay!.intents.map((i) => i.id);
        const open = planned.length === 0 ? [] : (await tx.select().from(intents).where(inArray(intents.id, planned))).filter((i) => !i.handled_at);
        if (open.length > 0) refuse(`replayed intents are still open: ${open.map((i) => i.id).join(", ")}`);
        // An approved repo build holds a permit only while a runner advances it, so a running one is looked up.
        const approved = new Set(held.builds.flatMap((b) => (b.kind === "repo" ? [b.repo.toLowerCase()] : [])));
        const building = (await tx.select().from(repoSettings)).filter((r) => approved.has(r.repo.toLowerCase()) && parseDetail(r.onboarding_detail).run?.kind === "build");
        if (building.length > 0) refuse(`approved image builds are still running: ${building.map((r) => r.repo).join(", ")}`);
        const permits = await tx.select().from(runnerAdmissionPermits);
        if (permits.length > 0) refuse(`permits are still open: ${permits.map((p) => `${p.id} (${p.machine_id} ${p.kind} ${p.step})`).join(", ")}`);
        return { phase: "normal", target_sha: null, replay: null, builds: [] };
      });
      return console.log(JSON.stringify({ released }, null, 2));
    }
    case "clear-permit": {
      const [id] = rest;
      if (!id) refuse("clear-permit takes a permit id");
      const cleared = await db.delete(runnerAdmissionPermits).where(eq(runnerAdmissionPermits.id, id!)).returning();
      return console.log(JSON.stringify({ cleared }, null, 2));
    }
    default:
      refuse("commands: status, hold, approve-replay, approve-build, release, clear-permit");
  }
}

try {
  await main();
  process.exit(0);
} catch (error) {
  if (!(error instanceof Refusal)) throw error;
  console.error(`Refused: ${error.message}`);
  process.exit(1);
}
