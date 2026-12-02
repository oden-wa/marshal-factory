import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/client";
import { repoSettings, type RepoSettingsRow } from "../db/schema";
import type { RepoName } from "../lib/github/app";
import { EmptyRepositoryError, github, parsePullUrl } from "../lib/github/pulls";
import { HostGoneError, type JobHost } from "../lib/host";
import { createSandbox, deleteSnapshot, modal, modalHost, rememberSandbox, terminateSandbox } from "../lib/modal-host";
import {
  afterRecipe,
  checkResultSchema,
  imageOutdated,
  modalSecretName,
  parseDetail,
  setupHeadShaSchema,
  type BaseImage,
  type MainRecipeEntry,
  type MainRecipeObservation,
  type OnboardingDetail,
  type OnboardingRun,
  type OnboardingState,
} from "../lib/onboarding";
import {
  BUILD_DIR,
  BUILD_EXIT,
  BUILD_FILES,
  buildScript,
  parseCheckResults,
  parseRecipe,
  RECIPE_PATH,
  recipeSchema,
  redact,
  warmKeyOf,
  warmKeyTouched,
  type Recipe,
} from "../lib/recipe";
import { recipeHash, sha256 } from "../lib/recipe-hash";
import { REVIEWERS, type Reviewer } from "../lib/reviewers";
import { builtVersions, GITHUB_TOKEN_PATH, imageProblem, REPO_DIR, type SandboxImage } from "../lib/sandbox";
import { matchesAny } from "../lib/globs";
import type { RepoPushDetail } from "../lib/webhooks";
import { config } from "./config";
import { thisMachine } from "./heartbeat";
import { startThread } from "./launch";
import { launchSettings } from "./ops";
import { leasedSlots, loginFailed, TOKEN_REFRESH_MS, uniqueViolation, writeBackLogin } from "./lifecycle";
import { CodexLoginError, PinnedCommitUnavailableError, sandboxHarness, sandboxRuntime, sandboxSecrets, setupSandbox, usableSlots, writeGithubToken } from "./sandbox";
import { threads } from "./threads";

// Runs a repo's onboarding on Modal, tracked on its registry row rather than as a job. Each step is
// short and the tick advances it, so nothing long ever holds the runner's queue:
//
//   onboard   main has a valid recipe: take it (its checks run in the image build). Otherwise an
//             agent run: a sandbox from the base image, T3 started as for a job, one thread on the
//             Settings harness with playbooks/onboarding.md, which commits the recipe on
//             factory/onboarding, opens its PR and writes ONBOARDING_RESULT
//   agent     the tick waits for the thread to settle, reads the result, hands the login back and
//             ends the sandbox; the recipe then needs secrets (needs_input) or goes to building
//   build     a sandbox from the base image clones origin/main, installs and sets up in the
//             background; once it exits 0 the token and the build files go, the filesystem is
//             snapshotted to the repo's warm image, and the old image is deleted
//
// One build at a time per machine. A push that touches the recipe or its warmKey, a base image
// rebuilt or re-pinned, or the owner's Rebuild image starts another; the old image serves meanwhile.

export const ONBOARDING_BRANCH = "factory/onboarding";
export const ONBOARDING_RESULT = `${BUILD_DIR}/result.json`;
const AGENT_GIVE_UP_MS = 90 * 60_000;
/** An agent run on another machine still without a sandbox after this died before creating it. */
const LEASING_GIVE_UP_MS = 30 * 60_000;
const BUILD_GIVE_UP_MS = 45 * 60_000;
const SETUP_HEAD_LOOKUP_MS = 15_000;
const PLAYBOOK = join(import.meta.dirname, "../playbooks/onboarding.md");

const log = (event: string, detail: Record<string, unknown>) => sandboxRuntime.log(event, detail);
const message = (error: unknown) => (error instanceof Error ? error.message.split("\n")[0]! : String(error));
const githubRepoNameSchema = z.templateLiteral([z.string(), "/", z.string()]);

/** What onboarding reads from outside the database; regressions replace any of it. */
export const onboardingRuntime = {
  committedRecipe: (repo: string) => github.defaultBranchFile(githubRepoNameSchema.parse(repo), RECIPE_PATH),
  reviewersRan: github.reviewersRan,
  playbook: () => readFileSync(PLAYBOOK, "utf8"),
  now: () => new Date(),
};

const resultSchema = z.union([
  z.object({ recipe: recipeSchema, prUrl: z.string().nullable().optional(), checks: z.array(checkResultSchema).optional(), summary: z.string().optional() }),
  z.object({ failed: z.string() }),
]);

function isRepoPull(pr: string, repo: string) {
  try {
    return parsePullUrl(pr).repo.toLowerCase() === repo.toLowerCase();
  } catch {
    return false;
  }
}

type Change = { state?: OnboardingState | null; detail: OnboardingDetail };
type OnboardingRequest = Pick<RepoSettingsRow, "repo" | "onboarding_started_at" | "onboarding_detail"> & { agentSandboxId?: string };
type RecipeAcceptance =
  | { source: "committed"; observed: RepoSettingsRow; main: MainRecipeObservation }
  | { source: "agent"; request: OnboardingRequest & { agentSandboxId: string }; extra: Pick<OnboardingDetail, "recipePr" | "reviewerProbe" | "checks" | "summary"> };
type RecipeChange = "equal" | "different" | "unknown";
type MainRecipe = { observation: MainRecipeObservation & { commit: string }; result: ReturnType<typeof parseRecipe> | null };
type MainReadSource = { kind: "push"; push: RepoPushDetail } | { kind: "recheck" };
type MainRecipeRead = MainRecipe & MainReadSource;
type StartedRun = OnboardingRun & { sandboxId: string };
type PlannedBuild = StartedRun & { kind: "build"; buildInput: NonNullable<OnboardingRun["buildInput"]> };
const hasSandbox = (run: OnboardingRun): run is StartedRun => run.sandboxId !== undefined;
const onboardingGeneration = (row: OnboardingRequest, detail = parseDetail(row.onboarding_detail)) =>
  detail.requestId ?? row.onboarding_started_at?.getTime() ?? null;
const sameOnboarding = (row: RepoSettingsRow, detail: OnboardingDetail, request: OnboardingRequest) =>
  onboardingGeneration(row, detail) === onboardingGeneration(request);
const retryMainRead = (action: "onboarding" | "the push") => new Error(`onboarding changed while reading main; retry ${action}`);
const mainRecheckDeferred = "main will be checked after the onboarding agent ends";

/** Repos whose agent run this runner is creating a sandbox for. */
const starting = new Set<string>();

/** Reads the row under a lock and writes what `change` returns; null leaves it as it is. */
async function update(repo: string, change: (row: RepoSettingsRow, detail: OnboardingDetail) => Change | null, request?: OnboardingRequest) {
  return db.transaction(async (tx) => {
    const [row] = await tx.select().from(repoSettings).where(eq(repoSettings.repo, repo)).for("update");
    if (!row) return null;
    const detail = parseDetail(row.onboarding_detail);
    if (request && !sameOnboarding(row, detail, request)) return null;
    if (request?.agentSandboxId !== undefined && (detail.run?.kind !== "agent" || detail.run.sandboxId !== request.agentSandboxId)) return null;
    const next = change(row, detail);
    if (!next) return null;
    const state = next.state === undefined ? row.onboarding_state : next.state;
    const at = onboardingRuntime.now();
    await tx
      .update(repoSettings)
      .set({ onboarding_detail: next.detail, onboarding_state: state, ...(state !== row.onboarding_state && { onboarding_at: at }) })
      .where(eq(repoSettings.repo, repo));
    return { ...row, onboarding_state: state, onboarding_detail: next.detail };
  });
}

const reviewerPolicyAfterRecipe = (detail: OnboardingDetail): NonNullable<OnboardingDetail["reviewerProbePolicy"]> =>
  ({ phase: "completed", manual: detail.reviewerProbePolicy?.manual ?? false });

const withoutAgentBaseline = (observation: OnboardingDetail["mainObservation"]) =>
  observation && { accepted: observation.accepted };

