import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "../db/client";
import { runnerAdmission, runnerAdmissionObservations, runnerAdmissionPermits } from "../db/schema";
import { ADMISSION_ID, decide, parseAdmission, type Admission, type Decision, type Request } from "../lib/runner-admission";

export { inputsDigest, type Admission, type Request } from "../lib/runner-admission";

// Runner admission: one shared row decides whether runners may start work. Every step that can
// claim, launch, resume, merge, build or reach a source first takes a permit: a short transaction
// reads the row FOR SHARE and inserts a permit row only if the step is admitted. An operator's hold
// UPDATE therefore waits for permits being taken, every permit taken after it sees held, and the
// permits still open are the admitted steps not yet finished. The permit is deleted when the step's
// own promise settles, not when the queue gives up on it; a crashed process leaves its permit for an
// operator to reconcile. The row says nothing about runners that predate this file: those must be
// stopped by the rollout procedure, and runner_admission_observations shows which processes obey it.
// What the row admits is decided in lib/runner-admission.ts.

const sha = /^[0-9a-f]{40}$/;

/** The runner's own revision, which a held row's replay and build approvals are bound to. */
export function checkoutSha(dir = process.cwd()) {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return sha.test(out) ? out : null;
  } catch {
    return null;
  }
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type Held = { held: string };
export type Permit = { permit: string; decision: Extract<Decision, { admitted: true }>; admission: Admission };

/** This process's admission: it reads the shared row, takes and gives back permits, and records what it saw. */
export function createAdmission({ machineId, runnerSha, log, bootId = randomUUID() }: { machineId: string; runnerSha: string | null; log: (event: string, detail: Record<string, unknown>) => void; bootId?: string }) {
  async function read(): Promise<Admission> {
    try {
      const [row] = await db.select().from(runnerAdmission).where(eq(runnerAdmission.id, ADMISSION_ID));
      return parseAdmission(row);
    } catch (error) {
      return { phase: "denied", reason: `runner_admission unreadable: ${message(error)}` };
    }
  }

  async function acquire(request: Request): Promise<Permit | Held> {
    try {
      return await db.transaction(async (tx) => {
        const [row] = await tx.select().from(runnerAdmission).where(eq(runnerAdmission.id, ADMISSION_ID)).for("share");
        const admission = parseAdmission(row);
        const decision = decide(admission, request, runnerSha);
        if (!decision.admitted) return { held: decision.reason };
        const permit = randomUUID();
        await tx.insert(runnerAdmissionPermits).values({
          id: permit,
          machine_id: machineId,
          boot_id: bootId,
          attempt: admission.phase === "denied" ? "" : admission.attempt,
          phase: admission.phase,
          kind: decision.grant,
          step: request.step,
          subject: decision.subject ?? null,
          started_at: new Date(),
        });
        return { permit, decision, admission };
      });
    } catch (error) {
      return { held: `runner_admission unreadable: ${message(error)}` };
    }
  }

  const releasing = new Set<Promise<void>>();
  /** Deletes the permit; a stopping process awaits `settled` so a release in flight is not cut off. */
  function release(permit: string) {
    const done = deletePermit(permit).finally(() => releasing.delete(done));
    releasing.add(done);
    return done;
  }

  async function deletePermit(permit: string) {
    for (let tries = 1; ; tries++) {
      try {
        await db.delete(runnerAdmissionPermits).where(eq(runnerAdmissionPermits.id, permit));
        return;
      } catch (error) {
        // A permit that stays reads as unfinished work: safe, and the operator clears it after checking.
        if (tries >= 3) return log("admission:release-failed", { permit, error: message(error) });
        await new Promise((resolve) => setTimeout(resolve, 1000 * tries));
      }
    }
  }

  /** Runs `step` under a permit, or returns why it was refused without running it. */
  async function run<T>(request: Request, step: (permit: Permit) => Promise<T>): Promise<T | Held> {
    const permit = await acquire(request);
    if ("held" in permit) return permit;
    try {
      return await step(permit);
    } finally {
      await release(permit.permit);
    }
  }

  let seen: string | undefined;
  /** Reads the row, records it as this process's observation and logs it when it changed. */
  async function observe(): Promise<Admission> {
    const admission = await read();
    const view = {
      attempt: admission.phase === "denied" ? null : admission.attempt,
      phase: admission.phase,
      reason: admission.phase === "denied" ? admission.reason : null,
      runner_sha: runnerSha,
    };
    const key = JSON.stringify([view, admission.phase === "held" ? [admission.targetSha, admission.replay, admission.builds] : null]);
    if (key !== seen) log("admission", { ...view, machine: machineId, boot: bootId, ...(admission.phase === "held" && { targetSha: admission.targetSha, replay: admission.replay, builds: admission.builds }) });
    seen = key;
    try {
      const values = { ...view, boot_id: bootId, observed_at: new Date() };
      await db.insert(runnerAdmissionObservations).values({ machine_id: machineId, ...values }).onConflictDoUpdate({ target: runnerAdmissionObservations.machine_id, set: values });
    } catch (error) {
      log("admission:observe-failed", { error: message(error) });
    }
    return admission;
  }

  const settled = () => Promise.all([...releasing]).then(() => undefined);

  return { bootId, runnerSha, read, acquire, release, settled, run, observe, decide: (admission: Admission, request: Request) => decide(admission, request, runnerSha) };
}

export type RunnerAdmission = ReturnType<typeof createAdmission>;