function failedChange(state: OnboardingState | null, detail: OnboardingDetail, reason: string, logText?: string): Change {
  const recipeAccepted = state === "needs_input" || state === "building" || state === "rebuilding" || state === "ready";
  return {
    state: "failed",
    detail: {
      ...detail,
      run: undefined,
      ...(detail.run?.kind === "agent" && { mainObservation: withoutAgentBaseline(detail.mainObservation) }),
      failure: { reason, ...(logText && { log: logText }), at: onboardingRuntime.now().toISOString() },
      reviewerProbePolicy: detail.reviewerProbePolicy ?? (
        state === "analyzing" ? { phase: "pending", manual: false } :
          detail.recipe && recipeAccepted ? reviewerPolicyAfterRecipe(detail) : undefined
      ),
    },
  };
}

async function fail(repo: string, reason: string, logText?: string, request?: OnboardingRequest) {
  const failed = await update(repo, (row, detail) => failedChange(row.onboarding_state, detail, reason, logText), request);
  if (!failed && request) return { repo, skipped: "a newer onboarding was requested" };
  log("onboarding:failed", { repo, reason });
  return { repo, failed: reason };
}

async function stopSandbox(repo: string, run: StartedRun) {
  if (run.slot) await writeBackLogin(`onboard:${repo}`, run.sandboxId, run.slot);
  await terminateSandbox(run.sandboxId);
}

const baseOf = (image: SandboxImage): BaseImage => ({ versions: builtVersions(image), builtAt: image.builtAt });

/** The base image when this runner can start onboarding sandboxes from it, else why not. */
function launchable(): { image: SandboxImage } | { problem: string } {
  const image = sandboxRuntime.image();
  const problem = imageProblem(image, config.factory.sandbox) ?? (!sandboxRuntime.modalToken() ? "there is no cloud sandbox token on this runner" : undefined);
  return problem || !image ? { problem: problem ?? "no sandbox image is built" } : { image };
}

const sandboxNameFor = (repo: string, kind: OnboardingRun["kind"], at: number) =>
  `onboard-${kind}-${repo.replace("/", "-")}-${at}`.replace(/[^A-Za-z0-9._-]/g, "-").slice(0, 63);

export const ONBOARDING_TAGS = (machine: string) => ({ purpose: "onboarding", factory: config.factory.label, machine });

/** A sandbox for one onboarding step, tagged so the onboarding reap can find it; never one the job reap touches. */
async function onboardingSandbox(repo: string, kind: OnboardingRun["kind"], imageId: string, namedSecrets: string[]) {
  const machine = await thisMachine();
  const sandbox = await createSandbox({
    name: sandboxNameFor(repo, kind, Date.now()),
    tags: { ...ONBOARDING_TAGS(machine.id), repo },
    imageId,
    secrets: kind === "agent" ? sandboxSecrets(sandboxRuntime.claudeToken()) : {},
    namedSecrets,
    env: { IS_SANDBOX: "1" },
    encryptedPorts: [],
    limits: config.factory.sandbox,
  });
  rememberSandbox(sandbox);
  return { sandboxId: sandbox.sandboxId, host: modalHost(sandbox.sandboxId), machine: machine.id };
}

async function claimBuild(observedRow: RepoSettingsRow, run: PlannedBuild) {
  const observed = parseDetail(observedRow.onboarding_detail);
  const claimed = await update(observedRow.repo, (row, detail) => {
    if (!row.enabled || (row.onboarding_state !== "building" && row.onboarding_state !== "rebuilding") || detail.missingSecrets?.length) return null;
    if (detail.run || detail.recheckMain || mainWatchPaths(row, detail) || !sameMainObservation(detail, observed) ||
      detail.recipeSource !== observed.recipeSource || !isDeepStrictEqual(detail.recipe, run.buildInput.recipe)) return null;
    const checks = detail.recipeSource === "committed" && detail.image?.recipeHash !== recipeHash(run.buildInput.recipe);
    // A build takes on the wanted rebuild, so one wanted while it runs is a new one.
    const taken = { ...run, checks, ...(detail.rebuild && { reason: detail.rebuild.reason }) };
    return { detail: { ...detail, run: taken, failure: undefined, rebuild: undefined } };
  }, observedRow);
  return claimed?.onboarding_detail.run?.checks;
}

const secretsFor = (repo: string, detail: OnboardingDetail) => ((detail.secretsSet ?? []).length > 0 ? [modalSecretName(repo)] : []);

/**
 * Records an agent run holding a free Codex login slot, before its sandbox exists. The trigger on
 * repo_settings leases the slot in the same write, so a lease never outlives its run: clearing
 * the run frees it. "taken" when another run is on the row; undefined when every slot is held.
 */
async function claimSlot(request: RepoSettingsRow, main: MainRecipeObservation, machine: string): Promise<OnboardingRun | "taken" | undefined> {
  const held = await leasedSlots();
  const observed = parseDetail(request.onboarding_detail).mainObservation?.accepted;
  for (const slot of usableSlots(config.factory.sandbox).filter((s) => !held.has(s))) {
    const run: OnboardingRun = { kind: "agent", machine, startedAt: onboardingRuntime.now().toISOString(), slot };
    try {
      const claimed = await update(request.repo, (row, detail) => {
        if (row.onboarding_state !== "analyzing" || detail.run) return null;
        const latest = detail.mainObservation?.accepted;
        const accepted = latest && latest.id !== observed?.id ? latest : main;
        return { state: "analyzing", detail: {
          ...detail, run, failure: undefined,
          mainObservation: { accepted, agentBaseline: main.entry },
          ...(detail.mainWatch && sameMainState(row, detail, request) && { mainWatch: undefined }),
          recheckMain: sameRecipeEntry(accepted.entry, main.entry) ? detail.recheckMain : true,
        } };
      }, request);
      return claimed ? run : "taken";
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
    }
  }
  return undefined;
}

/** The same agent run, still waiting for its sandbox. */
const sameLeasing = (a: OnboardingRun | undefined, b: OnboardingRun) =>
  a !== undefined && a.sandboxId === undefined && a.kind === b.kind && a.machine === b.machine && a.startedAt === b.startedAt && a.slot === b.slot;

/**
 * An agent run this runner recorded but has no start going for: it restarted while creating the
 * sandbox. The onboard_repo intent that started it was never recorded, so its retry starts over.
 */
const leftBehind = (repo: string, run: OnboardingRun, machine: string) => !hasSandbox(run) && run.machine === machine && !starting.has(repo);

const clearLeasing = (request: OnboardingRequest, run: OnboardingRun, reason?: string) =>
  update(request.repo, (row, detail) => {
    if (!sameLeasing(detail.run, run)) return null;
    return reason ? failedChange(row.onboarding_state, detail, reason) : {
      detail: { ...detail, run: undefined, mainObservation: withoutAgentBaseline(detail.mainObservation) },
    };
  }, request);

/** The recipe is known: record it with what came along, then secrets, then the image. */
async function applyRecipe(recipe: Recipe, acceptance: RecipeAcceptance) {
  const { source } = acceptance;
  const request = source === "committed" ? acceptance.observed : acceptance.request;
  const extra = source === "committed" ? { checks: undefined, summary: undefined } : acceptance.extra;
  const { repo } = request;
  const updated = await update(repo, (row, detail) => {
    if (source === "committed" && !sameMainState(row, detail, acceptance.observed)) throw retryMainRead("onboarding");
    const reviewerProbePolicy = reviewerPolicyAfterRecipe(detail);
    const next = {
      ...detail, ...extra, recipeSource: source, recipe, failure: undefined, reviewerProbePolicy,
      ...(source === "agent" ? { run: undefined } : { mainObservation: { accepted: acceptance.main }, mainWatch: undefined, recheckMain: undefined }),
      ...(reviewerProbePolicy.manual && { reviewerProbe: undefined }),
    };
    const { state, missingSecrets } = afterRecipe(recipe, next);
    return { state, detail: { ...next, missingSecrets } };
  }, request);
  log("onboarding:recipe", { repo, source, state: updated?.onboarding_state });
  return updated?.onboarding_state ?? null;
}

function agentMessage(repo: string, detail: OnboardingDetail, committedError: string | undefined) {
  return [
    `Onboard ${repo} to marshal-factory: write its setup recipe, ${RECIPE_PATH}, prove it, and open a pull request with it.`,
    "",
    `This is an unattended onboarding run. Follow the playbook below. The repo is cloned at ${REPO_DIR}; your worktree is on branch ${ONBOARDING_BRANCH}. Write the result to ${ONBOARDING_RESULT} last, then end the turn.`,
    ...(committedError ? ["", `main already has a ${RECIPE_PATH}, but the factory cannot use it: ${committedError} Fix it in your recipe.`] : []),
    ...((detail.secretsSet ?? []).length > 0 ? ["", `These env vars have values in this sandbox already: ${detail.secretsSet!.join(", ")}.`] : []),
    "",
    onboardingRuntime.playbook(),
  ].join("\n");
}

/**
 * Starts onboarding a repo: main's recipe when it has a valid one, else an agent run that writes
 * one. A runner that cannot start sandboxes says why on the row; the owner retries from the panel.
 */
export async function onboardRepo(repo: string) {
  const [row] = await db.select().from(repoSettings).where(eq(repoSettings.repo, repo));
  if (!row) return { repo, skipped: "not registered" };
  let observed = row;
  const { run } = parseDetail(row.onboarding_detail);
  if (run) {
    const cleared = leftBehind(repo, run, (await thisMachine()).id) ? await clearLeasing(row, run) : null;
    if (!cleared) return { repo, skipped: `${run.kind === "agent" ? "an agent" : "a build"} run is in flight` };
    observed = cleared;
  }
  if (observed.onboarding_state !== "analyzing") {
    const analyzing = await update(repo, (current, detail) => {
      if (detail.run?.kind === "agent") return deferMainRecheck(detail);
      if (!sameMainState(current, detail, observed)) throw retryMainRead("onboarding");
      return {
        state: "analyzing",
        detail: { ...detail, failure: undefined, mainObservation: withoutAgentBaseline(detail.mainObservation) },
      };
    }, observed);
    if (!analyzing) return { repo, skipped: "a newer onboarding was requested" };
    if (analyzing.onboarding_detail.run?.kind === "agent") return { repo, deferred: mainRecheckDeferred };
    observed = analyzing;
  }
  const started = await startFromMain(observed);
  if (!("missingPin" in started && started.missingPin)) return started;
  const cleared = await update(repo, (_row, detail) => ({
    detail: { ...detail, run: undefined, mainObservation: withoutAgentBaseline(detail.mainObservation) },
  }), started.missingPin.request);
  if (!cleared) return { repo, skipped: "a newer onboarding was requested" };
  const retried = await startFromMain(cleared);
  return "missingPin" in retried && retried.missingPin
    ? fail(repo, retried.missingPin.reason, undefined, retried.missingPin.request)
    : retried;
}

async function startFromMain(observed: RepoSettingsRow) {
  const { repo } = observed;
  let main;
  try {
    main = await readOnboardingMain(observed);
  } catch (error) {
    if (!(error instanceof EmptyRepositoryError)) throw error;
    const reason = "This repository has no commits. Add an initial commit to the default branch, then click Retry onboarding.";
    const failed = await update(repo, (row, detail) => {
      if (!sameMainState(row, detail, observed)) throw retryMainRead("onboarding");
      return failedChange(row.onboarding_state, detail, reason);
    }, observed);
    if (!failed) return { repo, skipped: "a newer onboarding was requested" };
    log("onboarding:failed", { repo, reason });
    return { repo, failed: reason };
  }
  if (!main) return { repo, deferred: mainRecheckDeferred };
  const { row: published, observation, result } = main;
  if (result?.ok) {
    const state = await applyRecipe(result.recipe, { source: "committed", observed: published, main: observation });
    if (!state) return { repo, skipped: "a newer onboarding was requested" };
    return { repo, recipe: "committed", state, builds: await startBuilds() };
  }
  return startAgent(published, observation, result?.error);
}

async function startAgent(request: RepoSettingsRow, main: MainRecipe["observation"], committedError: string | undefined) {
  const { repo } = request;
  const base = launchable();
  if ("problem" in base) {
    const reason = `The onboarding cloud sandbox cannot start: ${base.problem}.`;
    const failed = await update(repo, (row, detail) => {
      if (!sameMainState(row, detail, request)) throw retryMainRead("onboarding");
      return failedChange(row.onboarding_state, { ...detail, mainObservation: { accepted: main }, mainWatch: undefined }, reason);
    }, request);
    if (!failed) return { repo, skipped: "a newer onboarding was requested" };
    log("onboarding:failed", { repo, reason });
    return { repo, failed: reason };
  }
  starting.add(repo);
  try {
    const leasing = await claimSlot(request, main, (await thisMachine()).id);
    if (leasing === "taken") return { repo, skipped: "another run started" };
    if (!leasing) throw new Error("no free Codex login slot for the onboarding run; it retries");
    const created = await agentSandbox(request, leasing, base.image).catch(async (error: unknown) => {
      await clearLeasing(request, leasing);
      throw error;
    });
    return created
      ? await runAgent(request, created.run, created.host, { commit: main.commit, committedError })
      : { repo, skipped: "another run started" };
  } finally {
    starting.delete(repo);
  }
}

/** The leasing run's sandbox, recorded on its run; undefined when the run was cleared meanwhile. */
async function agentSandbox(request: OnboardingRequest, leasing: OnboardingRun, image: SandboxImage) {
  const { repo } = request;
  const [row] = await db.select().from(repoSettings).where(eq(repoSettings.repo, repo));
  const created = await onboardingSandbox(repo, "agent", image.imageId, secretsFor(repo, parseDetail(row?.onboarding_detail)));
  const run: StartedRun = { ...leasing, sandboxId: created.sandboxId, tokenAt: onboardingRuntime.now().toISOString() };
  if (!(await update(repo, (_r, d) => (sameLeasing(d.run, leasing) ? { detail: { ...d, run } } : null), request))) {
    await terminateSandbox(created.sandboxId);
    return undefined;
  }
  return { run, host: created.host };
}

async function runAgent(request: OnboardingRequest, run: StartedRun, host: JobHost, { commit, committedError }: { commit: string; committedError?: string }) {
  const { repo } = request;
  const limits = config.factory.sandbox;
  const slot = run.slot!;
  try {
    const { harness } = await launchSettings();
    const claudeToken = sandboxRuntime.claudeToken();
    const { choice } = sandboxHarness(harness, sandboxRuntime.driverOf(harness.provider), Boolean(claudeToken), limits.codexModel);
    const [row] = await db.select().from(repoSettings).where(eq(repoSettings.repo, repo));
    const detail = parseDetail(row?.onboarding_detail);
    const githubToken = await sandboxRuntime.githubToken(repo as RepoName);
    const checkout = { commit, branch: `factory/onboarding-base-${randomUUID()}` };
    const setup = { repo, choice, hasClaude: Boolean(claudeToken), codex: { slot, auth: sandboxRuntime.slotAuth(slot) }, githubToken, ingest: null, checkout };
    const outcome = await setupSandbox(host, setup, limits.codexModel);
    await host.run("mkdir", ["-p", BUILD_DIR], { timeoutMs: 30_000 });
    const threadId = await startThread(host, REPO_DIR, ONBOARDING_BRANCH, `Onboard ${repo}`, agentMessage(repo, detail, committedError), outcome.choice, checkout.branch);
    await update(repo, (_r, d) => (d.run?.sandboxId === run.sandboxId ? { detail: { ...d, run: { ...run, threadId } } } : null), request);
    log("onboarding:agent-started", { repo, sandbox: run.sandboxId, threadId, harness: outcome.choice });
    return { repo, agent: threadId };
  } catch (error) {
    if (error instanceof CodexLoginError) await loginFailed(`onboard:${repo}`, error.slot);
    await stopSandbox(repo, run);
    const active = { ...request, agentSandboxId: run.sandboxId };
    const reason = `The onboarding sandbox could not start its agent: ${message(error)}`;
    if (error instanceof PinnedCommitUnavailableError) return { missingPin: { request: active, reason } };
    return fail(repo, reason, undefined, active);
  }
}

async function refreshToken(request: OnboardingRequest, run: StartedRun, host: JobHost) {
  const { repo } = request;
  if (run.tokenAt && Date.now() - Date.parse(run.tokenAt) < TOKEN_REFRESH_MS) return;
  await writeGithubToken(host, await sandboxRuntime.githubToken(repo as RepoName));
  const tokenAt = onboardingRuntime.now().toISOString();
  await update(repo, (_r, d) => (d.run?.sandboxId === run.sandboxId ? { detail: { ...d, run: { ...run, tokenAt } } } : null), request);
}

const overdue = (run: OnboardingRun, limitMs: number) => Date.now() - Date.parse(run.startedAt) > limitMs;

async function setupHeadSha(host: JobHost) {
  const ref = `refs/heads/${ONBOARDING_BRANCH}`;
  const args = ["-C", REPO_DIR, "for-each-ref", "--count=1", "--format=%(refname) %(objecttype) %(objectname)", ref];
  for (let attempt = 0; attempt < 2; attempt++) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<void>((resolve) => { timer = setTimeout(resolve, SETUP_HEAD_LOOKUP_MS); });
    try {
      const read = await Promise.race([host.run("git", args, { timeoutMs: SETUP_HEAD_LOOKUP_MS }), deadline]);
      if (!read) continue;
      const [name, type, sha, extra] = read.stdout.trim().split(" ");
      return name === ref && type === "commit" && extra === undefined ? setupHeadShaSchema.safeParse(sha).data : undefined;
    } catch (error) {
      if (error instanceof HostGoneError) return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
  return undefined;
}

async function advanceAgent(row: RepoSettingsRow, run: StartedRun) {
  const request = { ...row, agentSandboxId: run.sandboxId };
  const failAgent = (reason: string, logText?: string) => fail(row.repo, reason, logText, request);
  const host = modalHost(run.sandboxId);
  const read = await threads.read(run.threadId ?? null, host);
  if (read.state === "running") {
    if (overdue(run, AGENT_GIVE_UP_MS)) {
      await stopSandbox(row.repo, run);
      return failAgent(`The onboarding agent was still running after ${AGENT_GIVE_UP_MS / 60_000} minutes, so the factory stopped it.`);
    }
    await refreshToken(request, run, host);
    return undefined;
  }
  let text: string | null = null;
  try {
    text = await host.readFile(ONBOARDING_RESULT);
  } catch (error) {
    if (!(error instanceof HostGoneError)) throw error;
  }
  const envNames = (parseDetail(row.onboarding_detail).recipe?.env ?? []).map((e) => e.name);
  const said = read.lastMessage ? redact(read.lastMessage, envNames, 15) : undefined;
  let json: unknown;
  try {
    if (text !== null) json = JSON.parse(text);
  } catch {
    await stopSandbox(row.repo, run);
    return failAgent("The onboarding agent's result is not JSON.", said);
  }
  const result = resultSchema.safeParse(json);
  const reportedPr = result.success && "recipe" in result.data ? result.data.prUrl : undefined;
  const prUrl = reportedPr && isRepoPull(reportedPr, row.repo) ? reportedPr : undefined;
  const headSha = prUrl ? await setupHeadSha(host) : undefined;
  await stopSandbox(row.repo, run);
  if (text === null) return failAgent("The onboarding agent ended without writing its result.", said);
  if (!result.success) return failAgent(`The onboarding agent's result has no valid recipe: ${result.error.issues[0]?.path.join(".")} ${result.error.issues[0]?.message}`, said);
  if ("failed" in result.data) return failAgent(`The onboarding agent could not write a recipe: ${redact(result.data.failed, envNames, 5)}`, said);
  const { recipe, checks, summary } = result.data;
  const state = await applyRecipe(recipe, {
    source: "agent",
    request,
    extra: {
      recipePr: prUrl,
      reviewerProbe: prUrl && headSha ? { pr: prUrl, since: onboardingRuntime.now().toISOString(), pending: [...REVIEWERS], headSha } : undefined,
      checks,
      ...(summary && { summary: redact(summary, recipe.env?.map((e) => e.name) ?? [], 5) }),
    },
  });
  if (!state) return { repo: row.repo, skipped: "a newer onboarding was requested" };
  return { repo: row.repo, recipe: "agent", prUrl, state };
}

/** In the sandbox: the token, the clone at origin/main, and the build script started in the background. */
/** `commit` pins the build to that commit instead of the default branch's head. */
export async function startImageBuild(host: JobHost, { repo, recipe, githubToken, checks, commit }: { repo: string; recipe: Recipe; githubToken: string; checks: boolean; commit?: string }) {
  await host.run("mkdir", ["-p", BUILD_DIR], { timeoutMs: 30_000 });
  await writeGithubToken(host, githubToken);
  await host.run("git", ["clone", "--quiet", `https://github.com/${repo}.git`, REPO_DIR], { timeoutMs: 300_000 });
  if (commit) await host.run("git", ["-C", REPO_DIR, "reset", "--quiet", "--hard", commit], { timeoutMs: 60_000 });
  await host.writeFile(BUILD_FILES.script, buildScript(recipe, REPO_DIR, { checks }));
  const code = BUILD_FILES.code;
  await host.run(
    "bash",
    ["-c", `nohup bash -c 'bash ${BUILD_FILES.script} > ${BUILD_FILES.log} 2>&1; echo $? > ${code}.tmp; mv ${code}.tmp ${code}' > /dev/null 2>&1 &`],
    { timeoutMs: 30_000 },
  );
}

export type BuildStatus = { done: false } | { done: true; code: number; log: string };

export async function imageBuildStatus(host: JobHost): Promise<BuildStatus> {
  const code = await host.readFile(BUILD_FILES.code);
  if (code === null) return { done: false };
  return { done: true, code: Number(code.trim()), log: (await host.readFile(BUILD_FILES.log)) ?? "" };
}

/**
 * After a build that exited 0: its commit, the hash of the files its warmKey matches, the check
 * results, then the token and the build files removed and the filesystem snapshotted for good.
 */
export async function finishImageBuild(host: JobHost, sandboxId: string, recipe: Recipe, checks: boolean) {
  const commit = (await host.run("git", ["-C", REPO_DIR, "rev-parse", "HEAD"], { timeoutMs: 30_000 })).stdout.trim();
  const files = (await host.run("git", ["-C", REPO_DIR, "ls-files"], { timeoutMs: 60_000, maxBuffer: 64 * 1024 * 1024 })).stdout
    .split("\n")
    .filter((f) => f && matchesAny(f, warmKeyOf(recipe)))
    .sort();
  const sums = files.length > 0 ? (await host.run("sha256sum", ["--", ...files], { cwd: REPO_DIR, timeoutMs: 60_000 })).stdout : "";
  const results = checks ? parseCheckResults(await host.readFile(BUILD_FILES.checks), recipe) : undefined;
  await host.run("rm", ["-rf", BUILD_DIR, GITHUB_TOKEN_PATH], { timeoutMs: 30_000 });
  const handle = await modal.api.fromId(sandboxId);
  const { imageId } = await handle.snapshotFilesystem({ timeoutMs: 240_000, ttlMs: null });
  return { imageId, commit, warmKeyHash: sha256(sums), checks: results };
}

async function startBuild(row: RepoSettingsRow, image: SandboxImage, commit?: string) {
  const detail = parseDetail(row.onboarding_detail);
  const recipe = detail.recipe;
  if (!recipe) return undefined;
  const buildInput = { recipe, base: baseOf(image) };
  const created = await onboardingSandbox(row.repo, "build", image.imageId, secretsFor(row.repo, detail));
  const now = onboardingRuntime.now().toISOString();
  const run: PlannedBuild = {
    kind: "build", machine: created.machine, sandboxId: created.sandboxId, startedAt: now, tokenAt: now,
    buildInput,
  };
  const checks = await claimBuild(row, run);
  if (checks === undefined) {
    await terminateSandbox(created.sandboxId);
    return undefined;
  }
  try {
    await startImageBuild(created.host, { repo: row.repo, recipe: run.buildInput.recipe, githubToken: await sandboxRuntime.githubToken(row.repo as RepoName), checks, commit });
    log("onboarding:build-started", { repo: row.repo, sandbox: created.sandboxId, checks });
    return { repo: row.repo, build: created.sandboxId };
  } catch (error) {
    return stopBuild(row, run, `The image build could not start: ${message(error)}`);
  }
}

function settleBuild(row: RepoSettingsRow, run: StartedRun, change: Parameters<typeof update>[1]) {
  return update(row.repo, (current, detail) =>
    detail.run?.kind === "build" && detail.run.sandboxId === run.sandboxId ? change(current, detail) : null, row);
}

function queueLatestBuild(recipe: Recipe, detail: OnboardingDetail): Change {
  const { state, missingSecrets } = afterRecipe(recipe, detail);
  return { state, detail: { ...detail, run: undefined, failure: undefined, missingSecrets } };
}

async function stopBuild(row: RepoSettingsRow, run: StartedRun, reason: string, logText?: string) {
  await terminateSandbox(run.sandboxId);
  const settled = await settleBuild(row, run, (current, detail) => detail.recipe && (!run.buildInput || detail.rebuild)
    ? queueLatestBuild(detail.recipe, detail)
    : failedChange(current.onboarding_state, detail, reason, logText));
  if (!settled) return { repo: row.repo, skipped: "the build is no longer current" };
  if (settled.onboarding_state !== "failed") return { repo: row.repo, state: settled.onboarding_state };
  log("onboarding:failed", { repo: row.repo, reason });
  return { repo: row.repo, failed: reason };
}

/** `approvedCommit` is the commit a rollout approved; an image built from any other commit is discarded. */
async function advanceBuild(row: RepoSettingsRow, run: StartedRun, approvedCommit?: string) {
  if (!run.buildInput) return stopBuild(row, run, "The image build's recipe was not recorded. Retry onboarding.");
  const { recipe, base } = run.buildInput;
  const host = modalHost(run.sandboxId);
  const detail = parseDetail(row.onboarding_detail);
  let status: BuildStatus;
  try {
    status = await imageBuildStatus(host);
  } catch (error) {
    if (!(error instanceof HostGoneError)) throw error;
    return stopBuild(row, run, "The image build's sandbox is gone; it may have hit its time limit.");
  }
  if (!status.done) {
    if (overdue(run, BUILD_GIVE_UP_MS)) {
      return stopBuild(row, run, `The image build was still running after ${BUILD_GIVE_UP_MS / 60_000} minutes, so the factory stopped it.`);
    }
    await refreshToken(row, run, host);
    return undefined;
  }
  if (status.code !== 0) {
    const envNames = [...(detail.secretsSet ?? []), ...(recipe.env ?? []).map((e) => e.name)];
    return stopBuild(row, run, `The image build failed: ${BUILD_EXIT[status.code] ?? `the build script exited ${status.code}`}.`, redact(status.log, envNames));
  }
  const finished = await finishImageBuild(host, run.sandboxId, recipe, Boolean(run.checks));
  if (approvedCommit && finished.commit !== approvedCommit) {
    await deleteSnapshot(finished.imageId);
    return stopBuild(row, run, `The image build used ${finished.commit}, not the approved ${approvedCommit}; the image was discarded.`);
  }
  const previous = detail.image?.id;
  const builtAt = onboardingRuntime.now().toISOString();
  const recorded = await settleBuild(row, run, (_current, d) => {
    const next = {
      ...d,
      run: undefined,
      failure: undefined,
      ...(finished.checks && { checks: finished.checks }),
      image: {
        id: finished.imageId,
        builtAt,
        commit: finished.commit,
        base,
        recipeHash: recipeHash(recipe),
        warmKeyHash: finished.warmKeyHash,
      },
    };
    return next.rebuild && next.recipe ? queueLatestBuild(next.recipe, next) : { state: "ready", detail: next };
  });
  await terminateSandbox(run.sandboxId);
  if (!recorded) {
    await deleteSnapshot(finished.imageId);
    return { repo: row.repo, discarded: finished.imageId };
  }
  if (previous && previous !== finished.imageId) await deleteSnapshot(previous).catch((error: unknown) => log("onboarding:image-delete-failed", { repo: row.repo, image: previous, error: message(error) }));
  log("onboarding:image-built", { repo: row.repo, image: finished.imageId, commit: finished.commit.slice(0, 7) });
  return { repo: row.repo, image: finished.imageId, state: recorded.onboarding_state };
}

/** A rebuild of the repo's image from the recipe on its row, wanted by the owner or by a change. */
export async function requestRebuild(repo: string, reason: string) {
  const updated = await update(repo, (row, detail) => rebuildChange(row, detail, reason));
  if (!updated) return { repo, skipped: "no recipe" };
  return { repo, state: updated.onboarding_state, builds: await startBuilds() };
}

const deferMainRecheck = (detail: OnboardingDetail): Change => ({ detail: { ...detail, recheckMain: true } });
const mainWatchPaths = (row: RepoSettingsRow, detail: OnboardingDetail) =>
  detail.mainWatch?.generation === onboardingGeneration(row, detail) ? detail.mainWatch.paths : undefined;
const needsMainBootstrap = (row: RepoSettingsRow, detail: OnboardingDetail) =>
  !detail.mainObservation && detail.recipe !== undefined && row.onboarding_state !== "analyzing" && detail.run?.kind !== "agent";
const canRecheckMain = (row: RepoSettingsRow, detail: OnboardingDetail) =>
  (detail.recheckMain || mainWatchPaths(row, detail)) && !detail.run && row.onboarding_state !== "analyzing";

function sameMainState(row: RepoSettingsRow, current: OnboardingDetail, observedRow: RepoSettingsRow, observed = parseDetail(observedRow.onboarding_detail)) {
  const defaultPhase = row.onboarding_state === "analyzing" ? "pending" : "completed";
  return row.onboarding_state === observedRow.onboarding_state &&
    (current.reviewerProbePolicy?.phase ?? defaultPhase) === (observed.reviewerProbePolicy?.phase ?? defaultPhase) &&
    sameMainObservation(current, observed) &&
    isDeepStrictEqual(current.mainObservation?.agentBaseline, observed.mainObservation?.agentBaseline) &&
    isDeepStrictEqual(mainWatchPaths(row, current), mainWatchPaths(observedRow, observed)) &&
    current.recheckMain === observed.recheckMain && current.recipeSource === observed.recipeSource &&
    isDeepStrictEqual(current.recipe, observed.recipe) && isDeepStrictEqual(current.failure, observed.failure) &&
    isDeepStrictEqual(current.run, observed.run) && isDeepStrictEqual(current.rebuild, observed.rebuild);
}

const sameMainObservation = (current: OnboardingDetail, observed: OnboardingDetail) =>
  current.mainObservation?.accepted.id === observed.mainObservation?.accepted.id;

function rebuildChange(row: RepoSettingsRow, detail: OnboardingDetail, reason: string): Change | null {
  if (!detail.recipe) return null;
  const { state, missingSecrets } = afterRecipe(detail.recipe, detail);
  // A build in flight finishes first; the wanted rebuild then starts from the row's recipe.
  return {
    state: detail.run?.kind === "agent" ? row.onboarding_state : state,
    detail: { ...detail, missingSecrets, rebuild: { reason, at: onboardingRuntime.now().toISOString() } },
  };
}

async function readMainRecipe(repo: string): Promise<MainRecipe> {
  const { commit, ...entry } = await onboardingRuntime.committedRecipe(repo);
  const id = randomUUID();
  const read = (entry: MainRecipeEntry, result: MainRecipe["result"]): MainRecipe => ({ observation: { id, commit, entry }, result });
  switch (entry.kind) {
    case "file": {
      const { text, ...file } = entry;
      return read(file, parseRecipe(text));
    }
    case "missing":
      return read(entry, null);
    case "directory":
      return read(entry, { ok: false, error: `${RECIPE_PATH} is a directory.` });
    case "submodule":
      return read(entry, { ok: false, error: `${RECIPE_PATH} is a submodule. Replace it with a recipe file in this repository.` });
    case "symlink": {
      const { text, ...link } = entry;
      return read(link, text === undefined
        ? { ok: false, error: `${RECIPE_PATH} is a symbolic link that does not resolve to a regular file in this repository. Fix the target or replace the link with a recipe file.` }
        : parseRecipe(text));
    }
  }
}

async function readOnboardingMain(initial: RepoSettingsRow) {
  let observed = initial;
  for (;;) {
    const row = observed;
    const main = await readMainRecipe(row.repo);
    const paths = unregisteredPaths(row, parseDetail(row.onboarding_detail), main.observation.entry);
    if (!paths.length) return { row, ...main };
    const published = await update(row.repo, (current, detail) => {
      if (detail.run?.kind === "agent") return deferMainRecheck(detail);
      if (sameMainState(current, detail, row)) return publishMainWatch(current, detail, paths);
      if (main.result?.ok || unregisteredPaths(current, detail, main.observation.entry).length) throw retryMainRead("onboarding");
      return null;
    }, row);
    if (!published) return { row, ...main };
    if (published.onboarding_detail.run?.kind === "agent") return null;
    observed = published;
  }
}

const invalidMainPrefix = `main's ${RECIPE_PATH} is not a valid recipe: `;
const recipeChangeReason = "the recipe changed on main";
const truncatedPushReason = "a push to main changed more than the factory can list";

function dependencyRebuildReason(recipe: Recipe | undefined, { files, truncated }: RepoPushDetail) {
  if (truncated) return truncatedPushReason;
  if (warmKeyTouched(recipe, files.filter((file) => file !== RECIPE_PATH))) return "dependencies changed on main";
}

async function applyMainRead(observedRow: RepoSettingsRow, read: MainRecipeRead) {
  const { kind, observation, result } = read;
  const observed = parseDetail(observedRow.onboarding_detail);
  const reason = kind === "push" && read.push.truncated ? truncatedPushReason : recipeChangeReason;
  const dependencyReason = kind === "push" ? dependencyRebuildReason(observed.recipe, read.push) : undefined;
  const { entry } = observation;
  const paths = unregisteredPaths(observedRow, observed, entry);
  const bootstrap = needsMainBootstrap(observedRow, observed);
  const watchOnly = bootstrap && (kind === "push"
    ? !pushTouchesMain(read.push, [RECIPE_PATH, ...mainRecipePaths(entry)])
    : !observed.recheckMain);
  const { mainObservation } = observed;
  const baseline = mainObservation?.agentBaseline;
  const matchesBaseline = sameRecipeEntry(entry, baseline);
  const acceptedAgentRecipe = observed.recipeSource === "agent" && observed.recipe !== undefined &&
    observedRow.onboarding_state !== "analyzing" && observed.reviewerProbePolicy?.phase !== "pending";
  const agentBaseline = matchesBaseline && acceptedAgentRecipe && result?.ok !== true ? baseline : undefined;
  const preservesAgentRecipe = agentBaseline !== undefined && (observed.recheckMain === true || result?.ok === false);
  const accepted = mainObservation?.accepted.entry;
  const sameEntry = sameRecipeEntry(entry, accepted);
  const missingWithRecipe = observed.recipe !== undefined && result === null;
  const recoverMissing = missingWithRecipe && observed.failure?.reason.startsWith(invalidMainPrefix) === true;
  const lostWatchedFile = missingWithRecipe && mainWatchPaths(observedRow, observed) !== undefined &&
    (accepted?.kind === "file" || (accepted?.kind === "symlink" && accepted.resolvedSha !== undefined));
  const rebuildForMissing = kind === "push" || recoverMissing || lostWatchedFile;
  const unchangedMissing = missingWithRecipe && sameEntry;
  const compareAgentWatch = !unchangedMissing && acceptedAgentRecipe && !baseline && !observed.failure && !observed.recheckMain;
  const agentWatchChange = compareAgentWatch && !watchOnly && (bootstrap || sameEntry)
    ? await observedPushRecipeChange(observedRow.repo, read) : "unknown";
  const unchangedAgentWatch = compareAgentWatch && (agentWatchChange === "equal" || (sameEntry && agentWatchChange === "unknown"));
  const sameRecipe = result?.ok === true && observed.recipeSource === "committed" && observed.recipe !== undefined &&
    recipeHash(result.recipe) === recipeHash(observed.recipe);
  const unchangedRecipe = sameRecipe && !observed.failure && !dependencyReason &&
    (bootstrap || sameEntry) &&
    (kind === "push" ? !read.push.files.some((file) => pathsTouch(RECIPE_PATH, file)) : !observed.recheckMain);
  const keepRecipe = !recoverMissing && (watchOnly || unchangedAgentWatch || preservesAgentRecipe || unchangedMissing);
  const invalid = !keepRecipe && result?.ok === false ? `${invalidMainPrefix}${result.error}` : undefined;
  const updated = await update(observedRow.repo, (row, current) => {
    const unchanged = sameMainState(row, current, observedRow, observed);
    if (kind === "recheck") {
      if (!canRecheckMain(row, current) || !unchanged) return null;
    } else {
      if (current.run?.kind === "agent") {
        return watchOnly || sameRecipeEntry(entry, current.mainObservation?.agentBaseline) ? null : deferMainRecheck(current);
      }
      if (!unchanged) {
        if (!dependencyReason && observed.run?.kind === "agent" && matchesBaseline && !current.recheckMain && sameMainObservation(current, observed)) return null;
        throw retryMainRead("the push");
      }
    }

    if (paths.length) return publishMainWatch(row, {
      ...current, recheckMain: bootstrap && !keepRecipe && !unchangedRecipe ? true : current.recheckMain,
    }, paths);
    const detail = {
      ...current, mainWatch: undefined, recheckMain: watchOnly && !recoverMissing ? current.recheckMain : undefined,
      mainObservation: { accepted: observation, ...(agentBaseline && { agentBaseline }) },
    };
    if (keepRecipe) return (dependencyReason ? rebuildChange(row, detail, dependencyReason) : null) ?? { detail };
    if (result?.ok) {
      if (unchangedRecipe) return { detail };
      return rebuildChange(row, {
        ...detail,
        ...(!sameRecipe && { recipe: result.recipe, recipeSource: "committed" }),
        failure: undefined,
        reviewerProbePolicy: reviewerPolicyAfterRecipe(detail),
      }, sameRecipe ? reason : recipeChangeReason);
    }
    if (invalid) {
      return failedChange(row.onboarding_state, kind === "recheck" ? { ...detail, rebuild: undefined } : detail, invalid);
    }
    if (!rebuildForMissing || !detail.recipe) return { detail };
    const fallback = detail.failure?.reason.startsWith(invalidMainPrefix) ? { ...detail, failure: undefined } : detail;
    return rebuildChange(row, fallback, reason) ?? { detail: fallback };
  }, observedRow);
  if (paths.length && updated && updated.onboarding_detail.run?.kind !== "agent") {
    return { kind: "published" as const, row: updated };
  }
  const failure = updated?.onboarding_state === "failed" && updated.onboarding_detail.run?.kind !== "agent" ? invalid : undefined;
  if (failure) log("onboarding:failed", { repo: observedRow.repo, reason: failure });
  const observationOnly = !recoverMissing && !dependencyReason &&
    (watchOnly || unchangedAgentWatch || unchangedMissing || (bootstrap && unchangedRecipe));
  return { kind: "settled" as const, updated, failure, observationOnly, preservesAgentRecipe, hasRecipeEntry: result !== null };
}

async function readWatchedMain(initial: RepoSettingsRow, source: MainReadSource) {
  let row = initial;
  for (;;) {
    const applied = await applyMainRead(row, { ...await readMainRecipe(row.repo), ...source });
    if (applied.kind === "settled") return applied;
    row = applied.row;
  }
}

const mainEntryAt = async (repo: RepoName, commit: string): ReturnType<typeof github.fileEntryAt> =>
  /^0+$/.test(commit) ? { kind: "missing" } : github.fileEntryAt(repo, RECIPE_PATH, commit);

async function observedPushRecipeChange(repo: string, read: MainRecipeRead): Promise<RecipeChange> {
  if (read.kind !== "push") return "unknown";
  const { before, after } = read.push;
  if (!before || !after) return "unknown";
  if (before === after) return "equal";
  const name = githubRepoNameSchema.parse(repo);
  const { commit, entry } = read.observation;
  const previous = await mainEntryAt(name, before);
  if (previous.kind === "missing-commit") return "unknown";
  if (sameRecipeEntry(entry, previous)) return "equal";
  if (after === commit) return "different";
  const pushed = await mainEntryAt(name, after);
  return pushed.kind !== "missing-commit" && sameRecipeEntry(entry, pushed) ? "different" : "unknown";
}

async function pushRecipeChange(repo: string, { before, after }: RepoPushDetail): Promise<RecipeChange> {
  if (!before || !after) return "unknown";
  if (before === after) return "equal";
  const name = githubRepoNameSchema.parse(repo);
  const [oldEntry, newEntry] = await Promise.all([mainEntryAt(name, before), mainEntryAt(name, after)]);
  if (newEntry.kind === "missing-commit") {
    if (await github.defaultBranchHead(name) === after) throw newEntry.error;
    return "unknown";
  }
  if (oldEntry.kind === "missing-commit") return "unknown";
  return sameRecipeEntry(oldEntry, newEntry) ? "equal" : "different";
}

function mainRecipePaths(entry: MainRecipeEntry | undefined) {
  if (entry?.kind === "missing") return entry.link?.paths ?? [];
  if (entry?.kind !== "symlink") return [];
  if (entry.paths) return entry.paths;
  if (!entry.target || entry.target.includes("\0") || posix.isAbsolute(entry.target)) return [];
  const path = posix.join(posix.dirname(RECIPE_PATH), entry.target).replace(/\/$/, "");
  return path === "." || path === ".." || path.startsWith("../") ? [] : [path];
}

function sameRecipeEntry(left: MainRecipeEntry, right: MainRecipeEntry | undefined) {
  if (left.kind !== "symlink" || right?.kind !== "symlink") return isDeepStrictEqual(left, right);
  return left.sha === right.sha && left.target === right.target && left.resolvedSha === right.resolvedSha &&
    isDeepStrictEqual(left.nestedLinkShas, right.nestedLinkShas) &&
    isDeepStrictEqual(mainRecipePaths(left), mainRecipePaths(right));
}

const pathsTouch = (path: string, file: string) =>
  file === path || file.startsWith(`${path}/`) || path.startsWith(`${file}/`);

const pushTouchesMain = (push: RepoPushDetail, paths: readonly string[]) =>
  push.truncated || paths.some((path) => push.files.some((file) => pathsTouch(path, file)));

function observedRecipePaths(row: RepoSettingsRow, detail: OnboardingDetail) {
  const { mainObservation } = detail;
  const paths = [RECIPE_PATH, ...(mainWatchPaths(row, detail) ?? [])];
  for (const entry of [mainObservation?.accepted.entry, mainObservation?.agentBaseline]) {
    paths.push(...mainRecipePaths(entry));
  }
  return paths;
}

function unregisteredPaths(row: RepoSettingsRow, detail: OnboardingDetail, entry: MainRecipeEntry) {
  const paths = mainRecipePaths(entry);
  if (!paths.length) return paths;
  const known = new Set(observedRecipePaths(row, detail));
  return paths.filter((path) => !known.has(path));
}

function publishMainWatch(row: RepoSettingsRow, detail: OnboardingDetail, paths: string[]): Change {
  return { detail: {
    ...detail,
    mainWatch: { generation: onboardingGeneration(row, detail), paths: [...(mainWatchPaths(row, detail) ?? []), ...paths] },
  } };
}

/**
 * A push to a registered repo's default branch. One touching the recipe takes main's recipe; one
 * touching its warmKey rebuilds.
 */
export async function repoPushed(push: RepoPushDetail) {
  const [row] = await db.select().from(repoSettings).where(sql`lower(${repoSettings.repo}) = lower(${push.repo})`);
  if (!row?.onboarding_state) return { repo: push.repo, skipped: "not onboarded" };
  const detail = parseDetail(row.onboarding_detail);
  const touchesMain = pushTouchesMain(push, observedRecipePaths(row, detail));
  const agentRunning = detail.run?.kind === "agent";
  const legacyAgent = agentRunning && !detail.mainObservation?.agentBaseline;
  const compareUnwatchedAgent = legacyAgent && !detail.mainObservation && Boolean(push.before && push.after);
  if (!touchesMain && !needsMainBootstrap(row, detail) && !compareUnwatchedAgent) {
    if (agentRunning) return { repo: row.repo, skipped: "the onboarding agent is still running" };
    const reason = dependencyRebuildReason(detail.recipe, push);
    if (!detail.recipe || !reason) return { repo: row.repo, skipped: "nothing the warm image depends on changed" };
    return requestRebuild(row.repo, reason);
  }
  if (legacyAgent) {
    const change = await pushRecipeChange(row.repo, push);
    if (change === "equal" || (!touchesMain && change === "unknown")) return { repo: row.repo, skipped: "the onboarding agent is still running" };
    const queued = await update(row.repo, (_row, current) => {
      if (current.run?.kind === "agent" && current.mainObservation?.agentBaseline) throw retryMainRead("the push");
      return deferMainRecheck(current);
    }, row);
    return queued ? { repo: row.repo, deferred: mainRecheckDeferred }
      : { repo: row.repo, skipped: "a newer onboarding was requested" };
  }
  const { updated, failure, observationOnly } = await readWatchedMain(row, { kind: "push", push });
  if (!updated) return { repo: row.repo, skipped: agentRunning ? "the onboarding agent is still running" : "the main recipe no longer applies" };
  if (updated.onboarding_detail.run?.kind === "agent") return { repo: row.repo, deferred: mainRecheckDeferred };
  if (failure) return { repo: row.repo, failed: failure };
  if (observationOnly) return { repo: row.repo, skipped: "nothing the warm image depends on changed" };
  if (!updated.onboarding_detail.recipe) return { repo: row.repo, skipped: "no recipe yet" };
  return { repo: row.repo, state: updated.onboarding_state, builds: await startBuilds() };
}

async function recheckMainRecipe(row: RepoSettingsRow) {
  const { updated, failure, observationOnly, preservesAgentRecipe, hasRecipeEntry } = await readWatchedMain(row, { kind: "recheck" });
  if (!hasRecipeEntry || observationOnly || preservesAgentRecipe) return;
  if (!updated) return { repo: row.repo, skipped: "the main recipe no longer applies" };
  if (failure) return { repo: row.repo, failed: failure };
  return { repo: row.repo, state: updated.onboarding_state };
}

const buildRunsOn = (machineId: string, rows: readonly RepoSettingsRow[]) =>
  rows.some((r) => parseDetail(r.onboarding_detail).run?.kind === "build" && parseDetail(r.onboarding_detail).run?.machine === machineId);

/**
 * The next build this machine may start, one at a time: a repo waiting for its first or a wanted
 * image, else, lazily, a ready repo whose image no longer fits the base image.
 */
export async function startBuilds({ only }: { only?: readonly string[] } = {}) {
  const machine = await thisMachine();
  const rows = await db.select().from(repoSettings).where(onlyRepos(only)).orderBy(asc(repoSettings.onboarding_at));
  if (buildRunsOn(machine.id, rows)) return undefined;
  const base = launchable();
  if ("problem" in base) return undefined;
  const ready = (r: RepoSettingsRow) => {
    const d = parseDetail(r.onboarding_detail);
    return r.enabled && d.recipe && !d.run && !d.recheckMain && !mainWatchPaths(r, d) && (d.missingSecrets ?? []).length === 0;
  };
  let next = rows.find((r) => ready(r) && (r.onboarding_state === "building" || r.onboarding_state === "rebuilding"));
  if (!next) {
    const stale = rows.find((r) => {
      const image = parseDetail(r.onboarding_detail).image;
      return ready(r) && r.onboarding_state === "ready" && image && imageOutdated(image, baseOf(base.image));
    });
    if (stale) {
      const reason = imageOutdated(parseDetail(stale.onboarding_detail).image!, baseOf(base.image))!;
      next = (await update(stale.repo, (_r, d) => ({ state: "rebuilding", detail: { ...d, rebuild: { reason, at: onboardingRuntime.now().toISOString() } } }), stale)) ?? undefined;
    }
  }
  return next ? startBuild(next, base.image) : undefined;
}

/**
 * A rollout-approved rebuild of one repo's warm image at `commit`, while runner admission is held.
 * It starts or advances only that repo's build: no agent run, no other repo, no lazy rebuild, and
 * nothing it finishes starts other work. Done once the repo's image is from `commit` and fits the base.
 */
export async function advanceApprovedBuild(repo: string, commit: string) {
  const machine = await thisMachine();
  const [row] = await db.select().from(repoSettings).where(sql`lower(${repoSettings.repo}) = lower(${repo})`);
  if (!row) return { repo, refused: "not a registered repository" };
  const detail = parseDetail(row.onboarding_detail);
  const run = detail.run;
  if (run?.kind === "agent") return { repo: row.repo, waiting: "its onboarding agent is running" };
  if (run) {
    if (!hasSandbox(run) || run.machine !== machine.id) return { repo: row.repo, waiting: `a build on ${run.machine} is in flight` };
    if (advancing.has(row.repo)) return { repo: row.repo, waiting: "the build is being advanced" };
    advancing.add(row.repo);
    try {
      return (await advanceBuild(row, run, commit)) ?? { repo: row.repo, building: run.sandboxId };
    } finally {
      advancing.delete(row.repo);
    }
  }
  const base = launchable();
  if ("problem" in base) return { repo: row.repo, waiting: base.problem };
  if (detail.image?.commit === commit && !imageOutdated(detail.image, baseOf(base.image))) return { repo: row.repo, built: commit, image: detail.image.id };
  if (row.onboarding_state === "failed") return { repo: row.repo, refused: `its last build failed: ${detail.failure?.reason ?? "no reason recorded"}` };
  if (!row.enabled || !detail.recipe || (detail.missingSecrets ?? []).length > 0) return { repo: row.repo, refused: "it has no buildable recipe" };
  // Reading main's recipe is ordinary onboarding work, so a held fleet cannot settle it.
  if (detail.recheckMain || mainWatchPaths(row, detail)) return { repo: row.repo, refused: "its recipe on main is still to be read; release to let onboarding read it" };
  if (buildRunsOn(machine.id, await db.select().from(repoSettings))) return { repo: row.repo, waiting: "another build runs on this machine" };
  const wanted = await update(row.repo, (_r, d) => (d.run ? null : { state: "rebuilding", detail: { ...d, rebuild: { reason: `rollout approved ${commit.slice(0, 7)}`, at: onboardingRuntime.now().toISOString() } } }), row);
  if (!wanted) return { repo: row.repo, waiting: "a run started meanwhile" };
  return (await startBuild(wanted, base.image, commit)) ?? { repo: row.repo, waiting: "another machine took the build" };
}

/** Regressions name their own repos, so rows a test branch copied from a real database never take part. */
const onlyRepos = (only: readonly string[] | undefined) => (only ? inArray(repoSettings.repo, [...only]) : undefined);

/** Sandboxes the last reap found with no row pointing at them; a second sighting ends them. */
let suspects = new Set<string>();

async function reapOnboarding(rows: readonly RepoSettingsRow[]) {
  const machine = await thisMachine();
  const listed = await modal.api.list(config.factory.sandbox.appName, ONBOARDING_TAGS(machine.id));
  const owned = new Set(rows.map((r) => parseDetail(r.onboarding_detail).run?.sandboxId).filter(Boolean));
  const orphans = listed.map((s) => s.sandboxId).filter((id) => !owned.has(id));
  const ended = orphans.filter((id) => suspects.has(id));
  for (const id of ended) await terminateSandbox(id);
  suspects = new Set(orphans.filter((id) => !ended.includes(id)));
  return ended;
}

async function probeReviewers(rows: readonly RepoSettingsRow[]) {
  const graceMs = config.factory.noCiGraceMinutes * 60_000;
  const results: unknown[] = [];
  for (const row of rows) {
    const probe = parseDetail(row.onboarding_detail).reviewerProbe;
    if (!probe) continue;
    try {
      const requestedAt = onboardingRuntime.now().getTime();
      const report = isRepoPull(probe.pr, row.repo)
        ? await onboardingRuntime.reviewersRan(probe.pr, { ref: ONBOARDING_BRANCH, sha: probe.headSha }) : undefined;
      const ran = report?.ran ?? [];
      const absentIsFinal = report?.complete === true && requestedAt - Date.parse(probe.since) >= graceMs;
      const settled = (reviewer: Reviewer) => absentIsFinal || ran.includes(reviewer);
      if (report && !report.limit && !probe.pending.some(settled)) continue;
      const set = await db.transaction(async (tx) => {
        const [current] = await tx.select().from(repoSettings).where(eq(repoSettings.repo, row.repo)).for("update");
        if (!current) return undefined;
        const detail = parseDetail(current.onboarding_detail);
        const active = detail.reviewerProbe;
        if (!sameOnboarding(current, detail, row) || active?.pr !== probe.pr || active.since !== probe.since || active.headSha !== probe.headSha) return undefined;
        if (!report) {
          await tx.update(repoSettings).set({ onboarding_detail: { ...detail, reviewerProbe: undefined } }).where(eq(repoSettings.repo, row.repo));
          return undefined;
        }
        if (report.limit) {
          await tx.update(repoSettings).set({
            onboarding_detail: { ...detail, reviewerProbe: undefined, reviewerProbeLimit: report.limit },
          }).where(eq(repoSettings.repo, row.repo));
          return { requiredReviewers: current.required_reviewers, limit: report.limit };
        }
        const pending = active.pending.filter((reviewer) => !settled(reviewer));
        if (pending.length === active.pending.length) return undefined;
        let required = [...current.required_reviewers];
        for (const reviewer of active.pending) {
          if (ran.includes(reviewer)) {
            if (!required.includes(reviewer)) required.push(reviewer);
          } else if (reviewer === "bugbot" && absentIsFinal) {
            required = required.filter((name) => name !== reviewer);
          }
        }
        await tx.update(repoSettings).set({
          required_reviewers: required,
          onboarding_detail: { ...detail, reviewerProbe: pending.length ? { ...active, pending } : undefined },
        }).where(eq(repoSettings.repo, row.repo));
        return { requiredReviewers: required };
      });
      if (!set) continue;
      log("onboarding:reviewers", { repo: row.repo, ...set, pr: probe.pr });
      results.push({ repo: row.repo, ...set });
    } catch (error) {
      results.push({ repo: row.repo, error: message(error) });
    }
  }
  return results;
}

const advancing = new Set<string>();
const REAP_EVERY_MS = 5 * 60_000;
let lastReap = 0;

/** The timer's onboarding pass: this machine's runs move on, then a build starts if one is due. */
export async function advanceOnboarding({ only }: { only?: readonly string[] } = {}) {
  const machine = await thisMachine();
  const rows = await db
    .select()
    .from(repoSettings)
    .where(
      and(
        sql`(${repoSettings.onboarding_detail} ?| array['run', 'reviewerProbe', 'bugbotProbe', 'recheckMain', 'mainWatch'] or ${repoSettings.onboarding_state} in ('building', 'rebuilding', 'ready'))`,
        onlyRepos(only),
      ),
    );
  const results: unknown[] = await probeReviewers(rows);
  for (const row of rows) {
    const detail = parseDetail(row.onboarding_detail);
    if (canRecheckMain(row, detail)) {
      try {
        const outcome = await recheckMainRecipe(row);
        if (outcome) results.push(outcome);
      } catch (error) {
        results.push({ repo: row.repo, error: message(error) });
      }
      continue;
    }
    const { run } = detail;
    if (run && !hasSandbox(run)) {
      // This runner's own run waits for its intent's retry; another runner's is given up on.
      const mine = run.machine === machine.id;
      if (mine ? !leftBehind(row.repo, run, machine.id) : !overdue(run, LEASING_GIVE_UP_MS)) continue;
      const cleared = mine
        ? await clearLeasing(row, run)
        : await clearLeasing(row, run, "The onboarding run stopped before its sandbox was created; retry it.");
      if (cleared) {
        log("onboarding:leasing-abandoned", { repo: row.repo, slot: run.slot, machine: run.machine, retried: mine });
        results.push({ repo: row.repo, released: run.slot });
      }
      continue;
    }
    if (!run || run.machine !== machine.id || advancing.has(row.repo)) continue;
    advancing.add(row.repo);
    try {
      const outcome = run.kind === "agent" ? await advanceAgent(row, run) : await advanceBuild(row, run);
      if (outcome) results.push(outcome);
    } catch (error) {
      results.push({ repo: row.repo, error: message(error) });
    } finally {
      advancing.delete(row.repo);
    }
  }
  const started = await startBuilds({ only });
  const reapDue = (rows.length > 0 || suspects.size > 0) && Date.now() - lastReap >= REAP_EVERY_MS;
  const reaped = reapDue ? await reapOnboarding(await db.select().from(repoSettings)) : [];
  if (reapDue) lastReap = Date.now();
  return { ...(results.length > 0 && { advanced: results }), ...(started && { started }), ...(reaped.length > 0 && { reaped }) };
}
