import "./test-guard";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { eq, inArray, like, sql } from "drizzle-orm";
import { installationTokens } from "../lib/github/app";
import { pullsClient } from "../lib/github/pulls";
import type { OnboardingDetail } from "../lib/onboarding";
import type { Reviewer } from "../lib/reviewers";
import { repoPushDetailSchema } from "../lib/webhooks";
import { fake, fakeModal, sandboxes, type FakeSandbox } from "./fake-modal";
import { recipeGitFixture, type FixtureEntry, type FixtureSnapshot } from "./onboarding-git-fixture";
import { serve } from "./serve";

const { db } = await import("../db/client");
const { codexSlotLeases, intents, jobs, repoSettings } = await import("../db/schema");
type RepoRow = typeof repoSettings.$inferSelect;
const { linearJob } = await import("./fixtures");
const { jobId } = await import("../lib/sources/shapes");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { modal } = await import("../lib/modal-host");
const recipes = await import("../lib/recipe");
const { recipeHash, sha256 } = await import("../lib/recipe-hash");
const onboarding = await import("../lib/onboarding");
const actions = await import("../lib/repo-onboarding");
const { saveRepository, writeRepository } = await import("../lib/repositories");
const { pinnedVersions, REPO_DIR, GITHUB_TOKEN_PATH } = await import("../lib/sandbox");
const { githubPushIntent } = await import("../lib/webhooks");
const { config } = await import("../runner/ops");
const { threads } = await import("../runner/threads");
const { sandboxRuntime } = await import("../runner/sandbox");
const { launchInSandboxes, sandboxStart } = await import("../runner/launch");
const runner = await import("../runner/onboarding");
const { ORPHAN_LEASE_MS, releaseOrphanLeases } = await import("../runner/lifecycle");

modal.api = fakeModal;

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;
const owner = { email: OWNER, emailVerified: true };
const stamp = Date.now();
const NS = `test-onb-${stamp}`;
// The test branch copies a real database, whose repos must never take this machine's build slot.
const ours = async () => (await db.select({ repo: repoSettings.repo }).from(repoSettings).where(like(repoSettings.repo, `${NS}/%`))).map((r) => r.repo);
const { parseRecipe, buildScript, warmKeyTouched, BUILD_FILES } = recipes;

// The recipe schema.
const valid = { system: ["libvips-dev"], runtimes: { node: "22", bun: "1.4.4" }, setup: ["bun install --frozen-lockfile"], checks: { test: "bun test", lint: "bun run lint" } };
const parsed = parseRecipe(JSON.stringify(valid));
assert.ok(parsed.ok, "a plain recipe parses");
assert.deepEqual(parseRecipe("{"), { ok: false, error: ".factory/setup.json is not valid JSON." });
assert.match((parseRecipe(JSON.stringify({ ...valid, services: ["postgres"] })) as { error: string }).error, /services, which the factory does not run yet/, "services are refused by name");
assert.equal(parseRecipe(JSON.stringify({ ...valid, system: ["libvips-dev; rm -rf /"] })).ok, false, "an apt name that is not one is refused");
assert.equal(parseRecipe(JSON.stringify({ ...valid, runtimes: { node: "latest" } })).ok, false, "a runtime pin is a version");
assert.equal(parseRecipe(JSON.stringify({ ...valid, checks: { e2e: "x" } })).ok, false, "only the four checks");
assert.equal(parseRecipe(JSON.stringify({ ...valid, env: [{ name: "BAD-NAME", purpose: "", required: true }] })).ok, false, "env names are identifiers");
assert.equal(parseRecipe(JSON.stringify({ checks: {} })).ok, false, "setup is required");
const recipe = parsed.ok ? parsed.recipe : assert.fail();
assert.equal(recipeHash(recipe), recipeHash(JSON.parse(JSON.stringify({ checks: valid.checks, setup: valid.setup, runtimes: { bun: "1.4.4", node: "22" }, system: valid.system }))), "key order does not change the hash");
assert.notEqual(recipeHash(recipe), recipeHash({ ...recipe, setup: ["bun install"] }));
assert.equal(warmKeyTouched(recipe, ["src/a.ts"]), false);
assert.equal(warmKeyTouched(recipe, ["apps/web/bun.lock"]), true, "the default warmKey covers lockfiles in any directory");
assert.equal(warmKeyTouched(recipe, [".factory/setup.json"]), true, "the recipe itself always counts");
assert.equal(warmKeyTouched({ ...recipe, warmKey: ["deps/**"] }, ["bun.lock"]), false, "a recipe's own warmKey replaces the defaults");
assert.equal(warmKeyTouched({ ...recipe, warmKey: ["deps/**"] }, ["deps/x.txt"]), true);
const script = buildScript(recipe, "/work/repo", { checks: true });
assert.match(script, /apt-get install -y --no-install-recommends libvips-dev \|\| exit 10/);
assert.match(script, new RegExp(`echo ${Buffer.from("bun install --frozen-lockfile").toString("base64")} \\| base64 -d\\)" \\|\\| exit 20`), "setup commands travel base64 encoded and stop the build");
assert.match(script, /printf '%s\\t%s\\n' test \$\? >> \/work\/onboarding\/checks.tsv/, "checks record their exit codes");
assert.doesNotMatch(buildScript(recipe, "/work/repo", { checks: false }), /checks.tsv/, "a plain build runs no checks");
assert.deepEqual(recipes.parseCheckResults("test\t0\nlint\t1\nbogus\t0\n", recipe), [
  { name: "test", command: "bun test", ok: true },
  { name: "lint", command: "bun run lint", ok: false, note: "exited 1" },
]);
// A Python pin installs that version and fails the build when python3 is still another one. Fakes stand in for every installer.
const pyBin = mkdtempSync(join(tmpdir(), "onb-python-"));
const fakeTool = (name: string, body: string) => writeFileSync(join(pyBin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
fakeTool("python3", `cat ${pyBin}/version`);
fakeTool("uv", `echo "uv $*" >> ${pyBin}/calls; if [ "$1 $2" = "python find" ]; then echo /opt/uv-python/cpython/bin/python3; fi`);
fakeTool("apt-get", `echo "apt-get $*" >> ${pyBin}/calls`);
fakeTool("ln", `echo "ln $*" >> ${pyBin}/calls`);
const buildWithPython = (installed: string) => {
  writeFileSync(join(pyBin, "version"), `Python ${installed}\n`);
  writeFileSync(join(pyBin, "calls"), "");
  const result = spawnSync("bash", ["-c", buildScript({ runtimes: { python: "3.12" }, setup: ["true"], checks: {} }, pyBin, { checks: false })], {
    env: { ...process.env, PATH: `${pyBin}:/usr/bin:/bin` },
    encoding: "utf8",
  });
  return { code: result.status, calls: readFileSync(join(pyBin, "calls"), "utf8"), out: result.stdout };
};
const pinned = buildWithPython("3.12.4");
assert.deepEqual([pinned.code, pinned.calls], [0, ""], "the pinned Python already there installs nothing");
const stale = buildWithPython("3.11.2");
assert.match(stale.calls, /^uv python install 3\.12$/m, "another Python installs the pin with uv");
assert.match(stale.calls, /^ln -sf \/opt\/uv-python\/cpython\/bin\/python3 \/usr\/local\/bin\/python3$/m, "and puts it first on PATH");
assert.doesNotMatch(stale.calls, /apt-get/, "not Debian's python3");
assert.equal(stale.code, 13, "a build whose python3 is still not the pin fails");
assert.match(stale.out, /python3 is Python 3\.11\.2, not the pinned 3\.12/);
assert.equal(buildWithPython("3.120.1").code, 13, "3.120 is not 3.12");
assert.equal(recipes.BUILD_EXIT[13], "installing the pinned Python failed");
const leaky = "DATABASE_URL=postgres://u:hunter2@h/db\nAuthorization: Bearer abcdefghijklmnop\nghp_abcdefghijklmnopqrstuvwxyz0123\nok line";
const redacted = recipes.redact(leaky, ["DATABASE_URL"]);
assert.ok(!/hunter2|abcdefghijklmnop|ghp_/.test(redacted), redacted);
assert.match(redacted, /ok line/);

// Names and image choice.
assert.equal(onboarding.modalSecretName("Ski043/Factory.Demo"), "mf-repo-ski043-factory-demo");
assert.ok(onboarding.modalSecretName(`a/${"x".repeat(100)}`).length <= 64);
const pins = config.factory.sandbox;
const baseImage = { imageId: "im-base", t3Version: pins.t3Version, versions: pinnedVersions(pins), factoryCommit: "abc", builtAt: "2026-10-27T10:00:00.000Z" };
const base = { versions: pinnedVersions(pins), builtAt: baseImage.builtAt };
const warmImage = { id: "im-warm-1", builtAt: "2026-10-27T11:00:00.000Z", commit: "c0ffee0", base, recipeHash: recipeHash(recipe), warmKeyHash: "w" };
const repoRow = (repo: string, state: RepoRow["onboarding_state"], detail: OnboardingDetail = {}): RepoRow => ({
  repo,
  display_name: null,
  is_default: false,
  enabled: true,
  provider: null,
  execution: null,
  autonomy: "off",
  protected_paths: null,
  max_changed_lines: null,
  required_reviewers: ["bugbot"],
  onboarding_state: state,
  onboarding_detail: detail,
  onboarding_started_at: null,
  onboarding_at: null,
  updated_at: new Date(),
  updated_by: "test",
});
assert.deepEqual(onboarding.repoImage(repoRow("a/legacy", null), base), { kind: "base" }, "a repo from before onboarding launches from the base image");
assert.deepEqual(onboarding.repoImage(repoRow("a/b", "ready", { image: warmImage }), base), { kind: "warm", imageId: "im-warm-1" });
assert.deepEqual(onboarding.repoImage(repoRow("a/b", "rebuilding", { image: warmImage }), base), { kind: "warm", imageId: "im-warm-1" }, "the old image serves while a new one builds");
assert.deepEqual(onboarding.repoImage(repoRow("a/b", "failed", { image: warmImage }), base), { kind: "warm", imageId: "im-warm-1" }, "and after a rebuild failed");
const repinned = { ...base, versions: { ...base.versions, codex: "9.9.9" } };
assert.match((onboarding.repoImage(repoRow("a/b", "ready", { image: warmImage }), repinned) as { outdated: string }).outdated, /Codex .+ → 9\.9\.9/, "a base pin change makes it outdated");
assert.equal(onboarding.repoImage(repoRow("a/b", "ready", { image: warmImage }), { ...base, builtAt: "later" }).kind, "base", "so does a rebuilt base image");
assert.deepEqual(onboarding.repoImage(repoRow("a/b", "analyzing"), base), { kind: "blocked", reason: "a/b is not onboarded yet (analyzing)" });
assert.equal(onboarding.repoImage(repoRow("a/b", "needs_input"), base).kind, "blocked");
const start = sandboxStart(repoRow("a/b", "ready", { image: warmImage, recipe, secretsSet: ["API_KEY"] }), baseImage);
assert.deepEqual(start, { imageId: "im-warm-1", warm: { setup: recipe.setup }, namedSecrets: ["mf-repo-a-b"] }, "a warm launch has the repo set up and its secret attached");
assert.deepEqual(sandboxStart(repoRow("a/b", "ready", { image: warmImage }), { ...baseImage, builtAt: "later" }), { imageId: "im-base", namedSecrets: [], outdated: "the base image was rebuilt since" });
assert.deepEqual(onboarding.afterRecipe({ ...recipe, env: [{ name: "K", purpose: "p", required: true }] }, {}), { state: "needs_input", missingSecrets: ["K"] });
assert.deepEqual(onboarding.afterRecipe({ ...recipe, env: [{ name: "K", purpose: "p", required: false }] }, {}), { state: "building", missingSecrets: [] }, "an optional env var never blocks");
assert.deepEqual(onboarding.afterRecipe(recipe, { image: warmImage }), { state: "rebuilding", missingSecrets: [] });

// The push webhook names the repo and what changed.
const push = githubPushIntent("push", {
  ref: "refs/heads/main",
  after: "abc",
  repository: { default_branch: "main", full_name: "o/r" },
  commits: [{ added: ["a"], modified: ["bun.lock"], removed: [] }, { modified: ["bun.lock", ".factory/setup.json"] }],
});
assert.deepEqual(push && { ...push, detail: JSON.parse(push.detail!) }, { kind: "repo_push", key: "repo-push:o/r:abc", detail: { repo: "o/r", after: "abc", files: ["a", "bun.lock", ".factory/setup.json"] } });
assert.equal(githubPushIntent("push", { ref: "refs/heads/feature", repository: { default_branch: "main", full_name: "o/r" } }), null);
const pushFlags = (body: Record<string, unknown>) => {
  const intent = githubPushIntent("push", { ref: "refs/heads/main", after: "def", repository: { default_branch: "main", full_name: "o/r" }, ...body });
  return Boolean(JSON.parse(intent!.detail!).truncated);
};
const srcCommits = (n: number) => Array.from({ length: n }, (_, i) => ({ modified: [`src/${i}.ts`] }));
assert.equal(pushFlags({ commits: srcCommits(19) }), false, "a push GitHub lists in full names its files");
assert.equal(pushFlags({ commits: srcCommits(20) }), true, "a push with as many commits as GitHub lists may hide a lockfile, so it counts as touching everything");
assert.equal(pushFlags({ commits: srcCommits(3), size: 40 }), true, "so does one whose size says commits were left out");
assert.equal(pushFlags({ commits: srcCommits(3), distinct_size: 25 }), true);
assert.equal(pushFlags({ commits: srcCommits(1), forced: true }), true, "and a forced push, whose commits say nothing of what it rewound");

// Runner wiring, as the sandbox regressions do it.
const events: { event: string; detail: Record<string, unknown> }[] = [];
const slotA = `/tmp/onb-slot-a-${stamp}`;
const slotB = `/tmp/onb-slot-b-${stamp}`;
Object.assign(sandboxRuntime, {
  image: () => baseImage,
  claudeToken: () => undefined,
  modalToken: () => true,
  githubToken: async () => "ghs_fake_installation_token",
  slots: () => [slotA],
  slotAuth: (s: string) => `{"slot":"${s}"}`,
  driverOf: (provider: string) => provider,
  log: (event: string, detail: Record<string, unknown>) => void events.push({ event, detail }),
  slotHealthPath: join(mkdtempSync(join(tmpdir(), "onb-slot-health-")), "codex-slots.json"),
});
const committed: Record<string, string | null> = {};
const readGitHubMain = runner.onboardingRuntime.committedRecipe;
const fixtureCommit = "e".repeat(40);
const setupCommit = "a".repeat(40);
const setupRef = "refs/heads/factory/onboarding";
const recipeFile = (text: string | null): Awaited<ReturnType<typeof readGitHubMain>> =>
  text === null ? { kind: "missing", commit: fixtureCommit } : { kind: "file", sha: sha256(text), text, commit: fixtureCommit };
runner.onboardingRuntime.committedRecipe = async (repo) => recipeFile(committed[repo] ?? null);
const reviewerRuns = new Map<string, Reviewer[]>();
runner.onboardingRuntime.reviewersRan = async (prUrl) => ({ ran: reviewerRuns.get(prUrl) ?? [], complete: true });
let threadState: "running" | "stopped" = "running";
threads.read = async () => ({ state: threadState, status: null, lastMessage: "I wrote the recipe." });
fake.answer = (sandbox, argv) => {
  const line = argv.join(" ");
  if (argv[0] === "rm") {
    for (const path of argv.slice(2)) for (const file of [...sandbox.files.keys()]) if (file === path || file.startsWith(`${path}/`)) sandbox.files.delete(file);
    return {};
  }
  if (line.startsWith("t3 thread start")) return { stdout: '{"threadId":"thread-onb"}' };
  if (line === `git -C ${REPO_DIR} for-each-ref --count=1 --format=%(refname) %(objecttype) %(objectname) ${setupRef}`) return { stdout: `${setupRef} commit ${setupCommit}\n` };
  if (line === `git -C ${REPO_DIR} rev-parse HEAD`) return { stdout: "abc1234def\n" };
  if (line === `git -C ${REPO_DIR} ls-files`) return { stdout: "bun.lock\npackage.json\nsrc/a.ts\n" };
  if (argv[0] === "sha256sum") return { stdout: argv.slice(2).map((f) => `aa  ${f}`).join("\n") };
  if (line === "claude plugin list --json") return { stdout: "[]" };
  return {};
};
const row = async (repo: string) => (await db.select().from(repoSettings).where(eq(repoSettings.repo, repo)))[0]!;
const detail = async (repo: string) => onboarding.parseDetail((await row(repo)).onboarding_detail);
const sandboxOf = (id: string | undefined) => sandboxes.get(id!) as FakeSandbox;
const insert = (repo: string, state: RepoRow["onboarding_state"], d: OnboardingDetail = {}) =>
  db.insert(repoSettings).values({ repo, enabled: true, onboarding_state: state, onboarding_detail: d, onboarding_at: new Date(), updated_at: new Date(), updated_by: "test" });
const restoreLegacyAgentRow = (repo: string) => db.update(repoSettings)
  .set({ onboarding_detail: sql`${repoSettings.onboarding_detail} - 'mainObservation'` })
  .where(eq(repoSettings.repo, repo));
const finishBuild = (repo: string, code: number, log = "") =>
  detail(repo).then((d) => {
    const box = sandboxOf(d.run?.sandboxId);
    box.files.set(BUILD_FILES.log, log);
    box.files.set(BUILD_FILES.checks, "test\t0\nlint\t1\n");
    box.files.set(BUILD_FILES.code, `${code}\n`);
    return box;
  });

const COMMITTED = `${NS}/committed`;
const AGENT = `${NS}/agent`;
const BROKEN = `${NS}/broken`;
const LAUNCH = `${NS}/launch`;
const jobIds = [`onb-${stamp}-warm`, `onb-${stamp}-old`, `onb-${stamp}-wait`, `onb-${stamp}-race`];
const VALUE = `s3cr3t-value-${stamp}`;
const logged: string[] = [];
const realLog = console.log;
const realError = console.error;

try {
  // Add repository: owner only, only what the App reaches and nothing registered, then the row, its intent and its label.
  await insert(`${NS}/taken`, null);
  const installable = { repos: [{ repo: `${NS}/taken`, private: false, description: null }, { repo: `${NS}/fresh`, private: true, description: "d" }], manageUrl: "https://github.com/settings/installations/1" };
  const labels: unknown[] = [];
  const addDeps = (user: typeof owner | null = owner) => ({
    user: async () => user,
    registry: async () => db.select().from(repoSettings),
    installable: async () => installable,
    create: (repo: string, by: string, setup: "cloud" | "local") => actions.writeNewRepository(db, repo, by, new Date(), setup),
    syncLabels: async (groups: unknown) => (labels.push(groups), { created: [], problems: [] }),
  });
  for (const user of [null, { email: "x@example.com", emailVerified: true }]) {
    assert.equal((await actions.listAddable(addDeps(user))).ok, false, "only the owner lists");
    assert.equal((await actions.addRepository(addDeps(user), { repo: `${NS}/fresh` })).ok, false, "or adds");
  }
  const listed = await actions.listAddable(addDeps());
  assert.deepEqual(listed.ok && listed.repos.map((r) => r.repo), [`${NS}/fresh`], "registered repos are left out");
  assert.equal(listed.ok && listed.manageUrl, "https://github.com/settings/installations/1");
  assert.match(JSON.stringify(await actions.addRepository(addDeps(), { repo: `${NS}/taken` })), /already registered/);
  assert.match(JSON.stringify(await actions.addRepository(addDeps(), { repo: `${NS}/unreachable` })), /cannot reach/);
  assert.deepEqual(await actions.addRepository(addDeps(), { repo: `${NS}/fresh` }), { ok: true });
  const fresh = await row(`${NS}/fresh`);
  assert.deepEqual([fresh.enabled, fresh.is_default, fresh.onboarding_state, fresh.updated_by], [true, false, "analyzing", OWNER]);
  const freshIntents = await db.select().from(intents).where(eq(intents.detail, `${NS}/fresh`));
  assert.deepEqual(freshIntents.map((i) => i.kind), ["onboard_repo"], "a runner is asked to onboard it");
  assert.deepEqual(labels, [[{ group: "Repository", children: ["fresh"] }]], "its Repository label child is added");

  installable.repos.push({ repo: `${NS}/local`, private: true, description: null });
  assert.deepEqual(await actions.addRepository(addDeps(), { repo: `${NS}/local`, setup: "local" }), { ok: true });
  const local = await row(`${NS}/local`);
  assert.deepEqual([local.enabled, local.execution, local.onboarding_state, local.onboarding_started_at], [true, "local", null, null], "local-first skips cloud onboarding and runs locally");
  assert.equal(onboarding.parseDetail(local.onboarding_detail).localCheckout?.state, "preparing");
  const localIntents = await db.select().from(intents).where(eq(intents.detail, `${NS}/local`));
  assert.deepEqual(localIntents.map((i) => i.kind), ["prepare_repo_checkout"], "a runner is asked to prepare its checkout");
  assert.deepEqual(labels.at(-1), [{ group: "Repository", children: ["local"] }], "a local-first repo gets its label too");

  // A committed recipe skips the agent: the build validates it and its checks run.
  committed[COMMITTED] = JSON.stringify(valid);
  await insert(COMMITTED, "analyzing");
  const begun = await runner.onboardRepo(COMMITTED);
  assert.equal((begun as { recipe?: string }).recipe, "committed", JSON.stringify(begun));
  let d = await detail(COMMITTED);
  assert.equal((await row(COMMITTED)).onboarding_state, "building");
  assert.deepEqual([d.recipeSource, d.run?.kind, d.run?.checks, d.run?.machine], ["committed", "build", true, TEST_MACHINE_ID]);
  const builder = sandboxOf(d.run?.sandboxId);
  assert.ok(!builder.execs.some((e) => e.argv[0] === "t3"), "no agent thread for a committed recipe");
  assert.equal(builder.spec!.imageId, "im-base", "the build starts from the base image");
  assert.equal(builder.spec!.tags.purpose, "onboarding");
  assert.equal(builder.spec!.tags.label, undefined, "the job reap never sees it");
  assert.match(builder.files.get(BUILD_FILES.script)!, /libvips-dev/);
  assert.ok(builder.execs.some((e) => e.argv.join(" ") === `git clone --quiet https://github.com/${COMMITTED}.git ${REPO_DIR}`));
  await runner.advanceOnboarding({ only: await ours() });
  assert.equal((await row(COMMITTED)).onboarding_state, "building", "a build still running stays building");
  await finishBuild(COMMITTED, 0);
  await runner.advanceOnboarding({ only: await ours() });
  const built = await row(COMMITTED);
  d = onboarding.parseDetail(built.onboarding_detail);
  assert.equal(built.onboarding_state, "ready");
  assert.deepEqual([d.image?.id.startsWith("im-snap-"), d.image?.commit, d.image?.recipeHash, d.image?.base], [true, "abc1234def", recipeHash(recipe), base]);
  assert.deepEqual(d.checks?.map((c) => [c.name, c.ok]), [["test", true], ["lint", false]], "the committed recipe's checks are recorded");
  assert.equal(d.run, undefined);
  assert.equal(builder.terminated, true);
  assert.equal(fake.images.get(d.image!.id)?.has(GITHUB_TOKEN_PATH), false, "the image holds no GitHub token");
  assert.ok(builder.execs.some((e) => e.argv.join(" ") === `rm -rf /work/onboarding ${GITHUB_TOKEN_PATH}`), "nor the build's files");
  assert.equal(fake.snapshots.at(-1)!.ttlMs, null, "and is kept for good");

  // A push: unrelated files leave it; a lockfile rebuilds with the old image serving; a recipe change takes main's recipe.
  assert.match(JSON.stringify(await runner.repoPushed({ repo: COMMITTED, files: ["src/a.ts"] })), /nothing the warm image depends on changed/);
  const firstImage = d.image!.id;
  await runner.repoPushed({ repo: COMMITTED.toUpperCase(), files: ["bun.lock"] });
  assert.equal((await row(COMMITTED)).onboarding_state, "rebuilding", "a lockfile change rebuilds");
  d = await detail(COMMITTED);
  assert.deepEqual([d.image?.id, d.run?.kind, d.run?.checks], [firstImage, "build", false], "the old image serves, and an unchanged recipe is not checked again");
  assert.equal(onboarding.repoImage(await row(COMMITTED), base).kind, "warm");
  await runner.repoPushed({ repo: COMMITTED, files: ["bun.lock"] });
  assert.ok((await detail(COMMITTED)).rebuild, "a push during a build wants another one after it");
  await finishBuild(COMMITTED, 0);
  await runner.advanceOnboarding({ only: await ours() });
  d = await detail(COMMITTED);
  assert.notEqual(d.image?.id, firstImage);
  assert.ok(fake.deletedImages.includes(firstImage), "the old image is deleted once the new one is recorded");
  assert.equal(d.run?.kind, "build", "and the wanted rebuild starts");
  await finishBuild(COMMITTED, 0);
  await runner.advanceOnboarding({ only: await ours() });
  assert.equal((await row(COMMITTED)).onboarding_state, "ready");
  committed[COMMITTED] = JSON.stringify({ ...valid, setup: ["bun install"] });
  await runner.repoPushed({ repo: COMMITTED, files: [".factory/setup.json"] });
  d = await detail(COMMITTED);
  assert.deepEqual([d.recipe?.setup, d.run?.reason, (await row(COMMITTED)).onboarding_state], [["bun install"], "the recipe changed on main", "rebuilding"], "a merged recipe change rebuilds from main's recipe");
  assert.equal(d.run?.checks, true, "and a changed committed recipe is checked again");
  await finishBuild(COMMITTED, 20, "== setup 1: bun install\nDATABASE_URL=postgres://u:pw@h/db\nerror: lockfile had changes");
  await runner.advanceOnboarding({ only: await ours() });
  const broke = await row(COMMITTED);
  d = onboarding.parseDetail(broke.onboarding_detail);
  assert.equal(broke.onboarding_state, "failed");
  assert.equal(d.failure?.reason, "The image build failed: a setup command failed.");
  assert.match(d.failure!.log!, /lockfile had changes/);
  assert.doesNotMatch(d.failure!.log!, /u:pw/, "a log excerpt holds no credentials");
  assert.equal(onboarding.repoImage(broke, base).kind, "warm", "the last good image still serves");

  // A base image re-pinned or rebuilt: ready repos rebuild lazily, one at a time.
  await db.update(repoSettings).set({ onboarding_state: "ready" }).where(eq(repoSettings.repo, COMMITTED));
  const rebuiltBase = { ...baseImage, builtAt: "2026-10-28T00:00:00.000Z" };
  sandboxRuntime.image = () => rebuiltBase;
  await runner.advanceOnboarding({ only: await ours() });
  d = await detail(COMMITTED);
  assert.deepEqual([(await row(COMMITTED)).onboarding_state, d.run?.reason, d.run?.kind], ["rebuilding", "the base image was rebuilt since", "build"]);
  await finishBuild(COMMITTED, 0);
  await runner.advanceOnboarding({ only: await ours() });
  assert.equal((await detail(COMMITTED)).image?.base.builtAt, rebuiltBase.builtAt);
  sandboxRuntime.image = () => baseImage;
  await db.update(repoSettings).set({ enabled: false }).where(eq(repoSettings.repo, COMMITTED));

  {
    const target = "config/image-setup.json";
    const artifact = "image-build-proof";
    const linkedRecipe = (name: string, file: string) => ({
      setup: [`echo ${name}-setup > ${artifact}`],
      checks: { test: `echo ${name}-check >> ${artifact}` },
      warmKey: [file],
    });
    const first = linkedRecipe("A", "bun.lock");
    const second = linkedRecipe("B", "package.json");
    const runBuildScript = (box: FakeSandbox) => {
      const root = mkdtempSync(join(tmpdir(), "onb-image-recipe-"));
      try {
        const script = box.files.get(BUILD_FILES.script);
        assert.ok(script, "the build was started in this sandbox");
        const checksPath = join(root, "checks.tsv");
        const checkout = join(root, "checkout");
        mkdirSync(checkout);
        writeFileSync(checksPath, "");
        const log = execFileSync("bash", ["-c", script.replaceAll(REPO_DIR, '"$ONB_FIXTURE_REPO"').replaceAll(BUILD_FILES.checks, '"$ONB_FIXTURE_CHECKS"')], {
          encoding: "utf8",
          env: { ...process.env, ONB_FIXTURE_REPO: checkout, ONB_FIXTURE_CHECKS: checksPath },
        });
        box.files.set(`${REPO_DIR}/${artifact}`, readFileSync(join(checkout, artifact), "utf8"));
        const checks = readFileSync(checksPath, "utf8");
        if (checks) box.files.set(BUILD_FILES.checks, checks);
        box.files.set(BUILD_FILES.log, log);
        box.files.set(BUILD_FILES.code, "0\n");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    };
    const savedBuild = (d: OnboardingDetail) => ({
      image: d.image && {
        artifact: fake.images.get(d.image.id)?.get(`${REPO_DIR}/${artifact}`),
        recipeHash: d.image.recipeHash,
        warmKeyHash: d.image.warmKeyHash,
        baseBuiltAt: d.image.base.builtAt,
      },
      checks: d.checks,
    });
    const expectedBuild = (name: string, selected: typeof first, baseBuiltAt: string) => ({
      image: {
        artifact: `${name}-setup\n${name}-check\n`,
        recipeHash: recipeHash(selected),
        warmKeyHash: sha256(selected.warmKey.map((file) => `aa  ${file}`).join("\n")),
        baseBuiltAt,
      },
      checks: [{ name: "test", command: selected.checks.test, ok: true }],
    });
    const nextBase = { ...baseImage, imageId: "im-next-base", builtAt: "2026-10-29T00:00:00.000Z" };
    const savedFetch = globalThis.fetch;
    const savedToken = installationTokens.get;
    const savedRead = runner.onboardingRuntime.committedRecipe;
    const savedBase = sandboxRuntime.image;
    installationTokens.get = async () => "recipe-image-fixture-token";
    runner.onboardingRuntime.committedRecipe = readGitHubMain;
    try {
      for (const legacy of [false, true]) {
        const repo = `${NS}/image-recipe-${legacy ? "legacy" : "pinned"}`;
        const before = "a".repeat(40);
        const after = "b".repeat(40);
        let tip = before;
        globalThis.fetch = recipeGitFixture({ repo, head: () => tip, at: (rev) => ({ entries: {
          [recipes.RECIPE_PATH]: { kind: "symlink", target: `../${target}` },
          [target]: { kind: "file", text: JSON.stringify(rev === before ? first : second) },
        } }) });
        sandboxRuntime.image = savedBase;
        await insert(repo, "analyzing");
        await runner.onboardRepo(repo);
        const boxA = sandboxOf((await detail(repo)).run?.sandboxId);
        assert.equal(boxA.spec?.imageId, baseImage.imageId);
        tip = after;
        await runner.repoPushed({ repo, files: [target], before, after });
        const queued = await detail(repo);
        const { run } = queued;
        assert.ok(run?.sandboxId);
        assert.deepEqual([queued.recipe, run.sandboxId, queued.rebuild?.reason], [second, boxA.sandboxId, "the recipe changed on main"]);
        if (legacy) {
          const { kind, machine, sandboxId, startedAt, tokenAt, checks } = run;
          await db.update(repoSettings).set({ onboarding_detail: { ...queued, run: { kind, machine, sandboxId, startedAt, tokenAt, checks } } })
            .where(eq(repoSettings.repo, repo));
        }
        sandboxRuntime.image = () => nextBase;
        runBuildScript(boxA);
        await runner.advanceOnboarding({ only: [repo] });
        const next = await detail(repo);
        const resultA = savedBuild(next);
        const boxB = sandboxOf(next.run?.sandboxId);
        assert.notEqual(boxB.sandboxId, boxA.sandboxId);
        assert.equal(boxB.spec?.imageId, nextBase.imageId);
        runBuildScript(boxB);
        await runner.advanceOnboarding({ only: [repo] });
        const settled = await row(repo);
        const final = onboarding.parseDetail(settled.onboarding_detail);
        assert.deepEqual({
          resultA, resultB: savedBuild(final), prevStopped: boxA.terminated, state: settled.onboarding_state,
          nextReason: next.run?.reason, queuedRecipe: final.recipe, snappedA: fake.snapshots.some((s) => s.sandboxId === boxA.sandboxId),
        }, {
          resultA: legacy ? { image: undefined, checks: undefined } : expectedBuild("A", first, baseImage.builtAt),
          resultB: expectedBuild("B", second, nextBase.builtAt), prevStopped: true, state: "ready",
          nextReason: "the recipe changed on main", queuedRecipe: second, snappedA: !legacy,
        }, "an image and its checks belong to the recipe executed in its sandbox, not the latest linked recipe");
        await db.update(repoSettings).set({ enabled: false }).where(eq(repoSettings.repo, repo));
      }
    } finally {
      globalThis.fetch = savedFetch;
      installationTokens.get = savedToken;
      runner.onboardingRuntime.committedRecipe = savedRead;
      sandboxRuntime.image = savedBase;
    }
  }

  // No recipe on main: one agent thread writes it, the result comes back, the sandbox goes.
  // The slot is leased before the sandbox exists: a job leasing while it is created cannot take it.
  const { leaseSlot } = await import("../runner/lifecycle");
  const raceKey = `ONBR-${stamp % 100000}`;
  await db.insert(jobs).values(linearJob(jobIds[3]!, raceKey, { repo: LAUNCH }));
  const leases = async () => (await db.select().from(codexSlotLeases).where(inArray(codexSlotLeases.slot, [slotA, slotB]))).map((l) => [l.slot, l.holder_kind, l.holder_id]);
  await insert(AGENT, "analyzing");
  let raced: string | undefined = "not tried";
  let recordedWhileCreating: unknown;
  modal.api = {
    ...fakeModal,
    create: async (spec) => {
      raced = await leaseSlot(eq(jobs.key, raceKey), [slotA]);
      const run = (await detail(AGENT)).run;
      recordedWhileCreating = [run?.kind, run?.slot, run?.sandboxId, await leases()];
      return fakeModal.create(spec);
    },
  };
  const agentStart = await runner.onboardRepo(AGENT);
  modal.api = fakeModal;
  assert.deepEqual(agentStart, { repo: AGENT, agent: "thread-onb" });
  assert.equal(raced, undefined, "a job cannot lease the slot an onboarding run took while its sandbox is created");
  assert.deepEqual(recordedWhileCreating, ["agent", slotA, undefined, [[slotA, "onboarding", AGENT]]], "the lease and the run holding it are written together, before the sandbox");
  assert.deepEqual(await leases(), [[slotA, "onboarding", AGENT]], "the run holds the slot's lease");
  await assert.rejects(db.update(jobs).set({ codex_slot: slotA }).where(eq(jobs.key, raceKey)), (e: { cause?: { code?: string } }) => e.cause?.code === "23505", "nor can a job be written onto it");
  d = await detail(AGENT);
  assert.deepEqual([d.run?.kind, d.run?.threadId, d.run?.slot], ["agent", "thread-onb", slotA]);
  const agentBox = sandboxOf(d.run?.sandboxId);
  const startExec = agentBox.execs.find((e) => e.argv.slice(0, 3).join(" ") === "t3 thread start")!;
  assert.ok(startExec.argv.includes("factory/onboarding"), "the thread works on factory/onboarding");
  assert.match(startExec.input, /# Onboarding a repository/, "with the onboarding playbook");
  assert.match(startExec.input, /\/work\/onboarding\/result\.json/);
  assert.equal(agentBox.files.has("/root/.config/marshal-factory/config.json"), false, "an onboarding run reports to no job");
  assert.match(JSON.stringify(await runner.onboardRepo(AGENT)), /an agent run is in flight/, "a second onboard waits for the first");
  assert.equal(await leaseSlot(eq(jobs.key, raceKey), [slotA]), undefined, "a job cannot lease the slot the agent holds");
  await runner.advanceOnboarding({ only: await ours() });
  assert.equal((await detail(AGENT)).run?.kind, "agent", "a running thread is left alone");
  threadState = "stopped";
  const agentRecipe = { ...valid, env: [{ name: "API_KEY", purpose: "the payments sandbox", required: true }] };
  agentBox.files.set(runner.ONBOARDING_RESULT, JSON.stringify({ recipe: agentRecipe, prUrl: `https://github.com/${AGENT}/pull/7`, checks: [{ name: "test", command: "bun test", ok: true }], summary: "Installs with bun." }));
  await runner.advanceOnboarding({ only: await ours() });
  const agentRow = await row(AGENT);
  d = onboarding.parseDetail(agentRow.onboarding_detail);
  assert.equal(agentRow.onboarding_state, "needs_input", "a required env var without a value waits for the owner");
  assert.deepEqual([d.recipeSource, d.recipePr, d.missingSecrets, d.run, d.checks?.length], ["agent", `https://github.com/${AGENT}/pull/7`, ["API_KEY"], undefined, 1]);
  assert.equal(agentBox.terminated, true, "the onboarding sandbox is torn down");
  assert.deepEqual(await leases(), [], "and its slot's lease is released");
  threadState = "running";

  const agentProbe = d.reviewerProbe;
  assert.ok(agentProbe);
  assert.deepEqual([agentProbe.pr, agentProbe.pending], [`https://github.com/${AGENT}/pull/7`, ["bugbot", "kody"]], "the recipe PR is watched for both reviewers");
  assert.deepEqual(agentRow.required_reviewers, ["bugbot"], "until then Bugbot is required, as for any repo");
  const realNow = runner.onboardingRuntime.now;
  const deadline = Date.parse(agentProbe.since) + config.factory.noCiGraceMinutes * 60_000;
  runner.onboardingRuntime.now = () => new Date(deadline - 1);
  await runner.advanceOnboarding({ only: [AGENT] });
  assert.deepEqual([(await row(AGENT)).required_reviewers, (await detail(AGENT)).reviewerProbe], [["bugbot"], agentProbe], "one millisecond before the deadline neither absence is final");
  runner.onboardingRuntime.now = () => new Date(deadline);
  await runner.advanceOnboarding({ only: [AGENT] });
  runner.onboardingRuntime.now = realNow;
  assert.deepEqual([(await row(AGENT)).required_reviewers, (await detail(AGENT)).reviewerProbe], [[], undefined], "no Bugbot run on the recipe PR by the deadline: Bugbot isn't required");
  assert.deepEqual([(await detail(AGENT)).recipePr, (await row(AGENT)).onboarding_state], [`https://github.com/${AGENT}/pull/7`, "needs_input"], "and the rest of onboarding is left as it was");

  const probeStartedAt = new Date();
  const watch = async (repo: string, checkRuns: Reviewer[], required_reviewers: string[], since = probeStartedAt) => {
    const pr = `https://github.com/${repo}/pull/4`;
    await insert(repo, "needs_input", { reviewerProbe: { pr, since: since.toISOString(), pending: ["bugbot", "kody"] } });
    await db.update(repoSettings).set({ required_reviewers }).where(eq(repoSettings.repo, repo));
    reviewerRuns.set(pr, checkRuns);
    return pr;
  };
  const checkProbe = async (repo: string, required: string[], pending?: Reviewer[]) => {
    const settings = await row(repo);
    assert.deepEqual(settings.required_reviewers, required, repo);
    assert.deepEqual(settings.onboarding_detail?.reviewerProbe?.pending, pending, repo);
    assert.equal(Object.hasOwn(settings.onboarding_detail ?? {}, "reviewerProbe"), pending !== undefined, repo);
  };
  const BUGBOT = `${NS}/bugbot`;
  const KODY = `${NS}/kody`;
  const BOTH = `${NS}/both`;
  const KEPT = `${NS}/kept`;
  const bugbotPr = await watch(BUGBOT, ["bugbot"], ["retired-bot"]);
  const kodyPr = await watch(KODY, ["kody"], []);
  await watch(BOTH, ["bugbot", "kody"], []);
  await watch(KEPT, [], ["retired-bot", "bugbot", "kody"], new Date(0));
  const probes = [BUGBOT, KODY, BOTH, KEPT];
  runner.onboardingRuntime.now = () => probeStartedAt;
  await runner.advanceOnboarding({ only: probes });
  await checkProbe(BUGBOT, ["retired-bot", "bugbot"], ["kody"]);
  await checkProbe(KODY, ["kody"], ["bugbot"]);
  await checkProbe(BOTH, ["bugbot", "kody"]);
  await checkProbe(KEPT, ["retired-bot", "kody"]);
  assert.ok(events.some(({ event, detail }) => event === "onboarding:reviewers" && detail.repo === BOTH), "the reviewer decision is logged");
  reviewerRuns.set(bugbotPr, ["kody"]);
  reviewerRuns.set(kodyPr, []);
  runner.onboardingRuntime.now = () => new Date(probeStartedAt.getTime() + config.factory.noCiGraceMinutes * 60_000);
  await runner.advanceOnboarding({ only: [BUGBOT, KODY] });
  runner.onboardingRuntime.now = () => probeStartedAt;
  await checkProbe(BUGBOT, ["retired-bot", "bugbot", "kody"]);
  await checkProbe(KODY, ["kody"]);

  const limited = `${NS}/reviewer-history-limit`;
  const limitedPr = await watch(limited, [], ["retired-bot", "bugbot"], new Date(0));
  const beforeLimitReader = runner.onboardingRuntime.reviewersRan;
  let limitedReads = 0;
  try {
    runner.onboardingRuntime.reviewersRan = async (url) => {
      assert.equal(url, limitedPr);
      limitedReads++;
      return { ran: ["kody"], complete: false, limit: "suites" };
    };
    await runner.advanceOnboarding({ only: [limited] });
    await checkProbe(limited, ["retired-bot", "bugbot"]);
    assert.equal((await detail(limited)).reviewerProbeLimit, "suites");
    await runner.advanceOnboarding({ only: [limited] });
    assert.equal(limitedReads, 1, "a terminal history limit is not probed again");
    await actions.writeRepoRequest(db, "onboard_repo", limited, probeStartedAt);
    assert.equal((await detail(limited)).reviewerProbeLimit, undefined, "an explicit retry clears the manual review notice");
  } finally {
    runner.onboardingRuntime.reviewersRan = beforeLimitReader;
  }

  const writeLegacyProbe = async (repo: string) => {
    const pr = `https://github.com/${repo}/pull/5`;
    await insert(repo, "needs_input");
    await db.update(repoSettings).set({
      onboarding_detail: sql`${JSON.stringify({ bugbotProbe: { pr, since: probeStartedAt.toISOString() }, summary: "keep me" })}::jsonb`,
      required_reviewers: ["retired-bot"],
    }).where(eq(repoSettings.repo, repo));
    return pr;
  };
  const LEGACY = `${NS}/legacy`;
  reviewerRuns.set(await writeLegacyProbe(LEGACY), ["bugbot", "kody"]);
  await runner.advanceOnboarding({ only: [LEGACY] });
  await checkProbe(LEGACY, ["retired-bot", "bugbot"]);
  assert.deepEqual((await row(LEGACY)).onboarding_detail, { summary: "keep me" }, "the completed legacy probe clears its stored key only");

  const MANUAL = `${NS}/manual`;
  const manualPr = await watch(MANUAL, ["bugbot", "kody"], ["bugbot"]);
  const readReviewers = runner.onboardingRuntime.reviewersRan;
  const manual = { repo: MANUAL, displayName: "manual", enabled: true, provider: null, execution: null, autonomy: "trial" as const, expectedRequiredReviewers: ["bugbot"], requiredReviewers: ["bugbot" as const] };
  runner.onboardingRuntime.reviewersRan = async (pr) => {
    assert.equal(pr, manualPr);
    await writeRepository(db, manual, OWNER, new Date());
    return readReviewers(pr);
  };
  await runner.advanceOnboarding({ only: [MANUAL] });
  runner.onboardingRuntime.reviewersRan = readReviewers;
  await checkProbe(MANUAL, ["bugbot"]);
  assert.equal((await row(MANUAL)).updated_by, OWNER, "a successful, unchanged reviewer selection still cancels detection in flight");

  const MANUAL_LEGACY = `${NS}/manual-legacy`;
  reviewerRuns.set(await writeLegacyProbe(MANUAL_LEGACY), ["bugbot", "kody"]);
  await writeRepository(db, { ...manual, repo: MANUAL_LEGACY, expectedRequiredReviewers: ["retired-bot"], requiredReviewers: [] }, OWNER, new Date());
  await runner.advanceOnboarding({ only: [MANUAL_LEGACY] });
  await checkProbe(MANUAL_LEGACY, []);
  assert.deepEqual((await row(MANUAL_LEGACY)).onboarding_detail, { summary: "keep me", reviewerProbePolicy: { phase: "completed", manual: true } }, "manual save cancels the legacy probe without replacing the rest of the detail");

  const CONFLICT = `${NS}/probe-first`;
  await watch(CONFLICT, ["kody"], ["bugbot"]);
  await runner.advanceOnboarding({ only: [CONFLICT] });
  const saved = await saveRepository({
    user: async () => owner,
    registry: async () => [await row(CONFLICT)],
    harnesses: async () => null,
    save: (choice, by) => writeRepository(db, choice, by, new Date()),
  }, { ...manual, repo: CONFLICT });
  assert.deepEqual({ ok: saved.ok, status: saved.ok ? null : saved.status }, { ok: false, status: 409 }, "a probe that adds a reviewer first makes the form stale");
  await checkProbe(CONFLICT, ["bugbot", "kody"], ["bugbot"]);
  runner.onboardingRuntime.now = realNow;

  const MANUAL_EARLY = `${NS}/manual-before-registration`;
  const earlyPr = `https://github.com/${MANUAL_EARLY}/pull/7`;
  await insert(MANUAL_EARLY, "analyzing");
  assert.deepEqual(await runner.onboardRepo(MANUAL_EARLY), { repo: MANUAL_EARLY, agent: "thread-onb" });
  sandboxOf((await detail(MANUAL_EARLY)).run?.sandboxId).files.set(runner.ONBOARDING_RESULT, JSON.stringify({ recipe: agentRecipe, prUrl: earlyPr }));
  reviewerRuns.set(earlyPr, ["bugbot", "kody"]);
  assert.equal((await row(MANUAL_EARLY)).onboarding_state, "analyzing");
  assert.equal((await detail(MANUAL_EARLY)).recipePr, undefined, "the runner has not recorded the recipe PR yet");
  assert.deepEqual(await saveRepository({
    user: async () => owner,
    registry: async () => [await row(MANUAL_EARLY)],
    harnesses: async () => null,
    save: (choice, by) => writeRepository(db, choice, by, new Date()),
  }, { ...manual, repo: MANUAL_EARLY }), { ok: true }, "the owner can explicitly keep Kody off before the runner records the PR");
  threadState = "stopped";
  await runner.advanceOnboarding({ only: [MANUAL_EARLY] });
  threadState = "running";
  assert.deepEqual([(await detail(MANUAL_EARLY)).recipePr, (await row(MANUAL_EARLY)).onboarding_state], [earlyPr, "needs_input"], "the runner records the recipe and its PR normally");
  await runner.advanceOnboarding({ only: [MANUAL_EARLY] });
  assert.deepEqual((await row(MANUAL_EARLY)).required_reviewers, ["bugbot"], "a detected Kody check cannot override the owner's earlier save");

  const completeAgent = async (repo: string, result: { prUrl: string } | { failed: string }) => {
    const payload = "prUrl" in result ? { recipe: agentRecipe, ...result } : result;
    const sandbox = sandboxOf((await detail(repo)).run?.sandboxId);
    assert.ok(sandbox, `expected an active onboarding agent for ${repo}`);
    sandbox.files.set(runner.ONBOARDING_RESULT, JSON.stringify(payload));
    if ("prUrl" in result) reviewerRuns.set(result.prUrl, ["bugbot", "kody"]);
    threadState = "stopped";
    try {
      await runner.advanceOnboarding({ only: [repo] });
    } finally {
      threadState = "running";
    }
  };
  const pauseAtTransaction = async (
    order: "before" | "after",
    run: () => Promise<unknown>,
    whilePaused: () => Promise<void>,
  ) => {
    const transaction = db.transaction;
    const paused = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    db.transaction = async (apply, config) => {
      db.transaction = transaction;
      if (order === "before") {
        paused.resolve();
        await resume.promise;
      }
      const result = await db.transaction(apply, config);
      if (order === "after") {
        paused.resolve();
        await resume.promise;
      }
      return result;
    };
    const running = run();
    try {
      await Promise.race([
        paused.promise,
        running.then(() => { throw new Error("onboarding ended before reaching the transaction"); }),
      ]);
      await whilePaused();
    } finally {
      db.transaction = transaction;
      resume.resolve();
      await running;
    }
  };
  {
    const name = "unborn-default-branch";
    const repo: `${string}/${string}` = `${NS}/${name}`;
    const repoPath = `/repos/${repo}`;
    const commit = "9".repeat(40);
    let branch = "main";
    let branchStatus = 404;
    const empty = () => Response.json({ data: { repository: { isEmpty: true } } });
    let confirm = empty;
    const queries: unknown[] = [];
    const git = recipeGitFixture({ repo, at: (ref) => {
      assert.equal(ref, commit);
      return { entries: { "README.md": { kind: "file", text: "First commit" } } };
    } });
    const stub = await serve(0, async (request) => {
      const { pathname } = new URL(request.url);
      if (pathname === repoPath) return Response.json({ default_branch: branch, size: 0 });
      if (pathname === `${repoPath}/branches/${encodeURIComponent(branch)}`) {
        return branchStatus === 200 ? Response.json({ commit: { sha: commit } }) : new Response(null, { status: branchStatus });
      }
      if (pathname === "/graphql" && request.method === "POST") {
        queries.push(await request.json());
        return confirm();
      }
      return git(request);
    });
    const api = `http://localhost:${stub.port}`;
    const client = pullsClient({ api, tokens: { get: async () => "stub-token", evict: () => undefined } });
    const readCommitted = runner.onboardingRuntime.committedRecipe;
    runner.onboardingRuntime.committedRecipe = (requested) => {
      assert.equal(requested, repo);
      return client.defaultBranchFile(repo, recipes.RECIPE_PATH);
    };
    const retry = (at: Date) => actions.retryOnboarding({
      user: async () => owner,
      registry: async () => [await row(repo)],
      request: (kind, requested) => actions.writeRepoRequest(db, kind, requested, at),
    }, { repo });
    try {
      await insert(repo, "analyzing");
      await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, new Date());
      await runner.onboardRepo(repo);
      const failed = await row(repo);
      assert.equal(failed.onboarding_state, "failed");
      assert.equal(onboarding.stateLine("failed", await detail(repo)),
        "This repository has no commits. Add an initial commit to the default branch, then click Retry onboarding.");
      assert.deepEqual([failed.required_reviewers, failed.onboarding_detail?.reviewerProbePolicy, failed.onboarding_detail?.run],
        [[], { phase: "pending", manual: true }, undefined]);
      assert.equal(queries.length, 1);
      const [query] = queries;
      assert.ok(query && typeof query === "object" && "query" in query && typeof query.query === "string" && "variables" in query);
      assert.match(query.query, /\bisEmpty\b/);
      assert.deepEqual(query.variables, { owner: NS, name });

      assert.deepEqual(await retry(new Date(stamp + 1)), { ok: true });
      const analyzing = await row(repo);
      assert.equal(analyzing.onboarding_state, "analyzing");
      assert.equal(analyzing.onboarding_detail?.failure, undefined);
      const unchanged = async () => assert.deepEqual(await row(repo), analyzing);
      confirm = () => Response.json({ data: { repository: { isEmpty: false } } });
      await assert.rejects(runner.onboardRepo(repo), { status: 404 });
      await unchanged();

      const beforeHttpErrors = queries.length;
      confirm = empty;
      for (branchStatus of [401, 403, 429, 503]) {
        await assert.rejects(runner.onboardRepo(repo), { status: branchStatus });
        await unchanged();
      }
      assert.equal(queries.length, beforeHttpErrors);
      branchStatus = 404;
      for (const status of [401, 403, 429, 503]) {
        confirm = () => new Response(null, { status });
        await assert.rejects(runner.onboardRepo(repo), { status });
        await unchanged();
      }
      confirm = () => Response.json({ data: { repository: { isEmpty: true } }, errors: [{ message: "Rate limited" }] });
      await assert.rejects(runner.onboardRepo(repo));
      await unchanged();
      const fetchNotice = new TypeError("GitHub disconnected while confirming emptiness");
      const fetch = globalThis.fetch;
      try {
        globalThis.fetch = async (input, init) => {
          if (input === `${api}/graphql`) throw fetchNotice;
          return fetch(input, init);
        };
        await assert.rejects(runner.onboardRepo(repo), (error) => error === fetchNotice);
        await unchanged();
      } finally {
        globalThis.fetch = fetch;
      }

      confirm = empty;
      await pauseAtTransaction("before", async () => {
        assert.deepEqual(await runner.onboardRepo(repo), { repo, skipped: "a newer onboarding was requested" });
      }, async () => {
        branch = "release/stable";
        branchStatus = 200;
        assert.deepEqual(await retry(new Date(stamp + 2)), { ok: true });
      });
      assert.equal((await row(repo)).onboarding_state, "analyzing");
      const beforeSuccess = queries.length;
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
      const started = await detail(repo);
      assert.equal(onboarding.stateLine("analyzing", started), "An agent is writing the setup recipe");
      assert.equal(started.failure, undefined);
      assert.deepEqual([started.mainObservation?.accepted.commit, started.mainObservation?.accepted.entry], [commit, { kind: "missing" }]);
      assert.equal(queries.length, beforeSuccess);
      await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
      assert.deepEqual((await row(repo)).required_reviewers, []);
    } finally {
      runner.onboardingRuntime.committedRecipe = readCommitted;
      await stub.close();
    }
  }
  for (const winner of ["main", "agent"]) {
    const repo = `${NS}/settled-before-claim-${winner}`;
    await actions.writeNewRepository(db, repo, OWNER, new Date());
    let accepted: RepoRow | undefined;
    let sandboxCount = 0;
    await pauseAtTransaction("before", () => runner.onboardRepo(repo), async () => {
      if (winner === "main") {
        committed[repo] = JSON.stringify(agentRecipe);
        await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
      } else {
        await runner.onboardRepo(repo);
        await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
      }
      accepted = await row(repo);
      sandboxCount = fake.created;
      assert.equal(accepted.onboarding_state, "needs_input");
    });
    assert.deepEqual({
      unchanged: isDeepStrictEqual(await row(repo), accepted), additionalSandboxes: fake.created - sandboxCount,
    }, {
      unchanged: true, additionalSandboxes: 0,
    }, `a delayed agent claim leaves the recipe accepted by ${winner} in place`);
  }

  const racedReviewers: Record<string, string[]> = {};
  for (const order of ["before", "after"] as const) {
    for (const save of ["before-main", "after-main"]) {
      const repo = `${NS}/manual-${order}-transaction-${save}`;
      const prUrl = `https://github.com/${repo}/pull/7`;
      await insert(repo, "analyzing");
      if (save === "before-main") await writeRepository(db, { ...manual, repo }, OWNER, new Date());
      if (order === "after") await runner.onboardRepo(repo);

      await pauseAtTransaction(
        order,
        order === "after" ? () => completeAgent(repo, { prUrl }) : () => runner.onboardRepo(repo),
        async () => {
          const atPush = await row(repo);
          assert.deepEqual([atPush.onboarding_state, atPush.onboarding_detail?.run, atPush.onboarding_detail?.recipePr],
            order === "after" ? ["needs_input", undefined, prUrl] : ["analyzing", undefined, undefined]);
          committed[repo] = JSON.stringify(agentRecipe);
          await runner.repoPushed({ repo, files: [".factory/setup.json"] });
          assert.deepEqual([(await row(repo)).onboarding_state, (await detail(repo)).recipeSource], ["needs_input", "committed"]);
          if (save === "after-main") await writeRepository(db, { ...manual, repo }, OWNER, new Date());
        },
      );
      if (order === "before") {
        assert.deepEqual([(await detail(repo)).recipeSource, (await detail(repo)).run], ["committed", undefined],
          "main completed onboarding before the delayed claim");
      } else {
        assert.equal((await detail(repo)).recipePr, prUrl, "the completed agent's PR remains recorded");
      }
      await runner.advanceOnboarding({ only: [repo] });
      racedReviewers[`${order}/${save}`] = (await row(repo)).required_reviewers;
    }
  }

  const STALE_PUSH = `${NS}/stale-recipe-push`;
  const oldRecipe = { ...agentRecipe, setup: ["old-setup"] };
  const newRecipe = { ...agentRecipe, setup: ["new-setup"] };
  await insert(STALE_PUSH, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
  const capturedOld = Promise.withResolvers<void>();
  const releaseOld = Promise.withResolvers<void>();
  const readCommitted = runner.onboardingRuntime.committedRecipe;
  runner.onboardingRuntime.committedRecipe = async (repo) => {
    runner.onboardingRuntime.committedRecipe = readCommitted;
    assert.equal(repo, STALE_PUSH);
    capturedOld.resolve();
    await releaseOld.promise;
    return recipeFile(JSON.stringify(oldRecipe));
  };
  const stalePush = { repo: STALE_PUSH, files: [".factory/setup.json"], after: "old" };
  const oldPush = runner.repoPushed(stalePush);
  try {
    await Promise.race([
      capturedOld.promise,
      oldPush.then(() => { throw new Error("push ended before reading the committed recipe"); }),
    ]);
    committed[STALE_PUSH] = JSON.stringify(newRecipe);
    await runner.repoPushed({ repo: STALE_PUSH, files: [".factory/setup.json"], after: "new" });
    assert.deepEqual((await detail(STALE_PUSH)).recipe?.setup, newRecipe.setup, "the newer push applied its recipe");
  } finally {
    runner.onboardingRuntime.committedRecipe = readCommitted;
    releaseOld.resolve();
    await assert.rejects(oldPush, /changed while reading main/);
  }

  const recipeAfterOldPush = (await detail(STALE_PUSH)).recipe?.setup;
  await runner.repoPushed(stalePush);
  assert.deepEqual({ racedReviewers, recipeAfterOldPush, recipeAfterRetry: (await detail(STALE_PUSH)).recipe?.setup }, {
    racedReviewers: {
      "before/before-main": ["bugbot"],
      "before/after-main": ["bugbot"],
      "after/before-main": ["bugbot"],
      "after/after-main": ["bugbot"],
    },
    recipeAfterOldPush: newRecipe.setup,
    recipeAfterRetry: newRecipe.setup,
  }, "main can win before claim or after agent completion without losing a manual save, and a delayed same-recipe push cannot roll back main");

  const RETRY_MANUAL = `${NS}/retry-with-manual-reviewers`;
  await insert(RETRY_MANUAL, "needs_input", { recipe: agentRecipe, recipeSource: "committed" });
  await actions.writeRepoRequest(db, "onboard_repo", RETRY_MANUAL, new Date());
  await runner.requestRebuild(RETRY_MANUAL, "the owner asked for a rebuild");
  assert.equal((await row(RETRY_MANUAL)).onboarding_state, "needs_input", "rebuilding a prior recipe does not complete the new onboarding");
  await writeRepository(db, { ...manual, repo: RETRY_MANUAL }, OWNER, new Date());
  await runner.onboardRepo(RETRY_MANUAL);
  await completeAgent(RETRY_MANUAL, { failed: "no recipe" });
  assert.equal((await row(RETRY_MANUAL)).onboarding_state, "failed");
  await actions.writeRepoRequest(db, "onboard_repo", RETRY_MANUAL, new Date());
  await runner.onboardRepo(RETRY_MANUAL);
  const retryPr = `https://github.com/${RETRY_MANUAL}/pull/8`;
  await completeAgent(RETRY_MANUAL, { prUrl: retryPr });
  assert.equal((await detail(RETRY_MANUAL)).recipePr, retryPr);
  await runner.advanceOnboarding({ only: [RETRY_MANUAL] });
  await checkProbe(RETRY_MANUAL, ["bugbot"]);

  committed[RETRY_MANUAL] = "{";
  await runner.repoPushed({ repo: RETRY_MANUAL, files: [".factory/setup.json"] });
  assert.equal((await row(RETRY_MANUAL)).onboarding_state, "failed", "a later failure does not erase a recorded success");
  delete committed[RETRY_MANUAL];
  await actions.writeRepoRequest(db, "onboard_repo", RETRY_MANUAL, new Date());
  await runner.onboardRepo(RETRY_MANUAL);
  const afterSuccessPr = `https://github.com/${RETRY_MANUAL}/pull/9`;
  await completeAgent(RETRY_MANUAL, { prUrl: afterSuccessPr });
  assert.equal((await detail(RETRY_MANUAL)).recipePr, afterSuccessPr);
  await runner.advanceOnboarding({ only: [RETRY_MANUAL] });
  await checkProbe(RETRY_MANUAL, ["bugbot", "kody"]);

  const reviewersAfterRetry = async (repo: string) => {
    const prUrl = `https://github.com/${repo}/pull/8`;
    delete committed[repo];
    await actions.writeRepoRequest(db, "onboard_repo", repo, new Date());
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    await completeAgent(repo, { prUrl });
    assert.equal((await detail(repo)).recipePr, prUrl);
    await runner.advanceOnboarding({ only: [repo] });
    return (await row(repo)).required_reviewers;
  };

  const reviewerOutcomes: Record<string, string[]> = {};
  const expectedReviewers: Record<string, string[]> = {};
  for (const order of ["before", "after"] as const) {
    const scenario = `agent-claim-${order}-main-transaction`;
    const repo = `${NS}/${scenario}`;
    await insert(repo, "needs_input", { recipe: agentRecipe, recipeSource: "committed" });
    await actions.writeRepoRequest(db, "onboard_repo", repo, new Date());
    await writeRepository(db, { ...manual, repo }, OWNER, new Date());
    committed[repo] = JSON.stringify(agentRecipe);
    await pauseAtTransaction(order, () => runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] }), async () => {
      const state = (await row(repo)).onboarding_state;
      expectedReviewers[scenario] = state === "needs_input" ? ["bugbot", "kody"] : ["bugbot"];
      committed[repo] = "{";
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    });
    assert.equal((await row(repo)).onboarding_state, "analyzing");
    await completeAgent(repo, { failed: "no recipe" });
    assert.equal((await row(repo)).onboarding_state, "failed");
    reviewerOutcomes[scenario] = await reviewersAfterRetry(repo);
  }

  for (const scenario of ["legacy-success", "explicit-pending"]) {
    const repo = `${NS}/${scenario}-before-invalid-push`;
    await insert(repo, "needs_input", { recipe: agentRecipe, recipeSource: "committed" });
    if (scenario === "explicit-pending") {
      await actions.writeRepoRequest(db, "onboard_repo", repo, new Date());
      await runner.requestRebuild(repo, "the owner asked for a rebuild");
    }
    assert.equal((await row(repo)).onboarding_state, "needs_input");
    committed[repo] = "{";
    await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
    assert.equal((await row(repo)).onboarding_state, "failed");
    await writeRepository(db, { ...manual, repo }, OWNER, new Date());
    reviewerOutcomes[scenario] = await reviewersAfterRetry(repo);
    expectedReviewers[scenario] = scenario === "legacy-success" ? ["bugbot", "kody"] : ["bugbot"];
  }
  assert.deepEqual(reviewerOutcomes, expectedReviewers, "retry detects reviewers only after the previous onboarding accepted a recipe");

  const failedAt = new Date();
  const failedWithRecipe = {
    recipe: agentRecipe,
    recipeSource: "committed",
    failure: { reason: "The setup recipe on main is invalid.", at: failedAt.toISOString() },
  } satisfies OnboardingDetail;
  const failedRetryCases = {
    "legacy-failed-after-success": failedWithRecipe,
    "legacy-failed-before-success": { failure: { reason: "no recipe", at: failedAt.toISOString() } },
    "failed-with-explicit-pending": { ...failedWithRecipe, reviewerProbePolicy: { phase: "pending", manual: false } },
  } satisfies Record<string, OnboardingDetail>;
  const failedRetryReviewers: Record<string, string[]> = {};
  for (const [scenario, failedDetail] of Object.entries(failedRetryCases)) {
    const repo = `${NS}/${scenario}`;
    await db.insert(repoSettings).values({
      repo,
      required_reviewers: ["bugbot"],
      onboarding_state: "failed",
      onboarding_detail: failedDetail,
      onboarding_started_at: new Date(failedAt.getTime() - 60_000),
      onboarding_at: failedAt,
      updated_at: failedAt,
      updated_by: "test",
    });
    await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, new Date());
    assert.deepEqual((await row(repo)).required_reviewers, [], scenario);
    failedRetryReviewers[scenario] = await reviewersAfterRetry(repo);
  }
  assert.deepEqual(failedRetryReviewers, {
    "legacy-failed-after-success": ["bugbot", "kody"],
    "legacy-failed-before-success": ["bugbot", "kody"],
    "failed-with-explicit-pending": [],
  }, "retry detects reviewers for already failed legacy rows without overriding a recorded pending attempt");

  const MANUAL_REGISTERED = `${NS}/manual-after-registration`;
  const registeredPr = `https://github.com/${MANUAL_REGISTERED}/pull/7`;
  await insert(MANUAL_REGISTERED, "analyzing");
  await pauseAtTransaction("before", () => runner.onboardRepo(MANUAL_REGISTERED), async () => {
    await runner.onboardRepo(MANUAL_REGISTERED);
    await completeAgent(MANUAL_REGISTERED, { prUrl: registeredPr });
    assert.equal((await detail(MANUAL_REGISTERED)).reviewerProbe?.pr, registeredPr);
    await writeRepository(db, { ...manual, repo: MANUAL_REGISTERED }, OWNER, new Date());
  });
  assert.deepEqual([(await detail(MANUAL_REGISTERED)).recipePr, (await detail(MANUAL_REGISTERED)).run], [registeredPr, undefined],
    "a delayed claim cannot re-register the canceled probe");
  await runner.advanceOnboarding({ only: [MANUAL_REGISTERED] });
  await checkProbe(MANUAL_REGISTERED, ["bugbot"]);

  for (const order of ["before", "after"] as const) {
    const repo = `${NS}/manual-next-onboarding-${order}`;
    const oldPr = `https://github.com/${repo}/pull/7`;
    const newPr = `https://github.com/${repo}/pull/8`;
    await insert(repo, "analyzing");
    await writeRepository(db, { ...manual, repo }, OWNER, new Date());
    if (order === "after") await runner.onboardRepo(repo);
    await pauseAtTransaction(
      order,
      order === "after" ? () => completeAgent(repo, { prUrl: oldPr }) : () => runner.onboardRepo(repo),
      async () => {
        committed[repo] = JSON.stringify(agentRecipe);
        await runner.repoPushed({ repo, files: [".factory/setup.json"] });
        assert.equal((await row(repo)).onboarding_state, "needs_input");
        await actions.writeRepoRequest(db, "onboard_repo", repo, new Date());
        delete committed[repo];
      },
    );
    assert.deepEqual([(await row(repo)).onboarding_state, (await detail(repo)).run], ["analyzing", undefined], "Retry starts a new onboarding without an old run");
    assert.equal((await detail(repo)).recipePr, order === "after" ? oldPr : undefined, "Retry keeps the PR from an already recorded result");
    await checkProbe(repo, ["bugbot"]);
    await runner.onboardRepo(repo);
    await completeAgent(repo, { prUrl: newPr });
    assert.equal((await detail(repo)).recipePr, newPr);
    await runner.advanceOnboarding({ only: [repo] });
    await checkProbe(repo, ["bugbot", "kody"]);
  }

  for (const completion of ["restored", "new"]) {
    const repo = `${NS}/manual-before-main-recipe-${completion}`;
    await insert(repo, "analyzing");
    if (completion === "restored") {
      committed[repo] = JSON.stringify(agentRecipe);
      await runner.onboardRepo(repo);
      assert.equal((await detail(repo)).recipeSource, "committed");
      delete committed[repo];
      await actions.writeRepoRequest(db, "onboard_repo", repo, new Date());
    }
    await runner.onboardRepo(repo);
    await writeRepository(db, { ...manual, repo }, OWNER, new Date());
    sandboxOf((await detail(repo)).run?.sandboxId).files.set(runner.ONBOARDING_RESULT, JSON.stringify({ failed: "no recipe" }));
    threadState = "stopped";
    await runner.advanceOnboarding({ only: [repo] });
    assert.equal((await row(repo)).onboarding_state, "failed");

    committed[repo] = JSON.stringify(agentRecipe);
    await runner.repoPushed({ repo, files: [".factory/setup.json"] });
    const mainRecipeRow = await row(repo);
    assert.deepEqual([mainRecipeRow.onboarding_state, onboarding.parseDetail(mainRecipeRow.onboarding_detail).recipeSource], ["needs_input", "committed"]);

    delete committed[repo];
    threadState = "running";
    await actions.writeRepoRequest(db, "onboard_repo", repo, new Date());
    await runner.onboardRepo(repo);
    const nextPr = `https://github.com/${repo}/pull/8`;
    sandboxOf((await detail(repo)).run?.sandboxId).files.set(runner.ONBOARDING_RESULT, JSON.stringify({ recipe: agentRecipe, prUrl: nextPr }));
    reviewerRuns.set(nextPr, ["bugbot", "kody"]);
    threadState = "stopped";
    await runner.advanceOnboarding({ only: [repo] });
    threadState = "running";
    assert.equal((await detail(repo)).recipePr, nextPr);
    await runner.advanceOnboarding({ only: [repo] });
    assert.deepEqual((await row(repo)).required_reviewers, ["bugbot", "kody"], `a new onboarding detects Kody after main supplied the previous recipe (${completion})`);
  }

  const probeKeys = ["reviewerProbe", "bugbotProbe"] as const;
  const resetProbe: Record<string, { retainedKeys: string[]; requiredReviewers: string[] }> = {};
  for (const key of probeKeys) {
    const repo = `${NS}/retry-with-${key.toLowerCase()}`;
    const pr = `https://github.com/${repo}/pull/5`;
    const probe = { pr, since: new Date(0).toISOString() };
    const storedProbe = key === "reviewerProbe" ? { ...probe, pending: ["bugbot", "kody"] } : probe;
    await db.insert(repoSettings).values({
      repo,
      onboarding_state: "needs_input",
      onboarding_started_at: probeStartedAt,
      onboarding_detail: sql`${JSON.stringify({ recipe: agentRecipe, recipeSource: "agent", [key]: storedProbe })}::jsonb`,
      updated_at: probeStartedAt,
      updated_by: "test",
    });
    let requested: RepoRow | undefined;
    runner.onboardingRuntime.reviewersRan = async (checking) => {
      if (checking !== pr) return readReviewers(checking);
      await actions.writeRepoRequest(db, "onboard_repo", repo, new Date());
      requested = await row(repo);
      return { ran: [], complete: true };
    };
    try {
      await runner.advanceOnboarding({ only: [repo] });
    } finally {
      runner.onboardingRuntime.reviewersRan = readReviewers;
    }
    assert.ok(requested, `the Retry landed during the ${key} lookup`);
    const stored = requested.onboarding_detail ?? {};
    committed[repo] = JSON.stringify(agentRecipe);
    const accepted = await runner.onboardRepo(repo);
    assert.equal("recipe" in accepted && accepted.recipe, "committed");
    resetProbe[key] = {
      retainedKeys: probeKeys.filter((storedKey) => Object.hasOwn(stored, storedKey)),
      requiredReviewers: (await row(repo)).required_reviewers,
    };
  }

  const legacyManualRepo = `${NS}/legacy-probe-with-delayed-agent`;
  const legacyManualPr = await writeLegacyProbe(legacyManualRepo);
  await db.update(repoSettings).set({
    onboarding_started_at: probeStartedAt,
    onboarding_detail: sql`${repoSettings.onboarding_detail} || ${JSON.stringify({ recipe: agentRecipe, recipeSource: "agent", recipePr: legacyManualPr })}::jsonb`,
  }).where(eq(repoSettings.repo, legacyManualRepo));
  await pauseAtTransaction("before", () => runner.onboardRepo(legacyManualRepo), async () => {
    await writeRepository(db, { ...manual, repo: legacyManualRepo, expectedRequiredReviewers: ["retired-bot"], requiredReviewers: [] }, OWNER, new Date());
  });
  const delayedPr = `https://github.com/${legacyManualRepo}/pull/7`;
  await completeAgent(legacyManualRepo, { prUrl: delayedPr });
  assert.equal((await detail(legacyManualRepo)).recipePr, delayedPr, "the agent still records the recipe for the same onboarding");
  await runner.advanceOnboarding({ only: [legacyManualRepo] });
  const legacyManual = { afterDelayedAgent: (await row(legacyManualRepo)).required_reviewers, afterRetry: await reviewersAfterRetry(legacyManualRepo) };

  const only = `${NS}/only-included`;
  const outside = {
    reviewerProbe: `${NS}/only-excluded-reviewer-probe`,
    bugbotProbe: `${NS}/only-excluded-bugbot-probe`,
    run: `${NS}/only-excluded-run`,
    state: `${NS}/only-excluded-building`,
  };
  await watch(only, ["bugbot", "kody"], []);
  await watch(outside.reviewerProbe, ["bugbot", "kody"], []);
  reviewerRuns.set(await writeLegacyProbe(outside.bugbotProbe), ["bugbot"]);
  await insert(outside.run, "analyzing", { run: { kind: "agent", machine: "other-runner", startedAt: new Date(0).toISOString() } });
  await insert(outside.state, "building", { recipe });
  const excluded = Object.values(outside);
  const beforeOnly = await Promise.all(excluded.map(row));
  await runner.advanceOnboarding({ only: [only] });
  await checkProbe(only, ["bugbot", "kody"]);
  const afterOnly = await Promise.all(excluded.map(row));
  const changedOutsideOnly = excluded.filter((_, index) => !isDeepStrictEqual(beforeOnly[index], afterOnly[index])).map((repo) => repo.slice(NS.length + 1));
  await db.delete(repoSettings).where(inArray(repoSettings.repo, [only, ...excluded]));

  assert.deepEqual({ resetProbe, legacyManual, changedOutsideOnly }, {
    resetProbe: {
      reviewerProbe: { retainedKeys: [], requiredReviewers: ["bugbot"] },
      bugbotProbe: { retainedKeys: [], requiredReviewers: ["bugbot"] },
    },
    legacyManual: { afterDelayedAgent: [], afterRetry: ["bugbot", "kody"] },
    changedOutsideOnly: [],
  }, "Retry cancels stale lookups, manual save survives a delayed agent, and only limits changes to the named repo");

  const INCOMPLETE = `${NS}/incomplete-reviewer-report`;
  await watch(INCOMPLETE, [], ["bugbot"]);
  const kodyCheck = { id: 1, name: "Kody Code Review", status: "completed", conclusion: "skipped", app: { slug: "kody-ai" } };
  let report = { complete: false, kody: false };
  const stub = await serve(0, async (request) => {
    const url = new URL(request.url);
    switch (url.pathname) {
      case `/repos/${INCOMPLETE}/pulls/4`:
        return Response.json({ state: "open", merged_at: null, closed_at: null, head: { sha: "recipe-head", ref: "factory/onboarding", repo: { full_name: INCOMPLETE } } });
      case `/repos/${INCOMPLETE}/commits/recipe-head/check-runs`:
        return Response.json({
          total_count: Number(report.kody) + Number(!report.complete),
          check_runs: report.kody && url.searchParams.get("page") === "1" ? [kodyCheck] : [],
        });
      case `/repos/${INCOMPLETE}/commits/recipe-head/check-suites`:
        return Response.json({ total_count: Number(report.kody), check_suites: report.kody ? [{ id: 1 }] : [] });
      case `/repos/${INCOMPLETE}/commits/recipe-head/status`:
        return Response.json({ state: "pending", total_count: 0, statuses: [] });
      default:
        return new Response(null, { status: 404 });
    }
  });
  const probeDeadline = probeStartedAt.getTime() + config.factory.noCiGraceMinutes * 60_000;
  const probeTimeline: { required: string[]; pending: Reviewer[] | undefined }[] = [];
  try {
    runner.onboardingRuntime.reviewersRan = pullsClient({
      api: `http://localhost:${stub.port}`,
      tokens: { get: async () => "stub-token", evict: () => undefined },
    }).reviewersRan;
    for (const snapshot of [
      { at: probeDeadline - 1, complete: false, kody: false },
      { at: probeDeadline + 1, complete: false, kody: true },
      { at: probeDeadline + 2, complete: true, kody: false },
    ]) {
      report = snapshot;
      runner.onboardingRuntime.now = () => new Date(snapshot.at);
      await runner.advanceOnboarding({ only: [INCOMPLETE] });
      const settings = await row(INCOMPLETE);
      probeTimeline.push({ required: settings.required_reviewers, pending: settings.onboarding_detail?.reviewerProbe?.pending });
    }
  } finally {
    runner.onboardingRuntime.now = realNow;
    runner.onboardingRuntime.reviewersRan = readReviewers;
    await stub.close();
  }

  const STALE_VALID_MAIN = `${NS}/valid-main-after-failure`;
  await insert(STALE_VALID_MAIN, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
  await actions.writeRepoRequest(db, "onboard_repo", STALE_VALID_MAIN, new Date());
  await writeRepository(db, { ...manual, repo: STALE_VALID_MAIN, requiredReviewers: [] }, OWNER, new Date());
  committed[STALE_VALID_MAIN] = JSON.stringify(newRecipe);
  const staleValidPush = { repo: STALE_VALID_MAIN, files: [recipes.RECIPE_PATH], after: "old-valid" };
  await assert.rejects(pauseAtTransaction("before", () => runner.repoPushed(staleValidPush), async () => {
    committed[STALE_VALID_MAIN] = "{";
    await runner.repoPushed({ repo: STALE_VALID_MAIN, files: [recipes.RECIPE_PATH], after: "new-invalid" });
    assert.equal((await row(STALE_VALID_MAIN)).onboarding_state, "failed", "the newer invalid recipe committed its failure first");
  }), /changed while reading main/);
  await runner.repoPushed(staleValidPush);
  const afterStaleValid = await row(STALE_VALID_MAIN);
  const reviewersAfterStaleValid = await reviewersAfterRetry(STALE_VALID_MAIN);

  const STALE_INVALID_MAIN = `${NS}/invalid-main-after-retry`;
  await insert(STALE_INVALID_MAIN, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
  committed[STALE_INVALID_MAIN] = "{";
  await pauseAtTransaction("before", () => runner.repoPushed({ repo: STALE_INVALID_MAIN, files: [recipes.RECIPE_PATH] }), async () => {
    await actions.writeRepoRequest(db, "onboard_repo", STALE_INVALID_MAIN, new Date());
  });
  const afterStaleInvalid = await row(STALE_INVALID_MAIN);

  const LEGACY_SETTLED = `${NS}/settled-legacy-with-delayed-agent`;
  const legacySettledPr = await writeLegacyProbe(LEGACY_SETTLED);
  await db.update(repoSettings).set({
    onboarding_started_at: probeStartedAt,
    onboarding_detail: sql`${repoSettings.onboarding_detail} || ${JSON.stringify({ recipe: agentRecipe, recipeSource: "agent", recipePr: legacySettledPr })}::jsonb`,
  }).where(eq(repoSettings.repo, LEGACY_SETTLED));
  reviewerRuns.set(legacySettledPr, ["bugbot"]);
  await runner.advanceOnboarding({ only: [LEGACY_SETTLED] });
  await checkProbe(LEGACY_SETTLED, ["retired-bot", "bugbot"]);
  assert.equal((await detail(LEGACY_SETTLED)).reviewerProbePolicy, undefined, "consuming the old probe left no policy");
  await pauseAtTransaction("before", () => runner.onboardRepo(LEGACY_SETTLED), async () => {
    await writeRepository(db, { ...manual, repo: LEGACY_SETTLED, expectedRequiredReviewers: ["retired-bot", "bugbot"], requiredReviewers: [] }, OWNER, new Date());
  });
  const settledManualPolicy = (await detail(LEGACY_SETTLED)).reviewerProbePolicy;
  const settledDelayedPr = `https://github.com/${LEGACY_SETTLED}/pull/7`;
  await completeAgent(LEGACY_SETTLED, { prUrl: settledDelayedPr });
  assert.equal((await detail(LEGACY_SETTLED)).recipePr, settledDelayedPr, "the same-start agent still records its recipe");
  await runner.advanceOnboarding({ only: [LEGACY_SETTLED] });
  const settledManualReviewers = (await row(LEGACY_SETTLED)).required_reviewers;
  const settledRetryReviewers = await reviewersAfterRetry(LEGACY_SETTLED);

  assert.deepEqual({
    probeTimeline,
    staleValidMain: {
      state: afterStaleValid.onboarding_state,
      setup: afterStaleValid.onboarding_detail?.recipe?.setup,
      rebuild: afterStaleValid.onboarding_detail?.rebuild?.reason,
      afterRetry: reviewersAfterStaleValid,
    },
    staleInvalidMain: { state: afterStaleInvalid.onboarding_state, failure: afterStaleInvalid.onboarding_detail?.failure?.reason },
    settledLegacy: { policy: settledManualPolicy, afterDelayedAgent: settledManualReviewers, afterRetry: settledRetryReviewers },
  }, {
    probeTimeline: [
      { required: ["bugbot"], pending: ["bugbot", "kody"] },
      { required: ["bugbot", "kody"], pending: ["bugbot"] },
      { required: ["kody"], pending: undefined },
    ],
    staleValidMain: { state: "failed", setup: oldRecipe.setup, rebuild: undefined, afterRetry: [] },
    staleInvalidMain: { state: "analyzing", failure: undefined },
    settledLegacy: { policy: { phase: "completed", manual: true }, afterDelayedAgent: [], afterRetry: ["bugbot", "kody"] },
  }, "incomplete reports keep watching, stale main reads do not change newer state, and settled legacy saves keep reviewers off until Retry");

  const FIXED_MAIN = `${NS}/valid-main-retry`;
  await insert(FIXED_MAIN, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
  await actions.writeRepoRequest(db, "onboard_repo", FIXED_MAIN, new Date());
  await writeRepository(db, { ...manual, repo: FIXED_MAIN, requiredReviewers: [] }, OWNER, new Date());
  committed[FIXED_MAIN] = "{";
  const capturedInvalid = Promise.withResolvers<void>();
  const releaseInvalid = Promise.withResolvers<void>();
  runner.onboardingRuntime.committedRecipe = async (repo) => {
    runner.onboardingRuntime.committedRecipe = readCommitted;
    assert.equal(repo, FIXED_MAIN);
    const text = await readCommitted(repo);
    capturedInvalid.resolve();
    await releaseInvalid.promise;
    return text;
  };
  const invalidPush = runner.repoPushed({ repo: FIXED_MAIN, files: [recipes.RECIPE_PATH], after: "old-invalid" });
  const fixPush = { repo: FIXED_MAIN, files: [recipes.RECIPE_PATH], after: "new-valid" };
  try {
    await Promise.race([capturedInvalid.promise, invalidPush.then(() => { throw new Error("the invalid push did not read main"); })]);
    committed[FIXED_MAIN] = JSON.stringify(newRecipe);
    await assert.rejects(pauseAtTransaction("before", () => runner.repoPushed(fixPush), async () => {
      releaseInvalid.resolve();
      await invalidPush;
      assert.equal((await row(FIXED_MAIN)).onboarding_state, "failed", "the old invalid push records its failure first");
    }), /changed while reading main/);
  } finally {
    runner.onboardingRuntime.committedRecipe = readCommitted;
    releaseInvalid.resolve();
    await invalidPush;
  }
  const beforeRetry = await row(FIXED_MAIN);
  assert.deepEqual([beforeRetry.onboarding_state, beforeRetry.onboarding_detail?.recipe?.setup], ["failed", oldRecipe.setup]);
  await runner.repoPushed(fixPush);
  const recovered = await row(FIXED_MAIN);
  assert.deepEqual([
    recovered.onboarding_state, recovered.onboarding_detail?.recipe?.setup,
    recovered.onboarding_detail?.reviewerProbePolicy, recovered.required_reviewers,
  ], ["needs_input", newRecipe.setup, { phase: "completed", manual: true }, []], "retry picks up the fix without losing the manual reviewer choice");

  const unrelatedPr = `https://github.com/${NS}/unrelated/pull/4`;
  const notAPull = `https://github.com/${NS}/not-a-pull/issues/4`;
  const scopeReads: string[] = [];
  const allowedReads: string[] = [];
  runner.onboardingRuntime.reviewersRan = async (pr) => {
    scopeReads.push(pr);
    return { ran: ["bugbot", "kody"], complete: true };
  };
  try {
    for (const scenario of ["same", "case-variant", "unrelated", "not-a-pull"]) {
      const repo = `${NS}/agent-pr-${scenario}`;
      const allowed = scenario === "same" || scenario === "case-variant";
      const prRepo = scenario === "case-variant" ? repo.toUpperCase() : repo;
      const prUrl = scenario === "unrelated" ? unrelatedPr : `https://github.com/${prRepo}/${allowed ? "pull" : "issues"}/7`;
      if (allowed) allowedReads.push(prUrl);
      await insert(repo, "analyzing");
      await runner.onboardRepo(repo);
      await completeAgent(repo, { prUrl });
      const accepted = await row(repo);
      assert.deepEqual([
        accepted.onboarding_state, accepted.onboarding_detail?.recipe, accepted.onboarding_detail?.recipeSource,
        accepted.onboarding_detail?.recipePr, accepted.onboarding_detail?.reviewerProbe?.pr,
      ], ["needs_input", agentRecipe, "agent", allowed ? prUrl : undefined, allowed ? prUrl : undefined], scenario);
      await runner.advanceOnboarding({ only: [repo] });
      await checkProbe(repo, allowed ? ["bugbot", "kody"] : ["bugbot"]);
    }

    const schemaRejected = `${NS}/agent-pr-not-a-string`;
    await insert(schemaRejected, "analyzing");
    await runner.onboardRepo(schemaRejected);
    sandboxOf((await detail(schemaRejected)).run?.sandboxId).files.set(runner.ONBOARDING_RESULT, JSON.stringify({ recipe: agentRecipe, prUrl: 42 }));
    threadState = "stopped";
    try {
      await runner.advanceOnboarding({ only: [schemaRejected] });
    } finally {
      threadState = "running";
    }
    assert.equal((await row(schemaRejected)).onboarding_state, "failed");
    assert.equal((await detail(schemaRejected)).recipe, undefined);
    assert.match((await detail(schemaRejected)).failure?.reason ?? "", /result has no valid recipe/);

    for (const key of probeKeys) {
      for (const scenario of ["unrelated", "not-a-pull"]) {
        const repo = `${NS}/stored-${key.toLowerCase()}-${scenario}`;
        const pr = scenario === "unrelated" ? unrelatedPr : notAPull;
        const probe = { pr, since: probeStartedAt.toISOString() };
        const stored = { [key]: key === "bugbotProbe" ? probe : { ...probe, pending: ["bugbot", "kody"] }, summary: "keep me" };
        await insert(repo, "needs_input");
        await db.update(repoSettings).set({ onboarding_detail: sql`${JSON.stringify(stored)}::jsonb`, required_reviewers: ["retired-bot"] }).where(eq(repoSettings.repo, repo));
        await runner.advanceOnboarding({ only: [repo] });
        await checkProbe(repo, ["retired-bot"]);
        assert.deepEqual((await row(repo)).onboarding_detail, { summary: "keep me" }, `${key} ${scenario} is removed without changing the rest of the detail`);
      }
    }

    const replacedProbe = `${NS}/scope-stale-probe`;
    const replacement = {
      pr: `https://github.com/${replacedProbe}/pull/8`, since: probeStartedAt.toISOString(), pending: ["kody"],
    } satisfies NonNullable<OnboardingDetail["reviewerProbe"]>;
    await insert(replacedProbe, "needs_input", { reviewerProbe: { ...replacement, pr: unrelatedPr } });
    await pauseAtTransaction("before", () => runner.advanceOnboarding({ only: [replacedProbe] }), async () => {
      await db.update(repoSettings).set({ onboarding_detail: { reviewerProbe: replacement } }).where(eq(repoSettings.repo, replacedProbe));
    });
    assert.deepEqual((await row(replacedProbe)).onboarding_detail?.reviewerProbe, replacement, "invalidating an old probe does not clear its replacement");
    assert.deepEqual((await row(replacedProbe)).required_reviewers, ["bugbot"]);
    assert.deepEqual(scopeReads, allowedReads, "only pull requests in the registered repository are queried");
  } finally {
    runner.onboardingRuntime.reviewersRan = readReviewers;
  }

  for (const source of ["main", "abandoned-agent"]) {
    const repo = `${NS}/legacy-analyzing-${source}`;
    if (source === "main") {
      await insert(repo, "analyzing");
      committed[repo] = "{";
      await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
    } else {
      await insert(repo, "analyzing", { run: { kind: "agent", machine: "another-machine", startedAt: new Date(Date.now() - 31 * 60_000).toISOString() } });
      await runner.advanceOnboarding({ only: [repo] });
    }
    assert.deepEqual([(await row(repo)).onboarding_state, (await detail(repo)).reviewerProbePolicy], ["failed", { phase: "pending", manual: false }], source);
    await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, new Date());
    assert.deepEqual((await detail(repo)).reviewerProbePolicy, { phase: "pending", manual: true }, source);
    assert.deepEqual(await reviewersAfterRetry(repo), [], source);
    assert.deepEqual((await detail(repo)).reviewerProbePolicy, { phase: "completed", manual: true }, source);
  }

  const ACTIVE_MAIN = `${NS}/invalid-main-during-agent`;
  await insert(ACTIVE_MAIN, "analyzing", { recipe: oldRecipe, recipeSource: "committed" });
  const sameStart = new Date();
  await db.update(repoSettings).set({ onboarding_started_at: sameStart }).where(eq(repoSettings.repo, ACTIVE_MAIN));
  committed[ACTIVE_MAIN] = "{";
  let activeAgent: OnboardingDetail["run"];
  await pauseAtTransaction("before", () => runner.repoPushed({ repo: ACTIVE_MAIN, files: [recipes.RECIPE_PATH] }), async () => {
    assert.deepEqual(await runner.onboardRepo(ACTIVE_MAIN), { repo: ACTIVE_MAIN, agent: "thread-onb" });
    activeAgent = (await detail(ACTIVE_MAIN)).run;
    assert.equal(activeAgent?.kind, "agent");
  });
  const afterInvalid = await row(ACTIVE_MAIN);
  assert.deepEqual([
    afterInvalid.onboarding_started_at, afterInvalid.onboarding_state, afterInvalid.onboarding_detail?.run, afterInvalid.onboarding_detail?.failure,
  ], [sameStart, "analyzing", activeAgent, undefined], "an invalid main read cannot clear a same-start agent run");
  assert.deepEqual(await leases(), [[slotA, "onboarding", ACTIVE_MAIN]]);
  await completeAgent(ACTIVE_MAIN, { failed: "no recipe" });
  const afterAgentFailure = await row(ACTIVE_MAIN);
  assert.deepEqual([
    afterAgentFailure.onboarding_state, afterAgentFailure.onboarding_detail?.run, afterAgentFailure.onboarding_detail?.failure?.reason,
    afterAgentFailure.onboarding_detail?.reviewerProbePolicy, await leases(),
  ], ["failed", undefined, "The onboarding agent could not write a recipe: no recipe", { phase: "pending", manual: false }, []], "the agent can record its own failure even with a prior recipe on the row");

  const agentPushOutcomes = [];
  for (const arrival of ["during-read", "already-running"]) {
    const repo = `${NS}/agent-push-${arrival}`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    await insert(repo, "analyzing");
    await actions.writeRepoRequest(db, "onboard_repo", repo, sameStart);
    await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);

    let agentRun: OnboardingDetail["run"];
    if (arrival === "during-read") {
      const readingMain = Promise.withResolvers<void>();
      const releaseMain = Promise.withResolvers<void>();
      runner.onboardingRuntime.committedRecipe = async () => {
        runner.onboardingRuntime.committedRecipe = readCommitted;
        readingMain.resolve();
        await releaseMain.promise;
        return recipeFile(JSON.stringify(oldRecipe));
      };
      const pushing = runner.repoPushed(push);
      try {
        await Promise.race([readingMain.promise, pushing.then(() => assert.fail("the push did not read main"))]);
        assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
        agentRun = (await detail(repo)).run;
      } finally {
        runner.onboardingRuntime.committedRecipe = readCommitted;
        releaseMain.resolve();
        await pushing;
      }
    } else {
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
      agentRun = (await detail(repo)).run;
      committed[repo] = JSON.stringify(oldRecipe);
      await runner.repoPushed(push);
    }

    const waiting = await row(repo);
    assert.deepEqual([waiting.onboarding_started_at, waiting.onboarding_state, waiting.onboarding_detail?.run, await leases()],
      [sameStart, "analyzing", agentRun, [[slotA, "onboarding", repo]]], "a recipe push keeps the running agent and its lease");
    committed[repo] = JSON.stringify(newRecipe);
    let rereads = 0;
    runner.onboardingRuntime.committedRecipe = async (reading) => {
      if (reading === repo && ++rereads === 1) throw new Error("main is temporarily unavailable");
      return readCommitted(reading);
    };
    try {
      await runner.advanceOnboarding({ only: [repo] });
      assert.equal(rereads, 0, "main is not reread while the agent is still working");
      await completeAgent(repo, arrival === "during-read" ? { failed: "no recipe" } : { prUrl: `https://github.com/${repo}/pull/7` });
      await runner.advanceOnboarding({ only: [repo] });
      await runner.advanceOnboarding({ only: [repo] });
      await runner.advanceOnboarding({ only: [repo] });
    } finally {
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
    const refreshed = await row(repo);
    agentPushOutcomes.push({
      arrival, rereads, state: refreshed.onboarding_state, source: refreshed.onboarding_detail?.recipeSource,
      recipe: refreshed.onboarding_detail?.recipe, run: refreshed.onboarding_detail?.run,
      policy: refreshed.onboarding_detail?.reviewerProbePolicy, reviewers: refreshed.required_reviewers,
    });
  }

  const RETRY_DEFERRED = `${NS}/retry-during-deferred-main`;
  await insert(RETRY_DEFERRED, "analyzing");
  await actions.writeRepoRequest(db, "onboard_repo", RETRY_DEFERRED, sameStart);
  assert.deepEqual(await runner.onboardRepo(RETRY_DEFERRED), { repo: RETRY_DEFERRED, agent: "thread-onb" });
  committed[RETRY_DEFERRED] = JSON.stringify(newRecipe);
  await runner.repoPushed({ repo: RETRY_DEFERRED, files: [recipes.RECIPE_PATH] });
  const startedRecheck = Promise.withResolvers<void>();
  const releaseRecheck = Promise.withResolvers<void>();
  let retryReads = 0;
  runner.onboardingRuntime.committedRecipe = async (repo) => {
    assert.equal(repo, RETRY_DEFERRED);
    retryReads++;
    startedRecheck.resolve();
    await releaseRecheck.promise;
    return readCommitted(repo);
  };
  const finishing = (async () => {
    await completeAgent(RETRY_DEFERRED, { failed: "no recipe" });
    await runner.advanceOnboarding({ only: [RETRY_DEFERRED] });
  })();
  const nextStart = new Date(sameStart.getTime() + 1);
  const recheckInFlight = await Promise.race([startedRecheck.promise.then(() => true), finishing.then(() => false)]);
  try {
    await actions.writeRepoRequest(db, "onboard_repo", RETRY_DEFERRED, nextStart);
  } finally {
    releaseRecheck.resolve();
    try {
      await finishing;
      await runner.advanceOnboarding({ only: [RETRY_DEFERRED] });
    } finally {
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
  }
  const afterDeferredRetry = await row(RETRY_DEFERRED);

  const graceOutcomes = [];
  for (const detected of [[], ["kody"]] satisfies Reviewer[][]) {
    const repo = `${NS}/grace-crossing-${detected[0] ?? "empty"}`;
    const pr = await watch(repo, [], ["bugbot"]);
    const startedListing = Promise.withResolvers<void>();
    const releaseListing = Promise.withResolvers<void>();
    let now = probeDeadline - 1;
    runner.onboardingRuntime.now = () => new Date(now);
    runner.onboardingRuntime.reviewersRan = async (checking) => {
      assert.equal(checking, pr);
      startedListing.resolve();
      await releaseListing.promise;
      return { ran: detected, complete: true };
    };
    const probing = runner.advanceOnboarding({ only: [repo] });
    try {
      await Promise.race([startedListing.promise, probing.then(() => assert.fail("the reviewer listing did not start"))]);
      now = probeDeadline + 1;
    } finally {
      releaseListing.resolve();
      runner.onboardingRuntime.reviewersRan = readReviewers;
      try {
        await probing;
        const crossing = await row(repo);
        await runner.advanceOnboarding({ only: [repo] });
        const afterGrace = await row(repo);
        graceOutcomes.push({
          crossing: [crossing.required_reviewers, crossing.onboarding_detail?.reviewerProbe?.pending],
          afterGrace: [afterGrace.required_reviewers, afterGrace.onboarding_detail?.reviewerProbe?.pending],
        });
      } finally {
        runner.onboardingRuntime.now = realNow;
      }
    }
  }

  assert.deepEqual({
    agentPushOutcomes,
    retry: [recheckInFlight, retryReads, afterDeferredRetry.onboarding_started_at, afterDeferredRetry.onboarding_state, afterDeferredRetry.onboarding_detail?.recipe],
    graceOutcomes,
  }, {
    agentPushOutcomes: ["during-read", "already-running"].map((arrival) => ({
      arrival, rereads: 2, state: "needs_input", source: "committed", recipe: newRecipe, run: undefined,
      policy: { phase: "completed", manual: true }, reviewers: [],
    })),
    retry: [true, 1, nextStart, "analyzing", undefined],
    graceOutcomes: [
      { crossing: [["bugbot"], ["bugbot", "kody"]], afterGrace: [[], undefined] },
      { crossing: [["bugbot", "kody"], ["bugbot"]], afterGrace: [["kody"], undefined] },
    ],
  }, "a push survives either agent outcome and a lookup crossing the deadline settles only the reviewers it saw");

  const RESTORED_MAIN = `${NS}/push-restores-main-during-recheck`;
  await insert(RESTORED_MAIN, "needs_input", { recipe: oldRecipe, recipeSource: "committed", recheckMain: true });
  committed[RESTORED_MAIN] = JSON.stringify(newRecipe);
  const capturedRecheck = Promise.withResolvers<void>();
  const releaseRecheckRead = Promise.withResolvers<void>();
  runner.onboardingRuntime.committedRecipe = async (repo) => {
    assert.equal(repo, RESTORED_MAIN);
    runner.onboardingRuntime.committedRecipe = readCommitted;
    const text = await readCommitted(repo);
    capturedRecheck.resolve();
    await releaseRecheckRead.promise;
    return text;
  };
  const rechecking = runner.advanceOnboarding({ only: [RESTORED_MAIN] });
  let afterRestoringPush: RepoRow["onboarding_detail"];
  try {
    await Promise.race([capturedRecheck.promise, rechecking.then(() => assert.fail("the recheck did not read main"))]);
    committed[RESTORED_MAIN] = JSON.stringify(oldRecipe);
    await runner.repoPushed({ repo: RESTORED_MAIN, files: [recipes.RECIPE_PATH] });
    afterRestoringPush = (await row(RESTORED_MAIN)).onboarding_detail;
  } finally {
    runner.onboardingRuntime.committedRecipe = readCommitted;
    releaseRecheckRead.resolve();
    await rechecking;
  }
  const afterDelayedRecheck = (await row(RESTORED_MAIN)).onboarding_detail;

  const recoveryOutcomes = [];
  for (const path of ["push", "recheck"]) {
    const repo = `${NS}/main-${path}-clears-failure`;
    await insert(repo, "failed", {
      recipe: oldRecipe,
      recipeSource: "committed",
      failure: { reason: "The onboarding agent could not write a recipe: no recipe", at: sameStart.toISOString() },
      ...(path === "recheck" && { recheckMain: true }),
    });
    committed[repo] = JSON.stringify(path === "push" ? oldRecipe : newRecipe);
    if (path === "push") await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
    else await runner.advanceOnboarding({ only: [repo] });
    const recovered = await row(repo);
    recoveryOutcomes.push({
      path, state: recovered.onboarding_state, recipe: recovered.onboarding_detail?.recipe,
      missingSecrets: recovered.onboarding_detail?.missingSecrets, run: recovered.onboarding_detail?.run,
      failure: recovered.onboarding_detail?.failure,
    });
  }

  assert.deepEqual({
    restoredMain: [afterRestoringPush, afterDelayedRecheck].map((stored) => ({
      recipe: stored?.recipe, source: stored?.recipeSource, recheckMain: stored?.recheckMain,
    })),
    recoveryOutcomes,
  }, {
    restoredMain: [
      { recipe: oldRecipe, source: "committed", recheckMain: undefined },
      { recipe: oldRecipe, source: "committed", recheckMain: undefined },
    ],
    recoveryOutcomes: [
      { path: "push", state: "needs_input", recipe: oldRecipe, missingSecrets: ["API_KEY"], run: undefined, failure: undefined },
      { path: "recheck", state: "needs_input", recipe: newRecipe, missingSecrets: ["API_KEY"], run: undefined, failure: undefined },
    ],
  }, "an accepted push invalidates a delayed recheck and valid main clears the failure while waiting for secrets");

  const mainWhileRechecking = [];
  for (const outcome of ["deleted-with-recipe", "deleted-without-recipe", "invalid"] as const) {
    const repo = `${NS}/recheck-${outcome}`;
    const cached = outcome === "deleted-without-recipe" ? undefined : oldRecipe;
    await insert(repo, cached ? "needs_input" : "failed", { ...(cached && { recipe: cached, recipeSource: "agent" }), recheckMain: true });
    committed[repo] = JSON.stringify(newRecipe);
    const captured = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    runner.onboardingRuntime.committedRecipe = async (reading) => {
      assert.equal(reading, repo);
      runner.onboardingRuntime.committedRecipe = readCommitted;
      const text = await readCommitted(reading);
      captured.resolve();
      await resume.promise;
      return text;
    };
    const recheck = runner.advanceOnboarding({ only: [repo] });
    let afterPush: RepoRow;
    let skipped: string | undefined;
    try {
      await Promise.race([captured.promise, recheck.then(() => assert.fail("the recheck did not read main"))]);
      committed[repo] = outcome === "invalid" ? "{" : null;
      const result = await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
      skipped = "skipped" in result ? result.skipped : undefined;
      afterPush = await row(repo);
    } finally {
      runner.onboardingRuntime.committedRecipe = readCommitted;
      resume.resolve();
      await recheck;
    }
    mainWhileRechecking.push({
      outcome, skipped, afterPush: afterPush.onboarding_detail?.recheckMain,
      unchanged: isDeepStrictEqual(await row(repo), afterPush),
      state: afterPush.onboarding_state, recipe: afterPush.onboarding_detail?.recipe,
      source: afterPush.onboarding_detail?.recipeSource, rebuild: afterPush.onboarding_detail?.rebuild?.reason,
      failure: afterPush.onboarding_detail?.failure?.reason,
    });
  }

  const completionRaces = [];
  for (const [order, outcome] of [["before", "recipe"], ["after", "recipe"], ["after", "failure"], ["after", "no-result"]] as const) {
    const repo = `${NS}/agent-completion-${order}-${outcome}`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
    await actions.writeRepoRequest(db, "onboard_repo", repo, sameStart);
    await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    const run = (await detail(repo)).run;
    const box = sandboxOf(run?.sandboxId);
    const prUrl = `https://github.com/${repo}/pull/7`;
    const checks = [{ name: "test", command: "bun test", ok: true }];
    if (outcome === "recipe") box.files.set(runner.ONBOARDING_RESULT, JSON.stringify({ recipe: agentRecipe, prUrl, checks }));
    if (outcome === "failure") box.files.set(runner.ONBOARDING_RESULT, JSON.stringify({ failed: "no recipe" }));
    committed[repo] = JSON.stringify(oldRecipe);
    await runner.repoPushed(push);

    let earlyRelease: boolean | undefined;
    threadState = "stopped";
    try {
      await pauseAtTransaction(order, () => runner.advanceOnboarding({ only: [repo] }), async () => {
        assert.equal(box.terminated, true);
        const atPush = await row(repo);
        earlyRelease = atPush.onboarding_state === "analyzing" && atPush.onboarding_detail?.run === undefined;
        if (order === "before") {
          assert.deepEqual([atPush.onboarding_detail?.run, await leases()], [run, [[slotA, "onboarding", repo]]]);
        }
        committed[repo] = JSON.stringify(newRecipe);
        await runner.repoPushed(push);
      });
    } finally {
      threadState = "running";
    }
    await runner.advanceOnboarding({ only: [repo] });
    const final = await row(repo);
    completionRaces.push({
      order, outcome, earlyRelease, state: final.onboarding_state, recipe: final.onboarding_detail?.recipe,
      source: final.onboarding_detail?.recipeSource, run: final.onboarding_detail?.run, leases: await leases(),
      pending: final.onboarding_detail?.recheckMain, failure: final.onboarding_detail?.failure?.reason,
      prUrl: final.onboarding_detail?.recipePr, checks: final.onboarding_detail?.checks,
      policy: final.onboarding_detail?.reviewerProbePolicy, reviewers: final.required_reviewers,
    });
  }

  const RETRY_FINISHING = `${NS}/retry-during-agent-completion`;
  await insert(RETRY_FINISHING, "analyzing");
  await actions.writeRepoRequest(db, "onboard_repo", RETRY_FINISHING, sameStart);
  assert.deepEqual(await runner.onboardRepo(RETRY_FINISHING), { repo: RETRY_FINISHING, agent: "thread-onb" });
  await runner.repoPushed({ repo: RETRY_FINISHING, files: [recipes.RECIPE_PATH] });
  let retriedRun: OnboardingDetail["run"];
  await pauseAtTransaction("before", () => completeAgent(RETRY_FINISHING, { prUrl: `https://github.com/${RETRY_FINISHING}/pull/7` }), async () => {
    await actions.writeRepoRequest(db, "onboard_repo", RETRY_FINISHING, nextStart);
    assert.deepEqual(await runner.onboardRepo(RETRY_FINISHING), { repo: RETRY_FINISHING, agent: "thread-onb" });
    retriedRun = (await detail(RETRY_FINISHING)).run;
  });
  const retried = await row(RETRY_FINISHING);
  assert.deepEqual([
    retried.onboarding_started_at, retried.onboarding_state, retried.onboarding_detail?.run, retried.onboarding_detail?.recipe,
    retried.onboarding_detail?.recipePr, retried.onboarding_detail?.recheckMain, await leases(),
  ], [nextStart, "analyzing", retriedRun, undefined, undefined, undefined, [[slotA, "onboarding", RETRY_FINISHING]]], "a delayed completion leaves a newer run and lease intact");
  await completeAgent(RETRY_FINISHING, { failed: "no recipe" });

  const RECHECK_BUILDS = `${NS}/stale-invalid-after-recheck-build`;
  await insert(RECHECK_BUILDS, "failed", {
    recipe: oldRecipe, recipeSource: "committed", recheckMain: true,
    failure: { reason: "no recipe", at: sameStart.toISOString() },
  });
  committed[RECHECK_BUILDS] = "{";
  const racedPush = { repo: RECHECK_BUILDS, files: [recipes.RECIPE_PATH] };
  let newBuild: OnboardingDetail["run"];
  const invalidWrite = await pauseAtTransaction("before", () => runner.repoPushed(racedPush), async () => {
    committed[RECHECK_BUILDS] = JSON.stringify(valid);
    await runner.advanceOnboarding({ only: [RECHECK_BUILDS] });
    newBuild = (await detail(RECHECK_BUILDS)).run;
    assert.equal(newBuild?.kind, "build", "the recheck started a build with the corrected recipe");
  }).then(() => undefined, (error: unknown) => error);
  const afterInvalidWrite = await row(RECHECK_BUILDS);
  let retryReadsMain = 0;
  runner.onboardingRuntime.committedRecipe = async (repo) => {
    if (repo === RECHECK_BUILDS) retryReadsMain++;
    return readCommitted(repo);
  };
  try {
    await runner.repoPushed(racedPush);
  } finally {
    runner.onboardingRuntime.committedRecipe = readCommitted;
  }
  const afterRetry = await row(RECHECK_BUILDS);
  await db.update(repoSettings).set({ enabled: false }).where(eq(repoSettings.repo, RECHECK_BUILDS));
  await finishBuild(RECHECK_BUILDS, 0);
  await runner.advanceOnboarding({ only: [RECHECK_BUILDS] });

  assert.deepEqual({
    mainWhileRechecking, completionRaces,
    staleInvalid: {
      retries: invalidWrite instanceof Error && /changed while reading main/.test(invalidWrite.message),
      mainReads: retryReadsMain,
      rows: [afterInvalidWrite, afterRetry].map((r) => [r.onboarding_state, r.onboarding_detail?.recipe, r.onboarding_detail?.run, r.onboarding_detail?.failure]),
      image: (await detail(RECHECK_BUILDS)).image?.recipeHash,
    },
  }, {
    mainWhileRechecking: [
      { outcome: "deleted-with-recipe", skipped: undefined, afterPush: undefined, unchanged: true, state: "needs_input", recipe: oldRecipe, source: "agent", rebuild: "the recipe changed on main", failure: undefined },
      { outcome: "deleted-without-recipe", skipped: "no recipe yet", afterPush: undefined, unchanged: true, state: "failed", recipe: undefined, source: undefined, rebuild: undefined, failure: undefined },
      { outcome: "invalid", skipped: undefined, afterPush: undefined, unchanged: true, state: "failed", recipe: oldRecipe, source: "agent", rebuild: undefined, failure: `main's ${recipes.RECIPE_PATH} is not a valid recipe: ${recipes.RECIPE_PATH} is not valid JSON.` },
    ],
    completionRaces: [["before", "recipe"], ["after", "recipe"], ["after", "failure"], ["after", "no-result"]].map(([order, outcome]) => ({
      order, outcome, earlyRelease: false, state: "needs_input", recipe: newRecipe, source: "committed", run: undefined,
      leases: [], pending: undefined, failure: undefined,
      prUrl: outcome === "recipe" ? `https://github.com/${NS}/agent-completion-${order}-${outcome}/pull/7` : undefined,
      checks: outcome === "recipe" ? [{ name: "test", command: "bun test", ok: true }] : undefined,
      policy: { phase: "completed", manual: true }, reviewers: [],
    })),
    staleInvalid: { retries: true, mainReads: 1, rows: [["building", valid, newBuild, undefined], ["building", valid, newBuild, undefined]], image: recipeHash(valid) },
  }, "main results and agent completion leave the newest recipe and its build in place");

  const delayedMain = { ...oldRecipe, setup: ["delayed-main"] };
  const currentMain = { ...newRecipe, setup: ["current-main"] };
  const ownerRebuild = "the owner asked for a rebuild";
  const validPushConflicts = [];
  for (const winner of ["recheck", "push", "rebuild", "flag"] as const) {
    const repo = `${NS}/stale-replacement-after-${winner}`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    if (winner === "recheck") {
      await insert(repo, "analyzing");
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
      committed[repo] = JSON.stringify(delayedMain);
      await runner.repoPushed(push);
      await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
      const queued = await detail(repo);
      assert.deepEqual([queued.recipe, queued.recipeSource, queued.recheckMain, queued.run, queued.failure],
        [agentRecipe, "agent", true, undefined, undefined]);
    } else {
      await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
      committed[repo] = JSON.stringify(delayedMain);
    }

    let accepted: RepoRow | undefined;
    const conflict = await pauseAtTransaction("before", () => runner.repoPushed(push), async () => {
      committed[repo] = JSON.stringify(newRecipe);
      if (winner === "recheck") await runner.advanceOnboarding({ only: [repo] });
      if (winner === "push") await runner.repoPushed(push);
      if (winner === "rebuild") await runner.requestRebuild(repo, ownerRebuild);
      if (winner === "flag") {
        await db.update(repoSettings).set({
          onboarding_detail: { recipe: oldRecipe, recipeSource: "committed", recheckMain: true },
        }).where(eq(repoSettings.repo, repo));
      }
      accepted = await row(repo);
    }).then(() => undefined, (error: unknown) => error);
    assert.ok(accepted);
    const settled = accepted.onboarding_detail;
    assert.deepEqual([settled?.recipe, settled?.recheckMain, settled?.rebuild?.reason, settled?.failure], [
      winner === "push" || winner === "recheck" ? newRecipe : oldRecipe,
      winner === "flag" ? true : undefined,
      winner === "flag" ? undefined : winner === "rebuild" ? ownerRebuild : "the recipe changed on main",
      undefined,
    ], winner);
    const untouched = isDeepStrictEqual(await row(repo), accepted);
    committed[repo] = JSON.stringify(currentMain);
    await runner.repoPushed(push);
    const retried = await detail(repo);
    validPushConflicts.push({
      winner, conflicted: conflict instanceof Error && /changed while reading main/.test(conflict.message), untouched,
      recipe: retried.recipe, source: retried.recipeSource, pending: retried.recheckMain,
    });
  }

  const invalidThenRemoved = `${NS}/invalid-main-deleted-without-recipe`;
  const recipePush = { repo: invalidThenRemoved, files: [recipes.RECIPE_PATH] };
  await insert(invalidThenRemoved, "analyzing");
  committed[invalidThenRemoved] = "{";
  await runner.repoPushed(recipePush);
  const invalidRecipe = await row(invalidThenRemoved);
  assert.equal(invalidRecipe.onboarding_state, "failed");
  assert.match(invalidRecipe.onboarding_detail?.failure?.reason ?? "", /not a valid recipe/);
  committed[invalidThenRemoved] = null;
  await runner.repoPushed(recipePush);
  const removed = await row(invalidThenRemoved);
  assert.deepEqual([removed.onboarding_state, removed.onboarding_detail?.failure, removed.onboarding_detail?.run],
    ["failed", invalidRecipe.onboarding_detail?.failure, undefined], "deleting an invalid recipe keeps its failure when no fallback can build");

  const sameContentPushes = [];
  for (const alreadyPending of [false, true]) {
    const repo = `${NS}/same-content-with-new-${alreadyPending ? "recipe" : "flag"}`;
    await insert(repo, "needs_input", {
      recipe: oldRecipe, recipeSource: "committed", ...(alreadyPending && { recheckMain: true }),
    });
    const newer = alreadyPending ? newRecipe : oldRecipe;
    committed[repo] = JSON.stringify(oldRecipe);
    await assert.rejects(pauseAtTransaction("before", () => runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] }), async () => {
      await db.update(repoSettings).set({
        onboarding_detail: { recipe: newer, recipeSource: "committed", recheckMain: true },
      }).where(eq(repoSettings.repo, repo));
      committed[repo] = JSON.stringify(currentMain);
    }), /changed while reading main/);
    const waiting = await detail(repo);
    await runner.advanceOnboarding({ only: [repo] });
    const checked = await detail(repo);
    sameContentPushes.push([waiting.recipe, waiting.recheckMain, checked.recipe, checked.recheckMain]);
  }

  const generated = { ...valid, setup: ["agent-setup"] };
  const agentChecks = [{ name: "test", command: "bun test", ok: true }];
  const recheckedMain = [];
  for (const [kind, main] of [["invalid", "{"], ["missing", null]] as const) {
    const repo = `${NS}/agent-recheck-${kind}`;
    const prUrl = `https://github.com/${repo}/pull/7`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    await insert(repo, "analyzing", { recipe: valid, recipeSource: "committed" });
    await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
    if (kind === "missing") committed[repo] = "{";
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    await runner.requestRebuild(repo, ownerRebuild);
    committed[repo] = main;
    await runner.repoPushed(push);
    sandboxOf((await detail(repo)).run?.sandboxId).files.set(runner.ONBOARDING_RESULT,
      JSON.stringify({ recipe: generated, prUrl, checks: agentChecks }));
    threadState = "stopped";
    try {
      await runner.advanceOnboarding({ only: [repo] });
    } finally {
      threadState = "running";
    }
    const queued = await row(repo);
    assert.deepEqual([queued.onboarding_state, queued.onboarding_detail?.rebuild?.reason,
      queued.onboarding_detail?.recheckMain, queued.onboarding_detail?.run],
    ["building", ownerRebuild, true, undefined], kind);

    const before = fake.created;
    await runner.advanceOnboarding({ only: [repo] });
    const checked = await row(repo);
    const stored = checked.onboarding_detail;
    assert.deepEqual([stored?.recipe, stored?.recipeSource, stored?.recipePr, stored?.checks,
      stored?.reviewerProbePolicy, checked.required_reviewers],
    [generated, "agent", prUrl, agentChecks, { phase: "completed", manual: true }, []], kind);
    recheckedMain.push({
      kind, state: checked.onboarding_state, run: stored?.run?.kind, builds: fake.created - before,
      failure: stored?.failure?.reason, rebuild: stored?.rebuild, pending: stored?.recheckMain,
    });
    if (stored?.run?.kind === "build") {
      await finishBuild(repo, 0);
      await runner.advanceOnboarding({ only: [repo] });
    }
    if (kind === "invalid") {
      committed[repo] = JSON.stringify(valid);
      await runner.repoPushed(push);
      await runner.advanceOnboarding({ only: [repo] });
      const recovered = await detail(repo);
      assert.deepEqual([recovered.recipe, recovered.recipeSource, recovered.failure, recovered.run?.kind],
        [valid, "committed", undefined, "build"], "valid main recovers from the parse failure");
      await finishBuild(repo, 0);
      await runner.advanceOnboarding({ only: [repo] });
    }
  }
  assert.deepEqual({ validPushConflicts, sameContentPushes, recheckedMain }, {
    validPushConflicts: ["recheck", "push", "rebuild", "flag"].map((winner) => ({
      winner, conflicted: true, untouched: true, recipe: currentMain, source: "committed", pending: undefined,
    })),
    sameContentPushes: [oldRecipe, newRecipe].map((newer) => [newer, true, currentMain, undefined]),
    recheckedMain: [
      { kind: "invalid", state: "failed", run: undefined, builds: 0, rebuild: undefined, pending: undefined,
        failure: `main's ${recipes.RECIPE_PATH} is not a valid recipe: ${recipes.RECIPE_PATH} is not valid JSON.` },
      { kind: "missing", state: "building", run: "build", builds: 1, failure: undefined, rebuild: undefined, pending: undefined },
    ],
  }, "a stale replacement retries, a same-content push keeps newer main work, and only missing main falls back to the agent build");

  const invalidMainReason = `main's ${recipes.RECIPE_PATH} is not a valid recipe: ${recipes.RECIPE_PATH} is not valid JSON.`;
  const acceptanceRaces = [];
  for (const scenario of ["stale-invalid", "same-content", "manual-only"] as const) {
    const repo = `${NS}/same-recipe-${scenario}`;
    await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
    await actions.writeRepoRequest(db, "onboard_repo", repo, sameStart);
    committed[repo] = scenario === "same-content" ? JSON.stringify(oldRecipe) : "{";
    const push = { repo, files: [recipes.RECIPE_PATH] };
    const delayed = await pauseAtTransaction("before", () => runner.repoPushed(push), async () => {
      if (scenario === "manual-only") {
        await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
      } else {
        committed[repo] = JSON.stringify(oldRecipe);
        const accepted = await runner.onboardRepo(repo);
        assert.equal("recipe" in accepted && accepted.recipe, "committed");
      }
    }).then(() => "applied", (error: unknown) => {
      if (error instanceof Error && /changed while reading main/.test(error.message)) return "retry";
      throw error;
    });
    const settled = await row(repo);
    if (scenario !== "manual-only") await runner.repoPushed(push);
    acceptanceRaces.push({
      scenario, delayed, state: settled.onboarding_state, policy: settled.onboarding_detail?.reviewerProbePolicy,
      failure: settled.onboarding_detail?.failure?.reason, reviewers: settled.required_reviewers,
      setupAfterRetry: (await detail(repo)).recipe?.setup,
    });
  }

  const truncatedPushes = [];
  const gitFile = (text: string): FixtureEntry => ({ kind: "file", text });
  const recipeTree = (entry?: FixtureEntry, otherEntries: FixtureSnapshot["entries"] = {}): FixtureSnapshot =>
    ({ entries: { ...otherEntries, ...(entry && { [recipes.RECIPE_PATH]: entry }) } });
  const originalFetch = globalThis.fetch;
  const originalGet = installationTokens.get;
  installationTokens.get = async () => "recipe-blob-stub-token";
  try {
    const before = "1".repeat(40);
    const after = "2".repeat(40);
    for (const scenario of ["unrelated", "changed", "deleted", "listed"] as const) {
      const repo = `${NS}/truncated-recipe-${scenario}`;
      const prUrl = `https://github.com/${repo}/pull/7`;
      await insert(repo, "analyzing", { secretsSet: ["API_KEY"] });
      committed[repo] = "{";
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
      await restoreLegacyAgentRow(repo);
      const changesBlob = scenario === "changed" || scenario === "listed";
      committed[repo] = scenario === "deleted" ? null : changesBlob ? "]" : "{";
      const refs = new Set<string>();
      let outage: number | undefined;
      globalThis.fetch = recipeGitFixture({
        repo, head: () => {
          assert.equal(outage, 404);
          return after;
        },
        at: (ref) => {
          assert.ok(ref === before || ref === after);
          refs.add(ref);
          if (ref === after && outage) return Response.json({}, { status: outage });
          if (ref === after && scenario === "deleted") return recipeTree();
          return recipeTree(gitFile(ref === after && changesBlob ? "]" : "{"));
        },
      });
      const intent = githubPushIntent("push", {
        ref: "refs/heads/main", before, after, repository: { default_branch: "main", full_name: repo },
        commits: [{ modified: [scenario === "listed" ? recipes.RECIPE_PATH : "src/x.ts"] }], size: 40,
      });
      const push = repoPushDetailSchema.parse(JSON.parse(intent!.detail!));
      const unavailable = [];
      if (scenario === "changed") {
        for (const status of [503, 404]) {
          outage = status;
          const rejected = await runner.repoPushed(push).then(() => false, (error: unknown) =>
            error instanceof Error && error.message.includes(`answered ${status}`));
          unavailable.push({ status, rejected, pending: (await detail(repo)).recheckMain });
        }
        outage = undefined;
      }
      await runner.repoPushed(push);
      const pending = (await detail(repo)).recheckMain;
      await completeAgent(repo, { prUrl });
      await runner.advanceOnboarding({ only: [repo] });
      const settled = await row(repo);
      const stored = settled.onboarding_detail;
      truncatedPushes.push({
        scenario, pinnedRefs: [before, after].filter((ref) => refs.has(ref)).length, unavailable, pending,
        state: settled.onboarding_state, prPreserved: stored?.recipePr === prUrl,
        run: stored?.run?.kind, failure: stored?.failure?.reason,
      });
      if (stored?.run?.kind === "build") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
  }

  const legacyFailedSaves = [];
  for (const [scenario, failedDetail] of Object.entries(failedRetryCases)) {
    const repo = `${NS}/delayed-save-${scenario}`;
    const prUrl = `https://github.com/${repo}/pull/7`;
    await db.insert(repoSettings).values({
      repo, onboarding_state: "failed", onboarding_detail: failedDetail,
      onboarding_started_at: sameStart, updated_at: sameStart, updated_by: "test",
    });
    let savedPolicy: OnboardingDetail["reviewerProbePolicy"];
    await pauseAtTransaction("before", () => runner.onboardRepo(repo), async () => {
      assert.equal((await row(repo)).onboarding_state, "failed");
      await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
      savedPolicy = (await detail(repo)).reviewerProbePolicy;
    });
    await completeAgent(repo, { prUrl });
    const recorded = await row(repo);
    await runner.advanceOnboarding({ only: [repo] });
    legacyFailedSaves.push({
      scenario, savedPolicy, sameStart: recorded.onboarding_started_at?.getTime() === sameStart.getTime(),
      prPreserved: recorded.onboarding_detail?.recipePr === prUrl, probe: recorded.onboarding_detail?.reviewerProbe?.pr,
      reviewers: (await row(repo)).required_reviewers, retried: await reviewersAfterRetry(repo),
    });
  }

  assert.deepEqual({ acceptanceRaces, truncatedPushes, legacyFailedSaves }, {
    acceptanceRaces: [
      { scenario: "stale-invalid", delayed: "retry", state: "needs_input", policy: { phase: "completed", manual: false }, failure: undefined, reviewers: ["bugbot"], setupAfterRetry: oldRecipe.setup },
      { scenario: "same-content", delayed: "retry", state: "needs_input", policy: { phase: "completed", manual: false }, failure: undefined, reviewers: ["bugbot"], setupAfterRetry: oldRecipe.setup },
      { scenario: "manual-only", delayed: "applied", state: "failed", policy: { phase: "pending", manual: true }, failure: invalidMainReason, reviewers: [], setupAfterRetry: oldRecipe.setup },
    ],
    truncatedPushes: [
      { scenario: "unrelated", pinnedRefs: 2, unavailable: [], pending: undefined, state: "building", prPreserved: true, run: "build", failure: undefined },
      { scenario: "changed", pinnedRefs: 2, unavailable: [503, 404].map((status) => ({ status, rejected: true, pending: undefined })),
        pending: true, state: "failed", prPreserved: true, run: undefined, failure: invalidMainReason },
      { scenario: "deleted", pinnedRefs: 2, unavailable: [], pending: true, state: "building", prPreserved: true, run: "build", failure: undefined },
      { scenario: "listed", pinnedRefs: 2, unavailable: [], pending: true, state: "failed", prPreserved: true, run: undefined, failure: invalidMainReason },
    ],
    legacyFailedSaves: Object.keys(failedRetryCases).map((scenario) => ({
      scenario, savedPolicy: { phase: scenario === "failed-with-explicit-pending" ? "pending" : "completed", manual: true },
      sameStart: true, prPreserved: true, probe: undefined, reviewers: [], retried: ["bugbot", "kody"],
    })),
  }, "acceptance guards stale main reads, partial pushes check recipe blobs, and legacy saves protect same-start reviewer choices");

  const concurrentOnboard = [];
  for (const scenario of ["invalid-main", "manual-only", "legacy-manual"] as const) {
    const repo = `${NS}/onboard-acceptance-${scenario}`;
    await insert(repo, "analyzing", { recipe: oldRecipe, recipeSource: "committed" });
    if (scenario !== "legacy-manual") await actions.writeRepoRequest(db, "onboard_repo", repo, sameStart);
    const save = () => writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
    if (scenario === "invalid-main") await save();
    committed[repo] = JSON.stringify(newRecipe);
    const outcome = await pauseAtTransaction("before", () => runner.onboardRepo(repo), async () => {
      if (scenario === "invalid-main") {
        committed[repo] = "{";
        await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
        assert.equal((await row(repo)).onboarding_state, "failed");
      } else {
        await save();
      }
    }).then(() => "applied", (error: unknown) => {
      if (error instanceof Error && /changed while reading main/.test(error.message)) return "retry";
      throw error;
    });
    const settled = await row(repo);
    let recovery;
    if (scenario === "invalid-main") {
      committed[repo] = JSON.stringify({ ...oldRecipe, setup: ["recovered-main"] });
      await runner.onboardRepo(repo);
      const fresh = await detail(repo);
      recovery = [fresh.recipe?.setup, fresh.failure, fresh.reviewerProbePolicy];
    }
    concurrentOnboard.push({
      scenario, outcome, state: settled.onboarding_state, failure: settled.onboarding_detail?.failure?.reason,
      setup: settled.onboarding_detail?.recipe?.setup, policy: settled.onboarding_detail?.reviewerProbePolicy,
      reviewers: settled.required_reviewers, recovery,
    });
  }

  const partialBefore = "3".repeat(40);
  const partialAfter = "4".repeat(40);
  const forcePush = (repo: string) => {
    const intent = githubPushIntent("push", {
      ref: "refs/heads/main", before: partialBefore, after: partialAfter, forced: true,
      repository: { default_branch: "main", full_name: repo }, commits: [{ modified: ["src/x.ts"] }],
    });
    assert.ok(intent?.detail);
    const push = repoPushDetailSchema.parse(JSON.parse(intent.detail));
    assert.deepEqual([push.before, push.after, push.truncated], [partialBefore, partialAfter, true]);
    return push;
  };
  const contentsFile = (text: string) => ({ type: "file", sha: sha256(text).slice(0, 40), encoding: "base64", content: Buffer.from(text).toString("base64") });
  const partialRebuilds = [];
  const beforeLookups = [];
  installationTokens.get = async () => "recipe-blob-stub-token";
  try {
    for (const scenario of ["invalid", "missing", "raced-failure", "raced-agent"] as const) {
      const repo = `${NS}/failed-partial-${scenario}`;
      const prUrl = `https://github.com/${repo}/pull/7`;
      await insert(repo, "needs_input", {
        recipe: valid, recipeSource: scenario === "missing" ? "agent" : "committed", recipePr: prUrl,
      });
      const partial = forcePush(repo);
      const rejectMain = async () => {
        committed[repo] = "{";
        await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
        assert.equal((await row(repo)).onboarding_state, "failed");
      };
      if (scenario !== "raced-failure") await rejectMain();
      if (scenario === "missing") committed[repo] = null;
      globalThis.fetch = recipeGitFixture({
        repo, at: (ref) => {
          assert.ok([partialBefore, partialAfter].includes(ref));
          return recipeTree(gitFile("{"));
        },
      });
      const buildsBefore = fake.created;
      let outcome = "applied";
      if (scenario === "raced-failure" || scenario === "raced-agent") {
        outcome = await pauseAtTransaction("before", () => runner.repoPushed(partial), async () => {
          if (scenario === "raced-failure") await rejectMain();
          else assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
        }).then(() => "applied", (error: unknown) => {
          if (error instanceof Error && /changed while reading main/.test(error.message)) return "retry";
          throw error;
        });
      } else {
        await runner.repoPushed(partial);
      }
      const settled = await row(repo);
      const d = settled.onboarding_detail;
      const started = fake.created - buildsBefore;
      if (d?.run?.kind === "build") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
      }
      let recovery;
      if (scenario === "invalid") {
        committed[repo] = JSON.stringify(valid);
        await runner.repoPushed(partial);
        const fresh = await detail(repo);
        recovery = [fresh.recipeSource, fresh.failure, fresh.run?.kind];
        if (fresh.run?.kind === "build") {
          await finishBuild(repo, 0);
          await runner.advanceOnboarding({ only: [repo] });
        }
      }
      if (scenario === "raced-agent") {
        await completeAgent(repo, { prUrl });
        await runner.advanceOnboarding({ only: [repo] });
        const fresh = await detail(repo);
        recovery = [fresh.recipeSource, fresh.failure, fresh.recipePr];
      }
      partialRebuilds.push({
        scenario, outcome, state: settled.onboarding_state, failure: d?.failure?.reason,
        prPreserved: d?.recipePr === prUrl, run: d?.run?.kind, pending: d?.recheckMain, started, recovery,
      });
    }

    for (const scenario of ["current-main", "active-unknown", "active-known-absence"] as const) {
      const repo = `${NS}/missing-partial-before-${scenario}`;
      const prUrl = `https://github.com/${repo}/pull/7`;
      await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
      if (scenario !== "current-main") {
        assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
        await restoreLegacyAgentRow(repo);
      }
      committed[repo] = scenario === "current-main" ? JSON.stringify(newRecipe) : "{";
      const partial = forcePush(repo);
      const transportError = new TypeError("fetch disconnected");
      let outage: 403 | 503 | "transport" | undefined;
      const tip = "f".repeat(40);
      globalThis.fetch = recipeGitFixture({
        repo, ...(scenario === "current-main" && { head: () => tip }),
        at: (ref) => {
          if (scenario === "current-main") {
            assert.equal(ref, tip, "a normal push reads only the current recipe");
            if (outage === "transport") throw transportError;
            return outage ? Response.json({}, { status: outage }) : recipeTree(gitFile(JSON.stringify(newRecipe)));
          }
          assert.ok(ref === partialBefore || ref === partialAfter);
          return ref === partialBefore && scenario !== "active-known-absence"
            ? Response.json({}, { status: 404 }) : recipeTree();
        },
      });
      let result;
      try {
        if (scenario === "current-main") {
          runner.onboardingRuntime.committedRecipe = readGitHubMain;
          for (outage of [403, 503, "transport"] as const) {
            const failed = await runner.repoPushed(partial).catch((error: unknown) => error);
            assert.equal(failed === transportError ? "transport" : failed instanceof Error && "status" in failed && failed.status, outage);
            assert.deepEqual((await detail(repo)).recipe?.setup, oldRecipe.setup);
          }
          outage = undefined;
        }
        result = await runner.repoPushed(partial).catch((error: unknown) => error);
      } finally {
        runner.onboardingRuntime.committedRecipe = readCommitted;
      }
      const pending = (await detail(repo)).recheckMain;
      if (scenario !== "current-main") {
        await completeAgent(repo, { prUrl });
        await runner.advanceOnboarding({ only: [repo] });
      }
      const settled = await row(repo);
      beforeLookups.push({
        scenario, accepted: !(result instanceof Error), pending, state: settled.onboarding_state,
        setup: settled.onboarding_detail?.recipe?.setup, failure: settled.onboarding_detail?.failure?.reason,
      });
    }
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
  }

  const manuallyAccepted = { phase: "completed", manual: true };
  assert.deepEqual({ concurrentOnboard, partialRebuilds, beforeLookups }, {
    concurrentOnboard: [
      { scenario: "invalid-main", outcome: "retry", state: "failed", failure: invalidMainReason, setup: oldRecipe.setup,
        policy: { phase: "pending", manual: true }, reviewers: [], recovery: [["recovered-main"], undefined, manuallyAccepted] },
      ...["manual-only", "legacy-manual"].map((scenario) => ({ scenario, outcome: "applied", state: "needs_input",
        failure: undefined, setup: newRecipe.setup, policy: manuallyAccepted, reviewers: [], recovery: undefined })),
    ],
    partialRebuilds: [
      { scenario: "invalid", outcome: "applied", state: "failed", failure: invalidMainReason, prPreserved: true,
        run: undefined, pending: undefined, started: 0, recovery: ["committed", undefined, "build"] },
      { scenario: "missing", outcome: "applied", state: "building", failure: undefined, prPreserved: true,
        run: "build", pending: undefined, started: 1, recovery: undefined },
      { scenario: "raced-failure", outcome: "retry", state: "failed", failure: invalidMainReason, prPreserved: true,
        run: undefined, pending: undefined, started: 0, recovery: undefined },
      { scenario: "raced-agent", outcome: "applied", state: "analyzing", failure: undefined, prPreserved: true,
        run: "agent", pending: undefined, started: 1, recovery: ["agent", undefined, `https://github.com/${NS}/failed-partial-raced-agent/pull/7`] },
    ],
    beforeLookups: [
      { scenario: "current-main", accepted: true, pending: undefined, state: "needs_input", setup: newRecipe.setup, failure: undefined },
      { scenario: "active-unknown", accepted: true, pending: true, state: "failed", setup: agentRecipe.setup, failure: invalidMainReason },
      { scenario: "active-known-absence", accepted: true, pending: undefined, state: "needs_input", setup: agentRecipe.setup, failure: undefined },
    ],
  }, "main acceptance uses the observed row, failed partial rebuilds validate main, and an unreachable before commit is not known absence");

  type PushEndpoint = "same" | "changed" | "missing-file" | "missing-commit";
  const currentTip = "5".repeat(40);
  const pushTransportError = new TypeError("branch lookup disconnected");
  const installPushFixture = ({ repo, old = "same", next = "same", head = currentTip }: {
    repo: string; old?: PushEndpoint; next?: PushEndpoint; head?: string | number;
  }) => {
    globalThis.fetch = recipeGitFixture({
      repo, branch: "release/stable",
      head: () => {
        if (head === "transport") throw pushTransportError;
        if (typeof head === "number") return Response.json({}, { status: head });
        return head;
      },
      at: (ref) => {
        assert.ok(ref === partialBefore || ref === partialAfter);
        const endpoint = ref === partialBefore ? old : next;
        if (endpoint === "missing-commit") return Response.json({}, { status: 404 });
        if (endpoint === "missing-file") return recipeTree();
        return recipeTree(gitFile(endpoint === "same" ? "{" : "]"));
      },
    });
  };
  const pushOutcome = (pushed: Promise<unknown>) => pushed.then(() => "applied", (error: unknown) => {
    if (error === pushTransportError) return "transport";
    if (error instanceof Error && "status" in error && typeof error.status === "number") return error.status;
    if (error instanceof Error && /changed while reading main/.test(error.message)) return "retry";
    throw error;
  });
  const agentScenarios = [
    { name: "explicit-reverted", listed: true, deferred: false },
    { name: "partial-reverted", listed: true, partial: true, deferred: false },
    { name: "explicit-changed", listed: true, next: "changed", deferred: true },
    { name: "missing-before", listed: true, old: "missing-commit", deferred: true },
    { name: "obsolete-after", listed: false, partial: true, next: "missing-commit", deferred: true },
    { name: "legacy-listed", listed: true, legacy: true, deferred: true },
  ] satisfies { name: string; listed: boolean; partial?: boolean; legacy?: boolean; old?: PushEndpoint; next?: PushEndpoint; deferred: boolean }[];
  const tipScenarios = [
    { name: "current", head: partialAfter, expected: 404 },
    { name: "forbidden", head: 403, expected: 403 },
    { name: "branch-not-found", head: 404, expected: 404 },
    { name: "outage", head: 503, expected: 503 },
    { name: "disconnected", head: "transport", expected: "transport" },
    { name: "obsolete", head: currentTip, expected: "applied" },
  ];
  const precedingSetup = "round10-previous-setup";
  const latestSetup = "round10-current-setup";
  const rebuildScenarios = [
    { name: "stale-cache", stored: precedingSetup, main: latestSetup, expects: latestSetup },
    { name: "fresh-cache", stored: latestSetup, main: latestSetup, expects: latestSetup },
    { name: "null-main", stored: precedingSetup, main: null, expects: precedingSetup },
    { name: "invalid-main", stored: precedingSetup, main: "{", expects: undefined },
  ];
  const agentPushes = [];
  const afterLookups = [];
  const observedBuilds = [];
  const partialRaces = [];
  installationTokens.get = async () => "recipe-blob-stub-token";
  try {
    for (const scenario of agentScenarios) {
      const repo = `${NS}/push-boundary-${scenario.name}`;
      const prUrl = `https://github.com/${repo}/pull/7`;
      await insert(repo, "analyzing", { secretsSet: ["API_KEY"] });
      committed[repo] = "{";
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
      if (scenario.old === "missing-commit" || scenario.next === "missing-commit" || scenario.legacy) await restoreLegacyAgentRow(repo);
      if (scenario.next === "changed") committed[repo] = "]";
      installPushFixture({ repo, old: scenario.old, next: scenario.next });
      const files = scenario.listed ? [recipes.RECIPE_PATH, "bun.lock"] : ["src/x.ts"];
      const intent = githubPushIntent("push", {
        ref: "refs/heads/main", repository: { default_branch: "main", full_name: repo },
        ...(!scenario.legacy && { before: partialBefore, after: partialAfter }),
        commits: [{ modified: files }, { modified: files }], ...(scenario.partial && { size: 40 }),
      });
      assert.ok(intent?.detail);
      const outcome = await pushOutcome(runner.repoPushed(repoPushDetailSchema.parse(JSON.parse(intent.detail))));
      const pending = (await detail(repo)).recheckMain;
      await completeAgent(repo, { prUrl });
      await runner.advanceOnboarding({ only: [repo] });
      const { onboarding_state: state } = await row(repo);
      const d = await detail(repo);
      agentPushes.push({ name: scenario.name, outcome, pending, state, pr: d.recipePr, run: d.run?.kind, failure: d.failure?.reason });
      if (d.run?.kind === "build") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
      }
    }

    for (const { name, head } of tipScenarios) {
      const afterRepo = `${NS}/unreachable-after-${name}`;
      await insert(afterRepo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
      assert.deepEqual(await runner.onboardRepo(afterRepo), { repo: afterRepo, agent: "thread-onb" });
      await restoreLegacyAgentRow(afterRepo);
      committed[afterRepo] = JSON.stringify(newRecipe);
      installPushFixture({ repo: afterRepo, next: "missing-commit", head });
      const initial = await row(afterRepo);
      const outcome = await pushOutcome(runner.repoPushed(forcePush(afterRepo)));
      const pending = (await detail(afterRepo)).recheckMain;
      if (name !== "obsolete") assert.deepEqual(await row(afterRepo), initial, "a failed comparison does not change the legacy run or its recipe");
      await completeAgent(afterRepo, { prUrl: `https://github.com/${afterRepo}/pull/7` });
      await runner.advanceOnboarding({ only: [afterRepo] });
      afterLookups.push({ name, outcome, pending, setup: (await detail(afterRepo)).recipe?.setup });
    }

    for (const { name, stored, main } of rebuildScenarios) {
      const repo = `${NS}/partial-build-${name}`;
      await insert(repo, "needs_input", { recipe: { ...valid, setup: [stored] }, recipeSource: main === null ? "agent" : "committed" });
      committed[repo] = main === null || main === "{" ? main : JSON.stringify({ ...valid, setup: [main] });
      installPushFixture({ repo, ...(main === null && { old: "missing-file", next: "missing-file" }) });
      await runner.repoPushed(forcePush(repo));
      const { onboarding_state: state } = await row(repo);
      const d = await detail(repo);
      const script = d.run?.kind === "build" && sandboxOf(d.run.sandboxId).files.get(BUILD_FILES.script);
      const setup = [precedingSetup, latestSetup].filter((command) => script && script.includes(Buffer.from(command).toString("base64")));
      observedBuilds.push({ name, state, source: d.recipeSource, setup, failure: d.failure?.reason });
      if (d.run?.kind === "build") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
      }
    }

    for (const matchesStored of [false, true]) {
      const repo = `${NS}/partial-main-race-${matchesStored}`;
      await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
      committed[repo] = JSON.stringify(matchesStored ? oldRecipe : delayedMain);
      installPushFixture({ repo });
      const outcome = await pushOutcome(pauseAtTransaction("before", () => runner.repoPushed(forcePush(repo)), async () => {
        committed[repo] = JSON.stringify(newRecipe);
        await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
      }));
      const recipeAtConflict = (await detail(repo)).recipe;
      await runner.repoPushed(forcePush(repo));
      partialRaces.push({ matchesStored, outcome, recipeAtConflict, recipeAfterRetry: (await detail(repo)).recipe });
    }
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
  }
  assert.deepEqual({ agentPushes, afterLookups, observedBuilds, partialRaces }, {
    agentPushes: agentScenarios.map(({ name, deferred }) => ({
      name, outcome: "applied", pending: deferred ? true : undefined, state: deferred ? "failed" : "building",
      pr: `https://github.com/${NS}/push-boundary-${name}/pull/7`, run: deferred ? undefined : "build", failure: deferred ? invalidMainReason : undefined,
    })),
    afterLookups: tipScenarios.map(({ name, expected }) => ({ name, outcome: expected, pending: name === "obsolete" ? true : undefined, setup: name === "obsolete" ? newRecipe.setup : agentRecipe.setup })),
    observedBuilds: rebuildScenarios.map(({ name, main, expects }) => ({
      name, state: expects ? "building" : "failed", source: main === null ? "agent" : "committed",
      setup: expects ? [expects] : [], failure: expects ? undefined : invalidMainReason,
    })),
    partialRaces: [false, true].map((matchesStored) => ({ matchesStored, outcome: "retry", recipeAtConflict: newRecipe, recipeAfterRetry: newRecipe })),
  }, "a push's net change governs agent rechecks, but partial rebuilds validate the current default recipe");

  const directoryRepo = `${NS}/directory-recipe-replacement`;
  const directoryPush = { repo: directoryRepo, files: [recipes.RECIPE_PATH], before: partialBefore, after: partialAfter };
  await insert(directoryRepo, "analyzing");

  const baselinePushes = [];
  let replacedDirectory;
  let checkedDirectory;
  installationTokens.get = async () => "recipe-contents-stub-token";
  runner.onboardingRuntime.committedRecipe = readGitHubMain;
  try {
    const directoryTip = "6".repeat(40);
    let directoryOnMain = false;
    let outage: number | undefined;
    globalThis.fetch = recipeGitFixture({
      repo: directoryRepo, head: () => directoryOnMain ? directoryTip : currentTip,
      at: (ref) => {
        assert.ok(ref === partialBefore || ref === partialAfter || ref === currentTip || ref === directoryTip);
        if (ref === directoryTip && outage) return Response.json({}, { status: outage });
        return ref === partialBefore || ref === directoryTip
          ? recipeTree(undefined, { [`${recipes.RECIPE_PATH}/unexpected.txt`]: gitFile("not a recipe") })
          : recipeTree(gitFile(JSON.stringify(newRecipe)));
      },
    });
    await runner.repoPushed(directoryPush);
    replacedDirectory = { state: (await row(directoryRepo)).onboarding_state, recipe: (await detail(directoryRepo)).recipe?.setup };
    directoryOnMain = true;
    await runner.repoPushed(directoryPush);
    const invalidDirectory = await row(directoryRepo);
    const unavailable = [];
    for (outage of [403, 404, 503]) {
      unavailable.push(await pushOutcome(runner.repoPushed(directoryPush)));
      assert.deepEqual(await row(directoryRepo), invalidDirectory);
    }
    checkedDirectory = { state: invalidDirectory.onboarding_state, reason: invalidDirectory.onboarding_detail?.failure?.reason, unavailable };

    for (const scenario of ["listed", "truncated", "changed", "returned"] as const) {
      const repo = `${NS}/agent-main-baseline-${scenario}`;
      const prUrl = `https://github.com/${repo}/pull/7`;
      await insert(repo, "analyzing", { secretsSet: ["API_KEY"] });
      let head = partialAfter;
      const refs: string[] = [];
      const differs = scenario === "changed" || scenario === "returned";
      globalThis.fetch = recipeGitFixture({
        repo, branch: "release/stable", head: () => {
          const commit = head;
          head = currentTip;
          return commit;
        },
        at: (ref) => {
          if (ref === partialBefore) return recipeTree();
          assert.ok(ref === partialAfter || ref === currentTip, "contents must be read at the observed commit, not a moving branch");
          refs.push(ref);
          return recipeTree(gitFile(ref === currentTip && differs ? "]" : "{"));
        },
      });
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
      await runner.repoPushed({ repo, files: scenario === "listed" ? [recipes.RECIPE_PATH] : ["src/x.ts"], truncated: scenario !== "listed", before: partialBefore, after: partialAfter });
      assert.deepEqual(refs, [partialAfter, currentTip], "agent decisions and active push checks pin Contents to their respective heads");
      const pending = (await detail(repo)).recheckMain;
      if (scenario === "returned") head = partialAfter;
      await completeAgent(repo, { prUrl });
      await runner.advanceOnboarding({ only: [repo] });
      const d = await detail(repo);
      baselinePushes.push({ scenario, pending, state: (await row(repo)).onboarding_state, pr: d.recipePr, run: d.run?.kind, failure: d.failure?.reason });
      if (d.run?.kind === "build") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
    runner.onboardingRuntime.committedRecipe = readCommitted;
  }

  const deletionRaces = [];
  for (const previouslyAbsent of [false, true]) {
    const repo = `${NS}/delete-before-recipe-write-${previouslyAbsent}`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    await insert(repo, "analyzing", { reviewerProbePolicy: { phase: "pending", manual: false } });
    await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
    if (previouslyAbsent) await runner.repoPushed(push);
    committed[repo] = JSON.stringify(newRecipe);
    let deletion;
    let atDeletion;
    await pauseAtTransaction("before", () => runner.repoPushed(push), async () => {
      committed[repo] = null;
      deletion = await runner.repoPushed(push);
      atDeletion = await row(repo);
    }).catch((error: unknown) => {
      if (!(error instanceof Error && /changed while reading main/.test(error.message))) throw error;
    });
    const stored = await row(repo);
    deletionRaces.push({
      previouslyAbsent, deletion, unchanged: isDeepStrictEqual(stored, atDeletion), state: stored.onboarding_state, recipe: stored.onboarding_detail?.recipe?.setup,
      source: stored.onboarding_detail?.recipeSource, policy: stored.onboarding_detail?.reviewerProbePolicy,
      reviewers: stored.required_reviewers,
    });
    await actions.writeRepoRequest(db, "onboard_repo", repo, new Date(sameStart.getTime() + 1));
    assert.deepEqual([(await detail(repo)).mainObservation, (await detail(repo)).reviewerProbePolicy],
      [undefined, { phase: "pending", manual: true }], "a new onboarding clears observations but keeps a pending manual choice");
  }
  assert.deepEqual({ replacedDirectory, checkedDirectory, baselinePushes, deletionRaces }, {
    replacedDirectory: { state: "needs_input", recipe: newRecipe.setup },
    checkedDirectory: { state: "failed", reason: `main's ${recipes.RECIPE_PATH} is not a valid recipe: ${recipes.RECIPE_PATH} is a directory.`, unavailable: [403, 404, 503] },
    baselinePushes: ["listed", "truncated", "changed", "returned"].map((scenario) => ({
      scenario, pending: scenario === "changed" || scenario === "returned" ? true : undefined, state: scenario === "changed" ? "failed" : "building",
      pr: `https://github.com/${NS}/agent-main-baseline-${scenario}/pull/7`, run: scenario === "changed" ? undefined : "build",
      failure: scenario === "changed" ? invalidMainReason : undefined,
    })),
    deletionRaces: [false, true].map((previouslyAbsent) => ({
      previouslyAbsent, deletion: { repo: `${NS}/delete-before-recipe-write-${previouslyAbsent}`, skipped: "no recipe yet" },
      unchanged: true, state: "analyzing", recipe: undefined, source: undefined, policy: { phase: "pending", manual: true }, reviewers: [],
    })),
  }, "replacing a directory, replaying a push that predates the agent, and confirming absence use what is on main");

  const returnedBaselines = [];
  for (const first of ["push", "timer"] as const) {
    const repo = `${NS}/returned-baseline-${first}`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    await insert(repo, "analyzing", { secretsSet: ["API_KEY"] });
    committed[repo] = "{";
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    committed[repo] = "]";
    await runner.repoPushed(push);
    await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
    const queued = await detail(repo);
    assert.deepEqual([queued.recheckMain, queued.recipe, queued.run], [true, agentRecipe, undefined]);
    committed[repo] = "{";
    const failures: unknown[] = [];
    const savedLog = sandboxRuntime.log;
    sandboxRuntime.log = (event, fields) => {
      if (event === "onboarding:failed" && fields.repo === repo) failures.push(fields.reason);
    };
    let reported;
    try {
      if (first === "push") {
        const result = await runner.repoPushed(push);
        reported = "failed" in result ? result.failed : "state" in result ? result.state : result;
      } else {
        await runner.advanceOnboarding({ only: [repo] });
      }
    } finally {
      sandboxRuntime.log = savedLog;
    }
    const settled = await row(repo);
    const d = settled.onboarding_detail;
    returnedBaselines.push([first, reported, settled.onboarding_state, d?.recipe, d?.recipeSource, d?.recheckMain, d?.failure, d?.run?.kind, failures]);
    if (d?.run?.kind === "build") {
      await finishBuild(repo, 0);
      await runner.advanceOnboarding({ only: [repo] });
    }
  }

  const returnedMain = `${NS}/returned-main-before-write`;
  const returnedPush = { repo: returnedMain, files: [recipes.RECIPE_PATH] };
  await insert(returnedMain, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
  committed[returnedMain] = JSON.stringify(newRecipe);
  const capturedReturn = Promise.withResolvers<void>();
  const releaseReturn = Promise.withResolvers<void>();
  let lateReturn: ReturnType<typeof runner.repoPushed> | undefined;
  try {
    await pauseAtTransaction("before", () => runner.repoPushed(returnedPush), async () => {
      committed[returnedMain] = JSON.stringify(oldRecipe);
      runner.onboardingRuntime.committedRecipe = async (repo) => {
        assert.equal(repo, returnedMain);
        const pinned = await readCommitted(repo);
        capturedReturn.resolve();
        await releaseReturn.promise;
        return pinned;
      };
      lateReturn = runner.repoPushed(returnedPush);
      await Promise.race([capturedReturn.promise, lateReturn.then(() => assert.fail("the return push did not read main"))]);
    });
    assert.deepEqual((await detail(returnedMain)).recipe, newRecipe, "B is accepted before the last read of A can write");
  } finally {
    runner.onboardingRuntime.committedRecipe = readCommitted;
    releaseReturn.resolve();
  }
  assert.ok(lateReturn);
  const returnOutcome = await pushOutcome(lateReturn);
  let freshReads = 0;
  if (returnOutcome === "retry") {
    assert.deepEqual((await detail(returnedMain)).recipe, newRecipe, "a conflicting read must not update the row before retry");
    runner.onboardingRuntime.committedRecipe = async (repo) => {
      assert.equal(repo, returnedMain);
      freshReads++;
      return readCommitted(repo);
    };
    try {
      await runner.repoPushed(returnedPush);
    } finally {
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
  }

  const historyScope = [];
  installationTokens.get = async () => "recipe-contents-stub-token";
  try {
    for (const scenario of ["replaced-symlink", "legacy-claim"] as const) {
      const repo = `${NS}/${scenario}`;
      await insert(repo, "analyzing");
      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const refs: string[] = [];
      globalThis.fetch = recipeGitFixture({
        repo, head: () => currentTip,
        at: async (ref) => {
          assert.ok(ref === partialBefore || ref === partialAfter || ref === currentTip);
          refs.push(ref);
          if (ref !== currentTip) return recipeTree(scenario === "replaced-symlink" && ref === partialBefore
            ? { kind: "symlink", target: "missing.json" } : gitFile("{"));
          entered.resolve();
          if (scenario === "legacy-claim") await release.promise;
          return recipeTree(gitFile(JSON.stringify(newRecipe)));
        },
      });
      runner.onboardingRuntime.committedRecipe = readGitHubMain;
      const pushed = runner.repoPushed({ repo, files: [recipes.RECIPE_PATH], before: partialBefore, after: partialAfter });
      if (scenario === "legacy-claim") {
        try {
          await Promise.race([entered.promise, pushed.then(() => assert.fail("the push did not read current main"))]);
          runner.onboardingRuntime.committedRecipe = readCommitted;
          assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
          await restoreLegacyAgentRow(repo);
        } finally {
          release.resolve();
        }
      }
      const outcome = await pushed.then((delivery) => "deferred" in delivery ? "deferred" : "applied", (error: unknown) => {
        if (error instanceof Error && error.name === "ZodError") return error.name;
        throw error;
      });
      const pending = await detail(repo);
      if (scenario === "legacy-claim") {
        runner.onboardingRuntime.committedRecipe = readGitHubMain;
        await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
        await runner.advanceOnboarding({ only: [repo] });
      }
      const settled = await row(repo);
      historyScope.push([scenario, outcome, refs, pending.run?.kind, pending.recheckMain, settled.onboarding_state, settled.onboarding_detail?.recipe]);
    }
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
    runner.onboardingRuntime.committedRecipe = readCommitted;
  }

  assert.deepEqual({ returnedBaselines, returnedMain: [returnOutcome, freshReads, (await detail(returnedMain)).recipe], historyScope }, {
    returnedBaselines: ["push", "timer"].map((first) => [first, first === "push" ? "building" : undefined, "building", agentRecipe, "agent", undefined, undefined, "build", []]),
    returnedMain: ["retry", 1, oldRecipe],
    historyScope: [
      ["replaced-symlink", "applied", [currentTip], undefined, undefined, "needs_input", newRecipe],
      ["legacy-claim", "deferred", [currentTip, currentTip], "agent", true, "needs_input", newRecipe],
    ],
  }, "push and timer agree on the agent baseline, a competing A observation retries, and only legacy runs consult push history");

  const stubMainTree = (repo: string, head: () => string, snapshot: () => FixtureSnapshot | Response) => {
    globalThis.fetch = recipeGitFixture({
      repo, head, at: (ref) => {
        assert.equal(ref, head());
        return snapshot();
      },
    });
  };

  const checkMainSymlink = async () => {
    const repo = `${NS}/dangling-main-recipe`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    const link = { kind: "symlink" as const, target: "missing.json" };
    let tip = partialBefore;
    let snapshot: () => FixtureSnapshot | Response = () => Response.json({}, { status: 503 });
    await insert(repo, "analyzing");
    stubMainTree(repo, () => tip, () => snapshot());
    const before = await row(repo);
    assert.equal(await pushOutcome(runner.onboardRepo(repo)), 503);
    assert.deepEqual(await row(repo), before, "an API outage leaves onboarding retryable");
    snapshot = () => recipeTree({ kind: "malformed", sha: "a".repeat(40) });
    await assert.rejects(runner.onboardRepo(repo), { name: "ZodError" });
    assert.deepEqual(await row(repo), before);

    snapshot = () => recipeTree(link);
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    const agent = sandboxOf((await detail(repo)).run?.sandboxId);
    const prompt = agent.execs.find((e) => e.argv.slice(0, 3).join(" ") === "t3 thread start")?.input ?? "";
    assert.match(prompt, /symbolic link.*Fix it in your recipe/i);
    const sameLinkPush = await runner.repoPushed(push);
    assert.deepEqual(sameLinkPush, { repo, skipped: "the onboarding agent is still running" });
    tip = partialAfter;
    const changedLink = { ...link, target: "also-missing.json" };
    snapshot = () => recipeTree(changedLink);
    const changedLinkPush = await runner.repoPushed(push);
    assert.ok("deferred" in changedLinkPush, "a different broken link needs a recheck");
    await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
    await runner.advanceOnboarding({ only: [repo] });
    assert.equal((await row(repo)).onboarding_state, "failed");
    assert.match((await detail(repo)).failure?.reason ?? "", /not a valid recipe: .*symbolic link/i);

    tip = currentTip;
    snapshot = () => recipeTree(changedLink, { ".factory/also-missing.json": gitFile(JSON.stringify(newRecipe)) });
    await runner.repoPushed(push);
    const resolved = await row(repo);
    assert.deepEqual([resolved.onboarding_state, resolved.onboarding_detail?.recipe, resolved.onboarding_detail?.recipeSource],
      ["needs_input", newRecipe, "committed"], "GitHub serves a symlink resolved to a regular file as file contents");
  };

  const checkChangedNestedRecipeLink = async () => {
    const innerPath = "aliases/setup.json";
    const outer = { kind: "symlink", target: `../${innerPath}` } satisfies FixtureEntry;
    const linked = (target: string) => recipeTree(outer, { [innerPath]: { kind: "symlink", target } });
    for (const baseline of ["current", "legacy"]) {
      const repo = `${NS}/changed-nested-recipe-link-${baseline}`;
      const push = { repo, files: [innerPath] };
      let tip = partialBefore;
      let tree = linked("/old/setup.json");
      stubMainTree(repo, () => tip, () => tree);
      await insert(repo, "analyzing");
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
      const started = await detail(repo);
      const observation = started.mainObservation;
      assert.ok(observation?.accepted.entry.kind === "symlink");
      const entry = observation.accepted.entry;
      assert.deepEqual([entry.paths, entry.resolvedSha, observation.agentBaseline], [[innerPath], undefined, entry]);

      tip = partialAfter;
      assert.deepEqual(await runner.repoPushed(push), { repo, skipped: "the onboarding agent is still running" });
      assert.equal((await detail(repo)).recheckMain, undefined, "a new commit with the same links does not queue a recheck");

      if (baseline === "legacy") {
        const legacy = { kind: entry.kind, sha: entry.sha, target: entry.target, paths: entry.paths };
        const stored = { accepted: { ...observation.accepted, entry: legacy }, agentBaseline: legacy };
        await db.update(repoSettings).set({ onboarding_detail: { ...started, mainObservation: stored } }).where(eq(repoSettings.repo, repo));
        assert.deepEqual((await detail(repo)).mainObservation, stored, "observations without link history are still readable");
      }

      tip = currentTip;
      tree = baseline === "legacy" ? recipeTree(outer) : linked("/new/setup.json");
      assert.ok("deferred" in await runner.repoPushed(push), `${baseline}: the inner link changed while the recipe stayed unresolved`);
      const waiting = await detail(repo);
      assert.deepEqual([waiting.run, waiting.recheckMain], [started.run, true]);
      await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
      await runner.advanceOnboarding({ only: [repo] });
      const settled = await row(repo);
      const saved = onboarding.parseDetail(settled.onboarding_detail);
      assert.deepEqual([settled.onboarding_state, saved.recheckMain, saved.mainObservation?.accepted.commit], ["failed", undefined, currentTip]);
      assert.match(saved.failure?.reason ?? "", /not a valid recipe: .*symbolic link/i);
    }
  };

  const checkNulRecipeLinks = async () => {
    const nestedPath = "aliases/setup.json";
    const recipePath = "config/setup.json";
    const outer = { kind: "symlink", sha: "a".repeat(40), target: `../${nestedPath}` } satisfies FixtureEntry;
    const invalid = { kind: "symlink", sha: "b".repeat(40), target: `../${recipePath}\0ignored` } satisfies FixtureEntry;
    const repaired = { kind: "symlink", sha: "c".repeat(40), target: `../${recipePath}` } satisfies FixtureEntry;
    const recipeBlob = { kind: "file", sha: "d".repeat(40), text: JSON.stringify(newRecipe) } satisfies FixtureEntry;
    for (const variant of ["direct", "nested"]) {
      const nested = variant === "nested";
      const repo = `${NS}/nul-recipe-link-${variant}`;
      const push = { repo, files: [nested ? nestedPath : recipes.RECIPE_PATH] };
      let tip = partialBefore;
      let tree = nested ? recipeTree(outer, { [nestedPath]: invalid }) : recipeTree(invalid);
      stubMainTree(repo, () => tip, () => tree);
      await insert(repo, "analyzing");
      assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" }, `${variant}: an invalid link starts a repair agent`);
      const { mainObservation, run } = await detail(repo);
      const observed = nested ? { ...outer, paths: [nestedPath], nestedLinkShas: [invalid.sha] }
        : { kind: "symlink", sha: invalid.sha, target: null, paths: [], nestedLinkShas: [] };
      assert.equal(mainObservation?.accepted.commit, partialBefore);
      assert.deepEqual(mainObservation?.accepted.entry, observed);
      assert.deepEqual(mainObservation?.agentBaseline, observed);
      assert.equal(run?.kind, "agent");
      const prompt = sandboxOf(run?.sandboxId).execs.find((e) => e.argv.slice(0, 3).join(" ") === "t3 thread start")?.input ?? "";
      assert.match(prompt, /symbolic link.*Fix it in your recipe/i);
      assert.deepEqual(await runner.repoPushed(push), { repo, skipped: "the onboarding agent is still running" });
      if (!nested) {
        tip = partialAfter;
        tree = recipeTree({ ...invalid, sha: "e".repeat(40), target: `${invalid.target}-changed` });
        assert.ok("deferred" in await runner.repoPushed(push), "a different invalid blob still changes the observation");
      }

      tip = currentTip;
      tree = recipeTree(nested ? outer : repaired, { ...(nested && { [nestedPath]: repaired }), [recipePath]: recipeBlob });
      assert.ok("deferred" in await runner.repoPushed(push), "a change at the invalid link path schedules a recheck");
      const waiting = await detail(repo);
      assert.deepEqual([waiting.run, waiting.recheckMain], [run, true]);
      await completeAgent(repo, { failed: "no recipe" });
      await runner.advanceOnboarding({ only: [repo] });
      const saved = await row(repo);
      const settled = onboarding.parseDetail(saved.onboarding_detail);
      assert.deepEqual([saved.onboarding_state, settled.recipe, settled.recipeSource, settled.failure, settled.recheckMain],
        ["needs_input", newRecipe, "committed", undefined, undefined], `${variant}: the repaired link is accepted`);
      assert.equal(settled.mainObservation?.accepted.commit, currentTip);
      assert.deepEqual(settled.mainObservation?.accepted.entry, {
        ...(nested ? outer : repaired), paths: nested ? [nestedPath, recipePath] : [recipePath], resolvedSha: recipeBlob.sha,
        nestedLinkShas: nested ? [repaired.sha] : [],
      });
    }
  };

  const checkNestedRecipePushes = async (agentRunning: boolean) => {
    const repo = `${NS}/nested-recipe-push-${agentRunning}`;
    const childPush = { repo, files: [`${recipes.RECIPE_PATH}/part`] };
    let tip = partialBefore;
    const readTips: string[] = [];
    stubMainTree(repo, () => tip, () => {
      readTips.push(tip);
      return tip === partialAfter ? recipeTree(undefined, { [`${recipes.RECIPE_PATH}/part`]: gitFile("part") }) : recipeTree();
    });
    await insert(repo, agentRunning ? "analyzing" : "needs_input", agentRunning ? {} : { recipe: oldRecipe, recipeSource: "committed" });
    if (agentRunning) assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    else await db.update(repoSettings).set({ onboarding_detail: {
      recipe: oldRecipe, recipeSource: "committed",
      mainObservation: { accepted: { id: crypto.randomUUID(), commit: partialBefore, entry: { kind: "missing" } } },
    } }).where(eq(repoSettings.repo, repo));
    const before = await row(repo);
    tip = partialAfter;
    await runner.repoPushed({ repo, files: [`${recipes.RECIPE_PATH}-other`] });
    assert.deepEqual(await row(repo), before);
    assert.deepEqual(readTips, agentRunning ? [partialBefore] : [], "a sibling path does not read the recipe");

    const creation = await runner.repoPushed(childPush);
    if (agentRunning) {
      assert.ok("deferred" in creation, `${repo}: creating the directory must defer to the running agent`);
      assert.deepEqual((await detail(repo)).run, before.onboarding_detail?.run);
    } else {
      assert.equal((await row(repo)).onboarding_state, "failed", "creating the directory invalidates the stored recipe");
      assert.match((await detail(repo)).failure?.reason ?? "", /is a directory/);
    }

    tip = currentTip;
    await runner.repoPushed(childPush);
    assert.deepEqual(readTips, [...(agentRunning ? [partialBefore] : []), partialAfter, currentTip], "both creation and removal read Contents");
    if (agentRunning) {
      await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
      await runner.advanceOnboarding({ only: [repo] });
    }
    const after = await row(repo);
    assert.deepEqual([after.onboarding_state, after.onboarding_detail?.recipe, after.onboarding_detail?.recheckMain],
      ["needs_input", agentRunning ? agentRecipe : oldRecipe, undefined], "removing the last child restores the recipe's absence");
  };

  installationTokens.get = async () => "recipe-contents-stub-token";
  runner.onboardingRuntime.committedRecipe = readGitHubMain;
  try {
    await checkMainSymlink();
    await checkChangedNestedRecipeLink();
    await checkNulRecipeLinks();
    await checkNestedRecipePushes(true);
    await checkNestedRecipePushes(false);
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
    runner.onboardingRuntime.committedRecipe = readCommitted;
  }

  {
    const root = mkdtempSync(join(tmpdir(), "onb-manual-image-"));
    const local = join(root, "setup.json");
    const manualReads = [];
    try {
      writeFileSync(local, JSON.stringify(valid));
      for (const name of ["large", "linked", "missing", "broken", "invalid", "local"]) {
        const cli = spawnSync("bun", ["--no-env-file", "--preload", join(import.meta.dirname, "repo-image-fixture.ts"),
          join(import.meta.dirname, "repo-image.ts"), `fixture/${name}`, ...(name === "local" ? ["--recipe", local] : [])],
        { encoding: "utf8", timeout: 10_000 });
        assert.ifError(cli.error);
        manualReads.push([name, cli.status, cli.stderr.split("\n").find((line) => line.startsWith("error: ")) ?? cli.stderr.trim()]);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }

    const repo = `${NS}/parent-directory-recipe-link`;
    const alias = "recipe-directory";
    const target = "config/setup.json";
    const moved = "new-config/setup.json";
    const movedRecipe = { ...oldRecipe, setup: ["retargeted-setup"] };
    const stages = [
      { dir: "config", changed: ".factory", recipe: oldRecipe },
      { dir: "config", changed: target },
      { dir: "config", changed: target, recipe: newRecipe },
      { dir: "config", changed: target },
      { dir: "new-config", changed: alias },
      { dir: "new-config", changed: moved, recipe: movedRecipe },
    ];
    const parentLinkReads = [];
    installationTokens.get = async () => "parent-directory-fixture-token";
    runner.onboardingRuntime.committedRecipe = readGitHubMain;
    try {
      await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
      for (const [index, { dir, changed, recipe }] of stages.entries()) {
        const tip = String(index + 1).repeat(40);
        stubMainTree(repo, () => tip, () => recipeTree(undefined, {
          ".factory": { kind: "symlink", target: alias },
          [alias]: { kind: "symlink", target: dir },
          ...(dir === "config" && { "config/keep.txt": gitFile("keeps the directory in Git") }),
          ...(recipe && { [`${dir}/setup.json`]: gitFile(JSON.stringify(recipe)) }),
        }));
        await runner.repoPushed({ repo, files: [changed] });
        const saved = await row(repo);
        const d = onboarding.parseDetail(saved.onboarding_detail);
        const failure = d.failure?.reason;
        parentLinkReads.push([saved.onboarding_state, d.recipeSource, d.recipe?.setup, d.mainObservation?.accepted.entry.kind,
          d.mainObservation?.accepted.commit === tip, failure?.includes("symbolic link") ? "unresolved link" : failure]);
      }
    } finally {
      globalThis.fetch = originalFetch;
      installationTokens.get = originalGet;
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }

    const noBaseImage = "error: no sandbox image is built; run bun scripts/sandbox-image.ts";
    assert.deepEqual({ manualReads, parentLinkReads }, {
      manualReads: [
        ["large", 1, noBaseImage],
        ["linked", 1, noBaseImage],
        ["missing", 1, "error: fixture/missing has no recipe on main; pass --recipe"],
        ["broken", 1, `error: fixture/broken's ${recipes.RECIPE_PATH} on main does not resolve to a regular file; pass --recipe`],
        ["invalid", 1, `error: ${recipes.RECIPE_PATH} is not valid JSON.`],
        ["local", 1, noBaseImage],
      ],
      parentLinkReads: [
        ["needs_input", "committed", oldRecipe.setup, "symlink", true, undefined],
        ["needs_input", "committed", oldRecipe.setup, "missing", true, undefined],
        ["needs_input", "committed", newRecipe.setup, "symlink", true, undefined],
        ["needs_input", "committed", newRecipe.setup, "missing", true, undefined],
        ["failed", "committed", newRecipe.setup, "symlink", true, "unresolved link"],
        ["needs_input", "committed", movedRecipe.setup, "symlink", true, undefined],
      ],
    }, "manual builds use the pinned Git reader and parent link deletions keep watching the saved recipe");
  }

  {
    const layouts: { name: string; dir: string; links: FixtureSnapshot["entries"] }[] = [
      { name: "direct", dir: "config", links: { ".factory": { kind: "symlink", target: "config" } } },
      {
        name: "nested-chain", dir: "layout/nested/team", links: {
          ".factory": { kind: "symlink", target: "redirects/recipe" },
          "redirects/recipe": { kind: "symlink", target: "../layout/current/team" },
          "layout/current": { kind: "symlink", target: "nested" },
        },
      },
    ];
    installationTokens.get = async () => "parent-target-fixture-token";
    runner.onboardingRuntime.committedRecipe = readGitHubMain;
    try {
      for (const { name, dir, links } of layouts) {
        const repo = `${NS}/parent-target-${name}`;
        const sibling = `${dir}/README.md`;
        const target = `${dir}/setup.json`;
        const linkedTree = (files: FixtureSnapshot["entries"] = {}) => recipeTree(undefined, { ...links, ...files });
        const withSibling = linkedTree({ [sibling]: gitFile("only child") });
        await insert(repo, "analyzing");
        let revision = 0;
        const observe = async (files: string[], snapshot: FixtureSnapshot) => {
          const tip = String(++revision).repeat(40);
          stubMainTree(repo, () => tip, () => snapshot);
          await runner.repoPushed({ repo, files });
          const saved = await row(repo);
          const d = onboarding.parseDetail(saved.onboarding_detail);
          const failure = d.failure?.reason;
          return {
            atTip: d.mainObservation?.accepted.commit === tip,
            entry: d.mainObservation?.accepted.entry.kind,
            state: saved.onboarding_state,
            source: d.recipeSource,
            recipe: d.recipe,
            failure: failure?.includes("symbolic link") ? "unresolved link" : failure,
          };
        };
        const kept = { atTip: true, source: "committed", recipe: oldRecipe };
        const missing = { ...kept, entry: "missing", state: "needs_input", failure: undefined };
        const broken = { ...kept, entry: "symlink", state: "failed", failure: "unresolved link" };
        assert.deepEqual([
          await observe([recipes.RECIPE_PATH], recipeTree(gitFile(JSON.stringify(oldRecipe)))),
          await observe([".factory"], linkedTree()),
          await observe([sibling], withSibling),
          await observe([sibling], linkedTree()),
          await observe([target], linkedTree({ [target]: gitFile(JSON.stringify(newRecipe)) })),
          await observe([target, sibling], withSibling),
        ], [
          { ...missing, entry: "file" }, broken, missing, broken,
          { ...missing, entry: "symlink", recipe: newRecipe }, { ...missing, recipe: newRecipe },
        ], `${name}: adding and removing the last sibling changes whether the parent link is broken`);
      }

      const repo = `${NS}/parent-target-agent`;
      const sibling = "config/README.md";
      const dependency = "config/deps.lock";
      const linkedTree = (files: FixtureSnapshot["entries"] = {}) => recipeTree(undefined, {
        ".factory": { kind: "symlink", target: "config" }, ...files,
      });
      let revision = 1;
      let tip = String(revision).repeat(40);
      let tree = linkedTree({ [sibling]: gitFile("original") });
      stubMainTree(repo, () => tip, () => tree);
      const { commit, ...entry } = await readGitHubMain(repo);
      assert.equal(entry.kind, "missing", "the parent link resolves but setup.json is absent");
      const mainObservation = { accepted: { id: crypto.randomUUID(), commit, entry }, agentBaseline: entry };
      const cached = { ...agentRecipe, warmKey: [dependency] };
      await insert(repo, "ready", {
        recipe: cached, recipeSource: "agent", recipePr: `https://github.com/${repo}/pull/7`,
        image: { ...warmImage, recipeHash: recipeHash(cached) }, secretsSet: ["API_KEY"], missingSecrets: [], mainObservation,
      });
      const push = (files: string[], snapshot: FixtureSnapshot) => {
        const before = tip;
        tip = String(++revision).repeat(40);
        tree = snapshot;
        return runner.repoPushed({ repo, files, before, after: tip });
      };
      const finish = async () => {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
        assert.equal((await row(repo)).onboarding_state, "ready");
      };
      const beforeSibling = await row(repo);
      const created = fake.created;
      const edited = { [sibling]: gitFile("edited") };
      const siblingPush = await push([sibling], linkedTree(edited));
      const afterSibling = await row(repo);
      assert.deepEqual([afterSibling.onboarding_state, fake.created - created], ["ready", 0], "an unrelated sibling must not rebuild the agent's image");
      assert.deepEqual(siblingPush, { repo, skipped: "nothing the warm image depends on changed" });
      const accepted = afterSibling.onboarding_detail?.mainObservation?.accepted;
      assert.ok(accepted);
      assert.deepEqual([accepted.commit, accepted.entry], [tip, entry]);
      assert.notEqual(accepted.id, mainObservation.accepted.id);
      assert.deepEqual(afterSibling, {
        ...beforeSibling, onboarding_detail: { ...beforeSibling.onboarding_detail, mainObservation: { ...mainObservation, accepted } },
      }, "the reread only replaces the accepted observation");

      await push([dependency], linkedTree({ ...edited, [dependency]: gitFile("changed dependency") }));
      const queued = await row(repo);
      const build = onboarding.parseDetail(queued.onboarding_detail);
      assert.deepEqual([queued.onboarding_state, build.run?.kind, build.run?.reason, build.recipe, fake.created - created],
        ["rebuilding", "build", "dependencies changed on main", cached, 1], "a warmKey match still builds from the agent recipe");
      assert.deepEqual([build.mainObservation?.accepted.commit, build.mainObservation?.accepted.entry], [tip, entry]);
      await finish();

      await push([sibling, dependency], linkedTree());
      const broken = await row(repo);
      assert.deepEqual([broken.onboarding_state, broken.onboarding_detail?.mainObservation?.accepted.entry.kind, fake.created - created],
        ["failed", "symlink", 1], "removing the last children makes the parent link broken");
      assert.match(broken.onboarding_detail?.failure?.reason ?? "", /symbolic link/);
      await push([sibling], linkedTree(edited));
      const recovered = await row(repo);
      const saved = onboarding.parseDetail(recovered.onboarding_detail);
      assert.deepEqual([recovered.onboarding_state, saved.mainObservation?.accepted.entry, saved.failure, saved.recipeSource, saved.recipe, fake.created - created],
        ["rebuilding", entry, undefined, "agent", cached, 2], "restoring the directory clears the link failure and rebuilds from the saved recipe");
      await finish();
    } finally {
      globalThis.fetch = originalFetch;
      installationTokens.get = originalGet;
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
  }

  const checkRepeatedAgentBaseline = async (first: "push" | "timer") => {
    const repo = `${NS}/repeat-agent-baseline-${first}`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    const prUrl = `https://github.com/${repo}/pull/7`;
    await insert(repo, "analyzing", { secretsSet: ["API_KEY"] });
    await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
    committed[repo] = "{";
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    committed[repo] = "]";
    await runner.repoPushed(push);
    await completeAgent(repo, { prUrl });
    committed[repo] = "{";
    if (first === "push") await runner.repoPushed(push);
    else await runner.advanceOnboarding({ only: [repo] });
    const build = (await detail(repo)).run;
    assert.equal(build?.kind, "build");
    const eventStart = events.length;

    for (const state of ["building", "ready"]) {
      const image = (await detail(repo)).image;
      for (let delivery = 0; delivery < 2; delivery++) {
        const result = await runner.repoPushed(push);
        const settled = await row(repo);
        const d = settled.onboarding_detail;
        assert.deepEqual(["failed" in result ? result.failed : undefined, settled.onboarding_state, d?.recipe, d?.recipeSource, d?.recipePr,
          d?.run, d?.image, d?.rebuild, d?.failure, d?.reviewerProbePolicy, settled.required_reviewers],
        [undefined, state, agentRecipe, "agent", prUrl, state === "building" ? build : undefined, image, undefined, undefined, manuallyAccepted, []],
        `A repeated push keeps the agent recipe and image after ${first} accepted the baseline in state ${state}`);
      }
      if (state === "building") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
        assert.ok((await detail(repo)).image);
      }
    }
    assert.equal(events.slice(eventStart).some(({ event, detail }) => event === "onboarding:failed" && detail.repo === repo), false);

    committed[repo] = "]";
    await assert.rejects(pauseAtTransaction("before", () => runner.repoPushed(push), async () => {
      committed[repo] = "{";
      await runner.repoPushed(push);
    }), /changed while reading main/);
    assert.equal((await row(repo)).onboarding_state, "ready", "a fresh baseline observation supersedes a stale invalid read");

    const laterRecipe = { ...newRecipe, env: [{ name: "MAIN_KEY", purpose: "the recipe on main", required: true }] };
    let newer: RepoRow | undefined;
    await assert.rejects(pauseAtTransaction("before", () => runner.repoPushed(push), async () => {
      committed[repo] = first === "push" ? "]" : JSON.stringify(laterRecipe);
      await runner.repoPushed(push);
      newer = await row(repo);
    }), /changed while reading main/);
    assert.deepEqual(await row(repo), newer, "an older baseline read cannot overwrite a newer observation");
    const d = newer?.onboarding_detail;
    assert.deepEqual([newer?.onboarding_state, d?.recipe, d?.recipeSource, d?.failure?.reason, d?.reviewerProbePolicy, newer?.required_reviewers],
      first === "push" ? ["failed", agentRecipe, "agent", invalidMainReason, manuallyAccepted, []]
        : ["needs_input", laterRecipe, "committed", undefined, manuallyAccepted, []]);
    committed[repo] = "{";
    const obsolete = await runner.repoPushed(push);
    assert.deepEqual(obsolete, { repo, failed: invalidMainReason }, "a newer main entry ends protection of the old baseline");
  };

  const checkAgentBaselineAfterRetry = async () => {
    const repo = `${NS}/retry-agent-baseline`;
    const push = { repo, files: [recipes.RECIPE_PATH] };
    const prUrl = `https://github.com/${repo}/pull/7`;
    await insert(repo, "analyzing");
    committed[repo] = "{";
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    await completeAgent(repo, { prUrl });
    await runner.repoPushed(push);
    assert.equal((await row(repo)).onboarding_state, "needs_input");

    await actions.writeRepoRequest(db, "onboard_repo", repo, sameStart);
    assert.deepEqual(await runner.repoPushed(push), { repo, failed: invalidMainReason }, "a new request ends the old recipe's protection");
    committed[repo] = "]";
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    await completeAgent(repo, { failed: "no new recipe" });
    assert.deepEqual(await runner.repoPushed(push), { repo, failed: invalidMainReason }, "a failed agent cannot bind its baseline to an older recipe");

    await actions.writeRepoRequest(db, "onboard_repo", repo, new Date(sameStart.getTime() + 1));
    assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
    await completeAgent(repo, { prUrl });
    await runner.repoPushed(push);
    assert.equal((await row(repo)).onboarding_state, "needs_input", "the new recipe uses the new agent's baseline");
    committed[repo] = "{";
    assert.deepEqual(await runner.repoPushed(push), { repo, failed: invalidMainReason });
  };

  await checkRepeatedAgentBaseline("push");
  await checkRepeatedAgentBaseline("timer");
  await checkAgentBaselineAfterRetry();

  const checkAgentDependencyRebuilds = async () => {
    const cases = [
      { name: "partial-listed", files: ["apps/web/bun.lock"], truncated: true },
      { name: "partial-unlisted", files: ["src/a.ts"], truncated: true },
      { name: "full-listed", files: [recipes.RECIPE_PATH, "apps/web/bun.lock"] },
      { name: "active-build", files: [recipes.RECIPE_PATH, "apps/web/bun.lock"] },
      { name: "missing-secret", files: [recipes.RECIPE_PATH, "apps/web/bun.lock"] },
    ];
    const outcomes = [];
    for (const { name, ...push } of cases) {
      const repo = `${NS}/agent-deps-${name}`;
      const prUrl = `https://github.com/${repo}/pull/7`;
      const blocked = name === "missing-secret";
      const image = { ...warmImage, recipeHash: recipeHash(agentRecipe) };
      const entry = { kind: "file", sha: sha256("{") } as const;
      committed[repo] = "{";
      await insert(repo, blocked ? "needs_input" : "ready", {
        recipe: agentRecipe, recipeSource: "agent", recipePr: prUrl, image,
        mainObservation: { accepted: { id: crypto.randomUUID(), entry }, agentBaseline: entry },
        ...(blocked ? { missingSecrets: ["API_KEY"] } : { secretsSet: ["API_KEY"], missingSecrets: [] }),
      });
      await writeRepository(db, { ...manual, repo, requiredReviewers: [] }, OWNER, sameStart);
      if (name === "active-build") await runner.requestRebuild(repo, "the owner asked for a rebuild");
      const before = await detail(repo);
      await runner.repoPushed({ repo, ...push });
      if (name === "active-build") await runner.repoPushed({ repo, ...push });
      const queued = await row(repo);
      const d = onboarding.parseDetail(queued.onboarding_detail);
      await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
      const repeated = await detail(repo);
      let followup;
      if (d.run?.kind === "build") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
        followup = (await detail(repo)).run;
        if (followup?.kind === "build") {
          await finishBuild(repo, 0);
          await runner.advanceOnboarding({ only: [repo] });
        }
      }
      outcomes.push({
        name, state: queued.onboarding_state, build: d.run?.kind, reason: d.rebuild?.reason ?? d.run?.reason,
        missing: d.missingSecrets, failure: d.failure, followup: followup?.reason, remaining: (await detail(repo)).run?.kind,
        preserves: isDeepStrictEqual([d.recipe, d.recipeSource, d.recipePr, d.image, d.mainObservation?.agentBaseline,
          d.reviewerProbePolicy, queued.required_reviewers], [agentRecipe, "agent", prUrl, image, entry, manuallyAccepted, []]),
        sameBuild: before.run === undefined || isDeepStrictEqual(d.run, before.run),
        sameQueue: isDeepStrictEqual([repeated.run, repeated.rebuild], [d.run, d.rebuild]),
      });
    }
    return outcomes;
  };

  const checkSymlinkTargetPushes = async () => {
    const outcomes = [];
    installationTokens.get = async () => "recipe-contents-stub-token";
    runner.onboardingRuntime.committedRecipe = readGitHubMain;
    try {
      for (const scenario of [
        { name: "added", target: "../config/setup.json", file: "config/setup.json" },
        { name: "deleted", target: "recipe.json", file: ".factory/recipe.json" },
        { name: "directory-child", target: "recipes/", file: ".factory/recipes/entry.json", sibling: ".factory/recipes-backup/entry.json" },
        { name: "absolute", target: "/config/setup.json", file: "config/setup.json" },
        { name: "outside", target: "../../config/setup.json", file: "config/setup.json" },
        { name: "regular-file", target: null, file: ".factory/recipe.json" },
      ]) {
        const { name, target, file } = scenario;
        const repo = `${NS}/symlink-target-${name}`;
        const link = target === null ? undefined : { kind: "symlink" as const, target };
        const resolved = (recipe: typeof oldRecipe) => recipeTree(link, { [file]: gitFile(JSON.stringify(recipe)) });
        let tip = partialBefore;
        let snapshot = recipeTree(link ?? gitFile(JSON.stringify(oldRecipe)));
        const refs: string[] = [];
        stubMainTree(repo, () => tip, () => {
          refs.push(tip);
          return snapshot;
        });
        await insert(repo, "analyzing");
        await runner.onboardRepo(repo);
        if (name === "deleted") {
          tip = partialAfter;
          snapshot = resolved(oldRecipe);
          await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
        }
        const run = (await detail(repo)).run;
        if (run && name !== "added" && name !== "deleted") await completeAgent(repo, { failed: "no recipe" });

        tip = currentTip;
        if (name === "added") snapshot = resolved(oldRecipe);
        if (name === "deleted") snapshot = recipeTree(link);
        if (name === "directory-child") snapshot = recipeTree(link, { [file]: gitFile("part") });
        const reads = refs.length;
        await runner.repoPushed({ repo, files: [scenario.sibling ?? `${file}-backup`] });
        const sibling = refs.length - reads;
        await runner.repoPushed({ repo, files: [file], after: partialAfter });
        const waiting = await detail(repo);
        const pushRefs = refs.slice(reads);

        if (name === "added") {
          tip = "6".repeat(40);
          snapshot = resolved(newRecipe);
          await completeAgent(repo, { failed: "no recipe" });
          await runner.advanceOnboarding({ only: [repo] });
        } else if (name === "deleted") {
          await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
          await runner.advanceOnboarding({ only: [repo] });
        }
        const settled = await row(repo);
        outcomes.push({
          name, sibling, pushRefs, pending: waiting.recheckMain,
          state: settled.onboarding_state, source: settled.onboarding_detail?.recipeSource,
          setup: settled.onboarding_detail?.recipe?.setup, rechecked: refs.slice(reads + pushRefs.length),
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
      installationTokens.get = originalGet;
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
    return outcomes;
  };

  const checkAnalyzingConflicts = async () => {
    const outcomes = [];
    for (const name of ["agent", "accepted", "build"]) {
      const repo = `${NS}/analyzing-conflict-${name}`;
      const freshRecipe = { ...newRecipe, setup: ["fresh-main"] };
      await insert(repo, name === "agent" ? "failed" : name === "build" ? "ready" : "needs_input", {
        recipe: oldRecipe, recipeSource: "committed",
        ...(name === "agent" && { failure: { reason: "earlier error", at: sameStart.toISOString() } }),
        ...(name === "build" && { image: warmImage, secretsSet: ["API_KEY"] }),
      });
      await db.update(repoSettings).set({ onboarding_started_at: sameStart }).where(eq(repoSettings.repo, repo));
      let concurrent: RepoRow | undefined;
      const outcome = await pauseAtTransaction("before", () => runner.onboardRepo(repo), async () => {
        if (name === "agent") {
          committed[repo] = "{";
          assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
        } else if (name === "accepted") {
          committed[repo] = JSON.stringify(newRecipe);
          await runner.repoPushed({ repo, files: [recipes.RECIPE_PATH] });
        } else {
          await runner.requestRebuild(repo, "dependencies changed on main");
        }
        concurrent = await row(repo);
        committed[repo] = JSON.stringify(freshRecipe);
      }).then(() => "applied", (error: unknown) => {
        if (error instanceof Error && /changed while reading main/.test(error.message)) return "retry";
        throw error;
      });
      const waiting = await row(repo);
      const current = onboarding.parseDetail(waiting.onboarding_detail);
      const sandboxId = concurrent?.onboarding_detail?.run?.sandboxId;
      const box = sandboxId ? sandboxOf(sandboxId) : undefined;
      const live = box && !box.terminated;
      if (name === "agent") {
        await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
        await runner.advanceOnboarding({ only: [repo] });
      } else if (name === "build") {
        await finishBuild(repo, 0);
        await runner.advanceOnboarding({ only: [repo] });
      } else if (outcome === "retry") {
        await runner.onboardRepo(repo);
      }
      const settled = await detail(repo);
      outcomes.push({
        name, outcome, sameStart: waiting.onboarding_started_at?.getTime() === sameStart.getTime(),
        preserved: isDeepStrictEqual({ ...waiting, onboarding_detail: { ...current, recheckMain: undefined } }, {
          ...concurrent, onboarding_detail: { ...onboarding.parseDetail(concurrent?.onboarding_detail), recheckMain: undefined },
        }),
        pending: current.recheckMain, live, terminated: box?.terminated, source: settled.recipeSource, setup: settled.recipe?.setup,
      });
    }
    return outcomes;
  };

  const dependencyReason = "dependencies changed on main";
  const partialReason = "a push to main changed more than the factory can list";
  assert.deepEqual({
    dependencyRebuilds: await checkAgentDependencyRebuilds(),
    symlinkTargets: await checkSymlinkTargetPushes(),
    analyzingConflicts: await checkAnalyzingConflicts(),
  }, {
    dependencyRebuilds: [
      { name: "partial-listed", reason: partialReason },
      { name: "partial-unlisted", reason: partialReason },
      { name: "full-listed", reason: dependencyReason },
      { name: "active-build", reason: dependencyReason, followup: dependencyReason },
      { name: "missing-secret", reason: dependencyReason },
    ].map((outcome) => ({
      state: outcome.name === "missing-secret" ? "needs_input" : "rebuilding",
      build: outcome.name === "missing-secret" ? undefined : "build", missing: outcome.name === "missing-secret" ? ["API_KEY"] : [],
      failure: undefined, followup: undefined, remaining: undefined, preserves: true, sameBuild: true, sameQueue: true, ...outcome,
    })),
    symlinkTargets: [
      { name: "added", pushRefs: [currentTip], pending: true, state: "needs_input", source: "committed", setup: newRecipe.setup, rechecked: ["6".repeat(40)] },
      { name: "deleted", pushRefs: [currentTip], pending: true, state: "needs_input", source: "agent", setup: agentRecipe.setup, rechecked: [currentTip] },
      { name: "directory-child", pushRefs: [currentTip] },
      { name: "absolute" },
      { name: "outside" },
      { name: "regular-file", state: "needs_input", source: "committed", setup: oldRecipe.setup },
    ].map((outcome) => ({
      sibling: 0, pushRefs: [], pending: undefined, state: "failed", source: undefined, setup: undefined, rechecked: [], ...outcome,
    })),
    analyzingConflicts: [
      { name: "agent", outcome: "applied", pending: true, live: true, terminated: true, setup: ["fresh-main"] },
      { name: "accepted", outcome: "retry", setup: ["fresh-main"] },
      { name: "build", outcome: "retry", live: true, terminated: true, setup: oldRecipe.setup },
    ].map((outcome) => ({
      sameStart: true, preserved: true, pending: undefined, live: undefined, terminated: undefined, source: "committed", ...outcome,
    })),
  });

  const pinnedReads = [];
  const pinnedPath = recipes.RECIPE_PATH;
  const beforeMove = "a".repeat(40);
  const afterMove = "b".repeat(40);
  const savedAnswer = fake.answer;
  installationTokens.get = async () => "pinned-recipe-fixture-token";
  runner.onboardingRuntime.committedRecipe = readGitHubMain;
  try {
    for (const type of ["submodule", "file"]) {
      const repo = `${NS}/gitlink-${type}`;
      const sha = "d".repeat(40);
      await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
      globalThis.fetch = recipeGitFixture({
        repo, head: () => beforeMove, at: (ref) => {
          assert.equal(ref, beforeMove);
          return {
            entries: { [pinnedPath]: { kind: "submodule", sha } },
            contents: () => Response.json({ type, sha, submodule_git_url: "https://example.invalid/gitlink" }),
          };
        },
      });
      const outcome = await runner.repoPushed({ repo, files: [pinnedPath] }).then(() => "applied", (error: unknown) =>
        error instanceof Error ? error.name : String(error));
      const saved = await row(repo);
      pinnedReads.push([type, outcome, saved.onboarding_state, /submodule/i.test(saved.onboarding_detail?.failure?.reason ?? "")]);
    }

    const largeRepo = `${NS}/large-pinned-recipe`;
    const large = JSON.stringify(oldRecipe) + " ".repeat(2 ** 20);
    let head = beforeMove;
    globalThis.fetch = recipeGitFixture({
      repo: largeRepo,
      head: () => {
        const current = head;
        head = afterMove;
        return current;
      },
      at: (ref) => {
        assert.ok(ref === beforeMove || ref === afterMove);
        return ref === beforeMove
          ? { entries: { [pinnedPath]: gitFile(large) }, contents: () => Response.json({ type: "file", sha: "c".repeat(40), size: Buffer.byteLength(large), content: "", encoding: "none" }) }
          : { entries: { [pinnedPath]: gitFile(JSON.stringify(newRecipe)) }, contents: () => Response.json(contentsFile(JSON.stringify(newRecipe))) };
      },
    });
    await insert(largeRepo, "analyzing");
    const largeOutcome = await runner.onboardRepo(largeRepo).then((outcome) => "recipe" in outcome ? outcome.recipe : outcome, (error: unknown) =>
      error instanceof Error ? error.name : String(error));
    pinnedReads.push(["large", largeOutcome, (await row(largeRepo)).onboarding_state, (await detail(largeRepo)).recipe?.setup]);

    for (const first of ["dangling", "resolved"] as const) {
      const repo = `${NS}/repeated-symlink-target-${first}`;
      const target = "config/setup.json";
      const link = { kind: "symlink" as const, sha: "a".repeat(40), target: `../${target}` };
      const revisions = new Map<string, string | undefined>([
        ["1".repeat(40), undefined],
        ["2".repeat(40), JSON.stringify(oldRecipe)],
        ["3".repeat(40), JSON.stringify(newRecipe)],
        ["4".repeat(40), undefined],
      ]);
      let tip = (first === "dangling" ? "1" : "2").repeat(40);
      globalThis.fetch = recipeGitFixture({
        repo, head: () => tip, at: (ref) => {
          assert.ok(revisions.has(ref), "use the observed commit, not a branch alias");
          const text = revisions.get(ref);
          return {
            entries: { [pinnedPath]: link, ...(text !== undefined && { [target]: gitFile(text) }) },
            contents: () => Response.json(text === undefined ? { type: "symlink", sha: link.sha, target: link.target } : contentsFile(text)),
          };
        },
      });
      await insert(repo, "needs_input", { recipe: oldRecipe, recipeSource: "committed" });
      if (first === "dangling") {
        await runner.repoPushed({ repo, files: [pinnedPath] });
        assert.match((await detail(repo)).failure?.reason ?? "", /symbolic link/i);
        tip = "2".repeat(40);
        await runner.repoPushed({ repo, files: [target] });
      } else {
        await runner.onboardRepo(repo);
      }
      const accepted = (await row(repo)).onboarding_state;
      tip = "3".repeat(40);
      await runner.repoPushed({ repo, files: [target] });
      const modified = (await detail(repo)).recipe?.setup;
      tip = "4".repeat(40);
      await runner.repoPushed({ repo, files: [target] });
      const deleted = await row(repo);
      pinnedReads.push([first, accepted, modified, deleted.onboarding_state, /symbolic link/i.test(deleted.onboarding_detail?.failure?.reason ?? "")]);
    }

    const origin = mkdtempSync(join(tmpdir(), "onb-advance-origin-"));
    const repo = `${NS}/agent-pinned-checkout`;
    const checkout = join(origin, "sandbox");
    const worktree = join(origin, "agent");
    const upstream = join(origin, "upstream");
    const runGit = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
    try {
      runGit("init", "--quiet", "-b", "main", upstream);
      runGit("-C", upstream, "config", "user.name", "recipe fixture");
      runGit("-C", upstream, "config", "user.email", "recipe-fixture@example.invalid");
      mkdirSync(join(upstream, ".factory"));
      writeFileSync(join(upstream, pinnedPath), "{");
      runGit("-C", upstream, "add", pinnedPath);
      runGit("-C", upstream, "commit", "--quiet", "-m", "observed recipe");
      const observed = runGit("-C", upstream, "rev-parse", "HEAD");
      let advanced = observed;
      let box: FakeSandbox | undefined;
      globalThis.fetch = recipeGitFixture({
        repo, head: () => {
          const current = advanced;
          if (current === observed) {
            writeFileSync(join(upstream, pinnedPath), "]");
            runGit("-C", upstream, "commit", "--quiet", "-am", "advanced recipe");
            advanced = runGit("-C", upstream, "rev-parse", "HEAD");
          }
          return current;
        },
        at: (ref) => {
          assert.ok(ref === observed || ref === advanced);
          const text = ref === observed ? "{" : "]";
          return { entries: { [pinnedPath]: gitFile(text) }, contents: () => Response.json(contentsFile(text)) };
        },
      });
      fake.answer = (sandbox, argv) => {
        const remote = `https://github.com/${repo}.git`;
        if (argv[0] === "git" && argv[1] === "clone" && argv.includes(remote)) {
          runGit(...argv.slice(1).map((arg) => arg === remote ? upstream : arg === REPO_DIR ? checkout : arg));
          box = sandbox;
        } else if (sandbox === box && argv[0] === "git" && argv[1] === "-C" && argv[2] === REPO_DIR) {
          return { stdout: runGit("-C", checkout, ...argv.slice(3)) };
        } else if (sandbox === box && argv.slice(0, 3).join(" ") === "t3 thread start") {
          const base = argv[argv.indexOf("--worktree") + 1];
          const branch = argv[argv.indexOf("--branch") + 1];
          assert.ok(base && branch);
          runGit("-C", checkout, "worktree", "add", "--quiet", "-b", branch, worktree, base);
          return { stdout: '{"threadId":"thread-onb"}' };
        }
        return savedAnswer(sandbox, argv);
      };
      await insert(repo, "analyzing");
      const outcome = await runner.onboardRepo(repo);
      assert.deepEqual(outcome, { repo, agent: "thread-onb" });
      pinnedReads.push(["checkout", advanced !== observed, runGit("-C", worktree, "rev-parse", "HEAD") === observed, readFileSync(join(worktree, pinnedPath), "utf8")]);
      await completeAgent(repo, { failed: "no recipe" });
    } finally {
      fake.answer = savedAnswer;
      rmSync(origin, { recursive: true, force: true });
    }
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
    runner.onboardingRuntime.committedRecipe = readCommitted;
  }
  assert.deepEqual(pinnedReads, [
    ["submodule", "applied", "failed", true],
    ["file", "applied", "failed", true],
    ["large", "committed", "needs_input", oldRecipe.setup],
    ["dangling", "needs_input", newRecipe.setup, "failed", true],
    ["resolved", "needs_input", newRecipe.setup, "failed", true],
    ["checkout", true, true, "{"],
  ], "recipe identity, body, and agent worktree are pinned to the same Git observation");

  const pinRecoveryRoot = mkdtempSync(join(tmpdir(), "onb-pin-recovery-"));
  const pinRecoveryAnswer = fake.answer;
  const pinRecoveryRead = runner.onboardingRuntime.committedRecipe;
  const pinGit = (...args: string[]) => {
    const result = spawnSync("git", args, { encoding: "utf8", env: { ...process.env, LC_ALL: "C", GIT_ALLOW_PROTOCOL: "file" } });
    if (result.error) throw result.error;
    assert.notEqual(result.status, null, `git was killed: ${args.join(" ")}`);
    return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  };
  const pinGitOk = (...args: string[]) => {
    const result = pinGit(...args);
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.trim();
  };
  const pinCommit = (upstream: string, text: string) => {
    mkdirSync(join(upstream, ".factory"), { recursive: true });
    writeFileSync(join(upstream, pinnedPath), text);
    pinGitOk("-C", upstream, "add", pinnedPath);
    pinGitOk("-C", upstream, "-c", "user.name=recipe fixture", "-c", "user.email=recipe-fixture@example.invalid", "commit", "-qm", text);
    return { kind: "file" as const, commit: pinGitOk("-C", upstream, "rev-parse", "HEAD"), sha: pinGitOk("-C", upstream, "rev-parse", `HEAD:${pinnedPath}`), text };
  };
  try {
    const retained = join(pinRecoveryRoot, "retained");
    const replaced = join(pinRecoveryRoot, "replaced");
    pinGitOk("init", "-q", "-b", "main", retained);
    const old = pinCommit(retained, "{");
    pinGitOk("-C", retained, "branch", "-m", "archived");
    pinGitOk("-C", retained, "switch", "-q", "--orphan", "main");
    pinCommit(retained, "{}");
    pinGitOk("-C", retained, "update-ref", "-d", "refs/heads/archived", old.commit);
    pinGitOk("-C", retained, "config", "uploadpack.allowAnySHA1InWant", "true");
    pinGitOk("init", "-q", "-b", "main", replaced);
    const fresh = pinCommit(replaced, "{}");
    const manualPolicy = { phase: "pending", manual: true } as const;
    const outcomes = [];
    for (const scenario of ["fetch", "reobserve", "transport", "superseded", "exhausted"]) {
      const repo = `${NS}/pin-${scenario}`;
      const githubUrl = `https://github.com/${repo}.git`;
      const upstream = pathToFileURL(scenario === "fetch" ? retained : replaced).href;
      const retryAt = new Date();
      const reads: string[] = [];
      const worktrees: string[][] = [];
      const checkouts = new Map<FakeSandbox, string>();
      const held = async () => (await leases()).filter(([, , holder]) => holder === repo).length;
      runner.onboardingRuntime.committedRecipe = async (reading) => {
        if (reading !== repo) return pinRecoveryRead(reading);
        if (reads.length > 0) {
          assert.equal(await held(), 0, "release the old lease before re-observing main");
          assert.ok([...checkouts.keys()].every((sandbox) => sandbox.terminated), "terminate the old sandbox before re-observing main");
        }
        const observation = reads.length === 1 && scenario === "reobserve" ? fresh : old;
        reads.push(observation.commit);
        return observation;
      };
      fake.answer = async (sandbox, argv) => {
        const gitAt = argv[0] === "env" ? argv.indexOf("git") : argv[0] === "git" ? 0 : -1;
        const args = gitAt < 0 ? [] : argv.slice(gitAt + 1);
        if (args[0] === "clone" && args.includes(githubUrl)) {
          const checkout = join(pinRecoveryRoot, `${scenario}-${checkouts.size}`);
          pinGitOk(...args.map((arg) => arg === githubUrl ? upstream : arg === REPO_DIR ? checkout : arg));
          checkouts.set(sandbox, checkout);
          assert.notEqual(pinGit("-C", checkout, "cat-file", "-t", old.commit).code, 0, "the clone omits the old commit");
          if (scenario === "transport") pinGitOk("-C", checkout, "remote", "set-url", "origin", pathToFileURL(join(pinRecoveryRoot, "absent")).href);
          if (scenario === "superseded") await actions.writeRepoRequest(db, "onboard_repo", repo, retryAt);
          return {};
        }
        const checkout = checkouts.get(sandbox);
        if (checkout && args[0] === "-C" && args[1] === REPO_DIR) return pinGit("-C", checkout, ...args.slice(2));
        if (checkout && argv.slice(0, 3).join(" ") === "t3 thread start") {
          const base = argv[argv.indexOf("--worktree") + 1];
          const branch = argv[argv.indexOf("--branch") + 1];
          const worktree = `${checkout}-thread`;
          assert.ok(base && branch);
          pinGitOk("-C", checkout, "worktree", "add", "--quiet", "-b", branch, worktree, base);
          worktrees.push([pinGitOk("-C", worktree, "rev-parse", "HEAD"), readFileSync(join(worktree, pinnedPath), "utf8")]);
        }
        return pinRecoveryAnswer(sandbox, argv);
      };
      await insert(repo, "analyzing", { reviewerProbePolicy: manualPolicy });
      const started = await runner.onboardRepo(repo);
      const saved = await row(repo);
      const { mainObservation, reviewerProbePolicy, run } = onboarding.parseDetail(saved.onboarding_detail);
      const outcome = "agent" in started ? started.agent : "failed" in started ? "failed" : "skipped" in started ? started.skipped : started;
      outcomes.push([scenario, outcome, reads, worktrees, mainObservation?.accepted.commit,
        mainObservation?.agentBaseline, [...checkouts.keys()].map((sandbox) => sandbox.terminated),
        await held(), saved.onboarding_state, reviewerProbePolicy, run?.threadId,
        saved.onboarding_started_at?.getTime() === retryAt.getTime()]);
      if ("agent" in started) await completeAgent(repo, { failed: "fixture completed" });
    }
    assert.deepEqual(outcomes, [
      ["fetch", "thread-onb", [old.commit], [[old.commit, old.text]], old.commit,
        { kind: "file", sha: old.sha }, [false], 1, "analyzing", manualPolicy, "thread-onb", false],
      ["reobserve", "thread-onb", [old.commit, fresh.commit], [[fresh.commit, fresh.text]], fresh.commit,
        { kind: "file", sha: fresh.sha }, [true, false], 1, "analyzing", manualPolicy, "thread-onb", false],
      ["transport", "failed", [old.commit], [], old.commit, undefined, [true], 0, "failed", manualPolicy, undefined, false],
      ["superseded", "a newer onboarding was requested", [old.commit], [], undefined, undefined, [true], 0, "analyzing", manualPolicy, undefined, true],
      ["exhausted", "failed", [old.commit, old.commit], [], old.commit, undefined, [true, true], 0, "failed", manualPolicy, undefined, false],
    ], "onboarding starts from the observed commit or re-observes once after a missing pin, keeping retry and cleanup scoped to its run");
  } finally {
    fake.answer = pinRecoveryAnswer;
    runner.onboardingRuntime.committedRecipe = pinRecoveryRead;
    rmSync(pinRecoveryRoot, { recursive: true, force: true });
  }

  const watchRaces = [];
  const watchRecipe = (command: string) => ({ ...valid, setup: [command], warmKey: ["locks/**"] });
  const priorWatchRecipe = watchRecipe("echo prior");
  const staleWatchRecipe = watchRecipe("echo stale");
  const latestWatchRecipe = watchRecipe("echo latest");
  const buildUsesLatest = async (repo: string) => {
    const { run } = await detail(repo);
    if (run?.kind !== "build") return false;
    const latest = Buffer.from(latestWatchRecipe.setup[0] ?? "").toString("base64");
    return sandboxOf(run.sandboxId).files.get(BUILD_FILES.script)?.includes(latest) ?? false;
  };
  const finishWatchBuild = async (repo: string) => {
    if ((await detail(repo)).run?.kind !== "build") return;
    await finishBuild(repo, 0);
    await runner.advanceOnboarding({ only: [repo] });
  };
  let parentTraversal;
  let lateBuildClaim;
  installationTokens.get = async () => "recipe-watch-fixture-token";
  runner.onboardingRuntime.committedRecipe = readGitHubMain;
  try {
    for (const phase of ["initial", "initial-dangling", "retarget", "active-build", "agent-recheck"]) {
      const repo = `${NS}/watch-registration-${phase}`;
      const from = "config/previous.json";
      const to = "config/next.json";
      const { RECIPE_PATH } = recipes;
      const linkPush = { repo, files: [RECIPE_PATH] };
      const targetPush = { repo, files: [to] };
      const snapshot = (target: string, recipe?: typeof priorWatchRecipe) =>
        recipeTree({ kind: "symlink", target: `../${target}` }, recipe ? { [target]: gitFile(JSON.stringify(recipe)) } : {});
      const initial = phase === "initial" || phase === "initial-dangling";
      let tip = beforeMove;
      let tree = initial ? snapshot(to, phase === "initial" ? staleWatchRecipe : undefined)
        : snapshot(from, phase === "agent-recheck" ? undefined : priorWatchRecipe);
      let reads = 0;
      stubMainTree(repo, () => tip, () => {
        reads++;
        return tree;
      });
      await insert(repo, "analyzing");
      if (!initial) {
        await runner.onboardRepo(repo);
        await finishWatchBuild(repo);
        if (phase === "active-build") await runner.requestRebuild(repo, "the owner asked for a rebuild");
        tip = afterMove;
        tree = snapshot(to, staleWatchRecipe);
        if (phase === "agent-recheck") {
          const agent = (await detail(repo)).run;
          await runner.repoPushed(linkPush);
          assert.deepEqual((await detail(repo)).run, agent, "a retarget does not evict the running agent");
          await completeAgent(repo, { failed: "no recipe" });
        }
      }
      const earlierBuild = phase === "active-build" ? (await detail(repo)).run?.sandboxId : undefined;
      await pauseAtTransaction("before", () => initial ? runner.onboardRepo(repo)
        : phase === "agent-recheck" ? runner.advanceOnboarding({ only: [repo] }) : runner.repoPushed(linkPush), async () => {
        tip = "c".repeat(40);
        tree = snapshot(to, latestWatchRecipe);
        await runner.repoPushed(targetPush);
      });
      const afterRace = await detail(repo);
      const keptBuild = !earlierBuild || afterRace.run?.sandboxId === earlierBuild;
      if (earlierBuild) await finishWatchBuild(repo);
      const latestStarted = await buildUsesLatest(repo);
      if (afterRace.run?.kind === "agent") await completeAgent(repo, { failed: "no recipe" });
      await finishWatchBuild(repo);
      const latestImage = (await detail(repo)).image?.recipeHash === recipeHash(latestWatchRecipe);
      const beforeRepeat = { sandboxCount: fake.created, reads };
      await runner.advanceOnboarding({ only: [repo] });
      const idleTimer = reads === beforeRepeat.reads;
      await runner.repoPushed(targetPush);
      await runner.advanceOnboarding({ only: [repo] });
      const noDuplicateBuild = fake.created === beforeRepeat.sandboxCount;
      await finishWatchBuild(repo);
      watchRaces.push({ phase, keptBuild, latestStarted, latestImage, idleTimer, noDuplicateBuild });
    }

    const claimRepo = `${NS}/watch-registration-build-claim`;
    const claimTarget = "config/selected.json";
    const currentTarget = "config/updated.json";
    let claimTip = beforeMove;
    stubMainTree(claimRepo, () => claimTip, () => {
      const selected = claimTip === beforeMove;
      const target = selected ? claimTarget : currentTarget;
      return recipeTree({ kind: "symlink", target: `../${target}` }, {
        [target]: gitFile(JSON.stringify(selected ? priorWatchRecipe : latestWatchRecipe)),
      });
    });
    await insert(claimRepo, "analyzing");
    await runner.onboardRepo(claimRepo);
    await finishWatchBuild(claimRepo);
    await db.update(repoSettings).set({ onboarding_state: "rebuilding" }).where(eq(repoSettings.repo, claimRepo));
    const creating = Promise.withResolvers<void>();
    const resumeBuild = Promise.withResolvers<void>();
    const originalImage = sandboxRuntime.image;
    modal.api = { ...fakeModal, create: async (spec) => {
      creating.resolve();
      await resumeBuild.promise;
      return fakeModal.create(spec);
    } };
    const selectedBuild = runner.startBuilds({ only: [claimRepo] });
    try {
      await Promise.race([creating.promise, selectedBuild.then(() => assert.fail("the selected build did not create a sandbox"))]);
      claimTip = afterMove;
      sandboxRuntime.image = () => null;
      await runner.repoPushed({ repo: claimRepo, files: [recipes.RECIPE_PATH] });
    } finally {
      sandboxRuntime.image = originalImage;
      modal.api = fakeModal;
      resumeBuild.resolve();
      await selectedBuild;
    }
    const claimedAfterUpdate = (await detail(claimRepo)).run?.kind === "build";
    if (claimedAfterUpdate) await finishWatchBuild(claimRepo);
    await runner.advanceOnboarding({ only: [claimRepo] });
    lateBuildClaim = { claimedAfterUpdate, latestStarted: await buildUsesLatest(claimRepo) };
    await finishWatchBuild(claimRepo);

    const repo = `${NS}/parent-traversal-watch`;
    const bodyPath = "recipe.json";
    const assetPath = "assets/item";
    const snapshots = [true, true, false, true].map((hasAsset, index) =>
      recipeTree({ kind: "symlink", target: "../aliases/route/current.json" }, {
        "aliases/route": { kind: "symlink", target: "../layout/deep" },
        "layout/deep/current.json": { kind: "symlink", target: "../../assets/../recipe.json" },
        [bodyPath]: gitFile(JSON.stringify(index === 0 ? priorWatchRecipe : latestWatchRecipe)),
        ...(hasAsset && { [assetPath]: gitFile("only child") }),
      }));
    let revision = 0;
    let traversalReads = 0;
    stubMainTree(repo, () => String(revision + 1).repeat(40), () => {
      traversalReads++;
      return snapshots[revision] ?? assert.fail("unexpected traversal revision");
    });
    await insert(repo, "analyzing");
    await runner.onboardRepo(repo);
    await finishWatchBuild(repo);
    const beforeSibling = traversalReads;
    await runner.repoPushed({ repo, files: ["assets-backup/item", `${recipes.RECIPE_PATH}-other`] });
    const skippedSiblings = traversalReads === beforeSibling;
    const beforeSameDirectory = fake.created;
    await runner.repoPushed({ repo, files: [assetPath] });
    const noDirectoryRebuild = fake.created === beforeSameDirectory;
    await finishWatchBuild(repo);
    revision = 1;
    await runner.repoPushed({ repo, files: [bodyPath] });
    const finalPathStillWatched = await buildUsesLatest(repo);
    await finishWatchBuild(repo);
    revision = 2;
    await runner.repoPushed({ repo, files: [assetPath] });
    const broken = await row(repo);
    revision = 3;
    await runner.repoPushed({ repo, files: [assetPath] });
    const recovered = await row(repo);
    await finishWatchBuild(repo);
    parentTraversal = {
      skippedSiblings, noDirectoryRebuild, finalPathStillWatched,
      afterRemoval: broken.onboarding_state,
      brokenLink: /symbolic link/.test(broken.onboarding_detail?.failure?.reason ?? ""),
      afterRestoration: recovered.onboarding_state,
    };
  } finally {
    globalThis.fetch = originalFetch;
    installationTokens.get = originalGet;
    runner.onboardingRuntime.committedRecipe = readCommitted;
  }
  assert.deepEqual({ watchRaces, lateBuildClaim, parentTraversal }, {
    watchRaces: ["initial", "initial-dangling", "retarget", "active-build", "agent-recheck"].map((phase) => ({
      phase, keptBuild: true, latestStarted: true, latestImage: true, idleTimer: true, noDuplicateBuild: true,
    })),
    lateBuildClaim: { claimedAfterUpdate: false, latestStarted: true },
    parentTraversal: {
      skippedSiblings: true, noDirectoryRebuild: true, finalPathStillWatched: true,
      afterRemoval: "failed", brokenLink: true, afterRestoration: "rebuilding",
    },
  }, "a build uses main after watching newly resolved paths, including directories a symlink leaves through ..");

  {
    const noChange = "nothing the warm image depends on changed";
    const path = "packages/team/config";
    const target = `${path}/setup.json`;
    const sibling = `${path}/README.md`;
    const outside = {
      "packages/unrelated/README.md": gitFile("another package"),
      "packages/team/unrelated/README.md": gitFile("another directory"),
    };
    const outsidePaths = Object.keys(outside);
    const linkedTree = (dir: string, entries: FixtureSnapshot["entries"] = {}) =>
      recipeTree(undefined, { ".factory": { kind: "symlink", target: dir }, ...entries });
    const scopeRepo = `${NS}/parent-watch-scope`;
    let revision = 1;
    let tree = linkedTree(path, { [target]: gitFile(JSON.stringify(oldRecipe)) });
    const tip = () => revision.toString(16).repeat(40);
    const scope = [];
    const transitions = [];
    installationTokens.get = async () => "parent-watch-scope-fixture-token";
    runner.onboardingRuntime.committedRecipe = readGitHubMain;
    try {
      stubMainTree(scopeRepo, tip, () => tree);
      const fixture = globalThis.fetch;
      let calls = 0;
      globalThis.fetch = (...args) => {
        calls++;
        return fixture(...args);
      };
      const pushScope = (files: string[], snapshot: FixtureSnapshot) => {
        revision++;
        tree = snapshot;
        return runner.repoPushed({ repo: scopeRepo, files });
      };
      const pushOutside = async (previous: "valid" | "missing", snapshot: FixtureSnapshot) => {
        const observed = (await detail(scopeRepo)).mainObservation;
        const beforeCalls = calls;
        const reply = await pushScope(outsidePaths, snapshot);
        return { previous, calls: calls - beforeCalls, sameObservation: isDeepStrictEqual(observed, (await detail(scopeRepo)).mainObservation), reply };
      };
      await insert(scopeRepo, "analyzing");
      await runner.repoPushed({ repo: scopeRepo, files: [".factory"] });
      scope.push(await pushOutside("valid", linkedTree(path, { [target]: gitFile(JSON.stringify(oldRecipe)), ...outside })));
      await pushScope([target, ...outsidePaths], linkedTree(path));
      assert.equal((await row(scopeRepo)).onboarding_state, "failed", "removing the last children breaks the parent link");
      await pushScope([sibling], linkedTree(path, { [sibling]: gitFile("first child") }));
      const restored = await row(scopeRepo);
      assert.deepEqual([restored.onboarding_state, restored.onboarding_detail?.failure, restored.onboarding_detail?.mainObservation?.accepted.entry.kind],
        ["needs_input", undefined, "missing"], "the first child restores the directory even with previously absent ancestors");
      scope.push(await pushOutside("missing", linkedTree(path, { [sibling]: gitFile("first child"), ...outside })));
      await pushScope([sibling, ...outsidePaths], linkedTree(path));
      assert.equal((await row(scopeRepo)).onboarding_state, "failed");

      const team = "packages/team";
      const versions = {
        "versions/v1/config/setup.json": gitFile(JSON.stringify(oldRecipe)),
        "versions/v2/config/setup.json": gitFile(JSON.stringify(newRecipe)),
      };
      const intermediate = (version: string) => linkedTree(path, {
        ...versions, [team]: { kind: "symlink", target: `../versions/${version}` },
      });
      await pushScope([team, ...Object.keys(versions)], intermediate("v1"));
      assert.deepEqual([(await detail(scopeRepo)).failure, (await detail(scopeRepo)).recipe], [undefined, oldRecipe],
        "an intermediate path reappearing as a symlink restores the recipe");
      await pushScope([team], intermediate("v2"));
      assert.deepEqual((await detail(scopeRepo)).recipe, newRecipe, "retargeting only the intermediate link reloads the recipe");

      for (const first of ["push", "timer"]) {
        const repo = `${NS}/valid-to-missing-first-${first}`;
        const push = { repo, files: [".factory"] };
        const previous = "live-config";
        const next = "empty-config";
        let head = beforeMove;
        stubMainTree(repo, () => head, () => head === beforeMove
          ? linkedTree(previous, { [`${previous}/setup.json`]: gitFile(JSON.stringify(priorWatchRecipe)) })
          : linkedTree(next, { [`${next}/README.md`]: gitFile("no recipe") }));
        const resolved = await readGitHubMain(repo);
        assert.ok(resolved.kind === "symlink");
        const { commit, text, ...entry } = resolved;
        assert.equal(text, JSON.stringify(priorWatchRecipe));
        await insert(repo, "ready", {
          recipe: priorWatchRecipe, recipeSource: "committed", image: { ...warmImage, recipeHash: recipeHash(priorWatchRecipe) },
          mainObservation: { accepted: { id: crypto.randomUUID(), commit, entry } },
        });
        head = afterMove;
        const image = sandboxRuntime.image;
        const tick = () => runner.advanceOnboarding({ only: [repo] });
        const created = fake.created;
        const observed = await (async () => {
          sandboxRuntime.image = () => null;
          try {
            await assert.rejects(pauseAtTransaction("after", () => runner.repoPushed(push), async () => {
              const published = await detail(repo);
              assert.ok(published.mainWatch);
              assert.equal(published.mainObservation?.accepted.commit, beforeMove);
              if (first === "timer") await tick();
              else await pauseAtTransaction("before", tick, async () => { await runner.repoPushed(push); });
            }), /retry the push/);
            const accepted = await row(repo);
            const d = onboarding.parseDetail(accepted.onboarding_detail);
            const replay = await runner.repoPushed(push);
            return {
              state: accepted.onboarding_state, tip: d.mainObservation?.accepted.commit, entry: d.mainObservation?.accepted.entry.kind,
              failure: d.failure, reason: d.rebuild?.reason, replay, kept: isDeepStrictEqual(d.rebuild, (await detail(repo)).rebuild),
            };
          } finally {
            sandboxRuntime.image = image;
          }
        })();
        await tick();
        const buildRecipe = (await detail(repo)).run?.buildInput?.recipe;
        await finishWatchBuild(repo);
        await runner.repoPushed(push);
        await tick();
        const settled = await row(repo);
        transitions.push({ first, observed, buildRecipe, state: settled.onboarding_state, builds: fake.created - created });
      }
    } finally {
      globalThis.fetch = originalFetch;
      installationTokens.get = originalGet;
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
    assert.deepEqual({ scope, transitions }, {
      scope: ["valid", "missing"].map((previous) => ({ previous, calls: 0, sameObservation: true, reply: { repo: scopeRepo, skipped: noChange } })),
      transitions: ["push", "timer"].map((first) => ({
        first, observed: {
          state: "rebuilding", tip: afterMove, entry: "missing", failure: undefined, reason: "the recipe changed on main",
          replay: { repo: `${NS}/valid-to-missing-first-${first}`, skipped: noChange }, kept: true,
        }, buildRecipe: priorWatchRecipe, state: "ready", builds: 1,
      })),
    }, "parent links ignore unrelated pushes, and the first observer of a missing recipe schedules exactly one fallback build");
  }

  {
    const target = "recovery-config/setup.json";
    const linkedTree = (dir: string, files: FixtureSnapshot["entries"] = {}) =>
      recipeTree(undefined, { ".factory": { kind: "symlink", target: dir }, ...files });
    const broken = linkedTree("gone-config");
    const missing = linkedTree("recovery-config", { "recovery-config/README.md": gitFile("keeps the directory in Git") });
    const saved = {
      recipe: priorWatchRecipe, recipeSource: "committed", image: { ...warmImage, recipeHash: recipeHash(priorWatchRecipe) },
    } satisfies OnboardingDetail;
    const noChange = "nothing the warm image depends on changed";
    installationTokens.get = async () => "missing-recovery-fixture-token";
    runner.onboardingRuntime.committedRecipe = readGitHubMain;
    try {
      for (const first of ["push", "timer"]) {
        const repo = `${NS}/missing-recovery-first-${first}`;
        const push = { repo, files: [".factory"] };
        let tip = beforeMove;
        stubMainTree(repo, () => tip, () => tip === beforeMove ? broken : missing);
        await insert(repo, "ready", saved);
        await runner.repoPushed(push);
        const failed = await row(repo);
        assert.equal(failed.onboarding_state, "failed");
        assert.match(failed.onboarding_detail?.failure?.reason ?? "", /symbolic link/);
        tip = afterMove;

        const image = sandboxRuntime.image;
        sandboxRuntime.image = () => null;
        try {
          if (first === "timer") {
            await assert.rejects(pauseAtTransaction("after", () => runner.repoPushed(push), async () => {
              const published = await detail(repo);
              assert.ok(published.mainWatch?.paths.includes(target), "the push published the missing target's watch");
              assert.equal(published.mainObservation?.accepted.commit, beforeMove, "the push has not yet accepted the new entry");
              await runner.advanceOnboarding({ only: [repo] });
            }), /retry the push/);
          } else {
            await runner.repoPushed(push);
          }
          const accepted = await row(repo);
          const d = onboarding.parseDetail(accepted.onboarding_detail);
          assert.deepEqual([d.mainObservation?.accepted.commit, d.mainObservation?.accepted.entry.kind, d.mainWatch, d.recheckMain],
            [afterMove, "missing", undefined, undefined], first);
          assert.deepEqual([accepted.onboarding_state, d.failure, d.recipe, d.recipeSource, d.rebuild?.reason, d.run],
            ["rebuilding", undefined, saved.recipe, saved.recipeSource, "the recipe changed on main", undefined],
            `${first} accepts missing and queues the stored recipe without retaining the link failure`);
          assert.deepEqual(await runner.repoPushed(push), { repo, skipped: noChange }, "replaying the push leaves recovery queued");
          assert.deepEqual((await detail(repo)).rebuild, d.rebuild);
        } finally {
          sandboxRuntime.image = image;
        }

        const created = fake.created;
        await runner.advanceOnboarding({ only: [repo] });
        const { run } = await detail(repo);
        assert.deepEqual([run?.kind, run?.buildInput?.recipe, fake.created - created], ["build", saved.recipe, 1], first);
        assert.deepEqual(await runner.repoPushed(push), { repo, skipped: noChange });
        const replayed = await detail(repo);
        assert.deepEqual([replayed.run, replayed.rebuild], [run, undefined], "replay keeps the active fallback build");
        await finishWatchBuild(repo);
        assert.deepEqual(await runner.repoPushed(push), { repo, skipped: noChange });
        await runner.advanceOnboarding({ only: [repo] });
        const ready = await row(repo);
        assert.deepEqual([ready.onboarding_state, ready.onboarding_detail?.image?.recipeHash, fake.created - created],
          ["ready", recipeHash(saved.recipe), 1], "the same missing observation does not build again after recovery");
      }

      for (const first of ["push", "timer"]) {
        for (const scenario of ["stale-invalid-main", "unrelated-failure", "no-recipe"]) {
          const repo = `${NS}/missing-already-accepted-${first}-${scenario}`;
          stubMainTree(repo, () => afterMove, () => missing);
          const { commit, ...entry } = await readGitHubMain(repo);
          assert.equal(entry.kind, "missing");
          const failure = scenario === "no-recipe" ? undefined : {
            reason: scenario === "stale-invalid-main" ? invalidMainReason : "The image build failed: setup did not complete.",
            at: sameStart.toISOString(),
          };
          const cached = scenario === "no-recipe" ? undefined : oldRecipe;
          await insert(repo, "failed", {
            ...(cached && { recipe: cached, recipeSource: "committed" }),
            mainObservation: { accepted: { id: crypto.randomUUID(), commit, entry } },
            failure,
            ...(first === "timer" && { recheckMain: true }),
          });
          const created = fake.created;
          const recovers = scenario === "stale-invalid-main";
          if (first === "timer") {
            await runner.advanceOnboarding({ only: [repo] });
          } else {
            const outcome = await runner.repoPushed({ repo, files: [target] });
            if (!recovers) assert.deepEqual(outcome, { repo, skipped: cached ? noChange : "no recipe yet" });
          }
          const settled = await row(repo);
          const d = onboarding.parseDetail(settled.onboarding_detail);
          assert.deepEqual([settled.onboarding_state, d.failure, d.recipe, d.missingSecrets, d.run, d.recheckMain,
            d.mainObservation?.accepted.entry, fake.created - created],
          [recovers ? "needs_input" : "failed", recovers ? undefined : failure, cached, recovers ? ["API_KEY"] : undefined,
            undefined, undefined, entry, 0], `${first}: ${scenario}`);
        }
      }
    } finally {
      globalThis.fetch = originalFetch;
      installationTokens.get = originalGet;
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
  }

  {
    const target = "config/legacy-setup.json";
    const link = { kind: "symlink" as const, target: `../${target}` };
    const linkedRecipe = (text: string) => recipeTree(link, { [target]: gitFile(text) });
    installationTokens.get = async () => "legacy-watch-fixture-token";
    runner.onboardingRuntime.committedRecipe = readGitHubMain;
    try {
      for (const source of ["committed", "agent"] as const) {
        const repo = `${NS}/legacy-watch-${source}`;
        const unrelated = { repo, files: ["src/unrelated.ts"] };
        const targetPush = { repo, files: [target] };
        const cached = source === "committed" ? priorWatchRecipe : { ...priorWatchRecipe, setup: ["echo from agent"] };
        let tip = beforeMove;
        const refs: string[] = [];
        stubMainTree(repo, () => tip, () => {
          refs.push(tip);
          return linkedRecipe(JSON.stringify(tip === beforeMove ? priorWatchRecipe : latestWatchRecipe));
        });
        await insert(repo, "ready", {
          recipe: cached, recipeSource: source, image: { ...warmImage, recipeHash: recipeHash(cached) },
          ...(source === "agent" && { recipePr: `https://github.com/${repo}/pull/7` }),
        });
        await writeRepository(db, { ...manual, repo, requiredReviewers: ["bugbot"] }, OWNER, sameStart);
        const before = await row(repo);
        const created = fake.created;
        await runner.repoPushed(unrelated);
        const watched = await row(repo);
        const observation = (await detail(repo)).mainObservation;
        assert.ok(observation, `${source}: bootstrap records an observation`);
        assert.equal(observation.accepted.commit, beforeMove, `${source}: bootstrap pins the observed head`);
        assert.ok(observation.accepted.entry.kind === "symlink");
        assert.deepEqual(observation.accepted.entry.paths, [target]);
        assert.equal(observation.agentBaseline, undefined, "bootstrap is not an observation from the agent's start");
        assert.deepEqual(watched, { ...before, onboarding_detail: { ...before.onboarding_detail, mainObservation: observation } });
        assert.deepEqual(refs, [beforeMove, beforeMove], "registration reads main again after publication");
        await runner.repoPushed(unrelated);
        assert.deepEqual(await row(repo), watched, "an unrelated delivery does not bootstrap twice");
        assert.deepEqual(refs, [beforeMove, beforeMove]);
        await runner.repoPushed(targetPush);
        assert.deepEqual([(await detail(repo)).recipe, (await detail(repo)).recipeSource, fake.created], [cached, source, created],
          "an unchanged link target does not replace a cached recipe or start a build");

        tip = afterMove;
        await runner.repoPushed(targetPush);
        const updated = await row(repo);
        assert.deepEqual([updated.onboarding_detail?.recipe, updated.onboarding_detail?.recipeSource,
          updated.onboarding_detail?.reviewerProbePolicy, updated.required_reviewers], [latestWatchRecipe, "committed", manuallyAccepted, ["bugbot"]]);
        assert.equal(await buildUsesLatest(repo), true, "the newly watched target still hands over on a real change");
        await finishWatchBuild(repo);
      }

      {
        const repo = `${NS}/legacy-agent-late-target-push`;
        globalThis.fetch = recipeGitFixture({
          repo, head: () => currentTip, at: (ref) => {
            assert.ok([beforeMove, afterMove, currentTip].includes(ref));
            return linkedRecipe(JSON.stringify(ref === beforeMove ? staleWatchRecipe : latestWatchRecipe));
          },
        });
        await insert(repo, "ready", { recipe: priorWatchRecipe, recipeSource: "agent",
          image: { ...warmImage, recipeHash: recipeHash(priorWatchRecipe) } });
        const created = fake.created;
        await runner.repoPushed({ repo, files: ["src/unrelated.ts"] });
        assert.equal((await detail(repo)).mainObservation?.accepted.commit, currentTip);
        await runner.repoPushed({ repo, files: [target], before: afterMove, after: currentTip });
        assert.deepEqual([(await detail(repo)).recipeSource, fake.created], ["agent", created],
          "a delivery whose endpoints resolve to the same entry does not hand over");
        await runner.repoPushed({ repo, files: [target], before: beforeMove, after: afterMove });
        assert.equal(await buildUsesLatest(repo), true,
          "a delayed delivery can prove that the entry already discovered by bootstrap really changed");
        await finishWatchBuild(repo);
      }

      for (const phase of ["active-build", "new-generation"] as const) {
        const repo = `${NS}/legacy-target-first-${phase}`;
        let tip = beforeMove;
        const refs: string[] = [];
        stubMainTree(repo, () => tip, () => {
          refs.push(tip);
          return linkedRecipe(JSON.stringify(tip === beforeMove ? staleWatchRecipe : latestWatchRecipe));
        });
        await insert(repo, "ready", { recipe: priorWatchRecipe, recipeSource: "committed",
          image: { ...warmImage, recipeHash: recipeHash(priorWatchRecipe) } });
        if (phase === "active-build") await runner.requestRebuild(repo, ownerRebuild);
        const running = (await detail(repo)).run;
        let replacement: RepoRow | undefined;
        await pauseAtTransaction("after", () => runner.repoPushed({ repo, files: [target] }), async () => {
          const published = await detail(repo);
          assert.deepEqual([published.mainWatch?.paths, published.mainObservation, published.recipe, published.run],
            [[target], undefined, priorWatchRecipe, running], "the first target-only push publishes before choosing a recipe");
          tip = afterMove;
          if (phase === "new-generation") {
            await actions.writeRepoRequest(db, "onboard_repo", repo, sameStart);
            replacement = await row(repo);
          }
        });
        assert.deepEqual(refs, [beforeMove, afterMove], "a head change while publishing cannot pin the stale result");
        if (phase === "new-generation") {
          assert.ok(replacement);
          assert.deepEqual(await row(repo), replacement, "a late bootstrap leaves a newer onboarding generation untouched");
        } else {
          const queued = await detail(repo);
          assert.equal(running?.kind, "build");
          assert.deepEqual([queued.run, queued.recipe, queued.rebuild?.reason, queued.mainWatch],
            [running, latestWatchRecipe, "the recipe changed on main", undefined]);
          await finishWatchBuild(repo);
          assert.equal(await buildUsesLatest(repo), true, "the existing build finishes before the newer recipe builds");
          await finishWatchBuild(repo);
        }
      }

      for (const initial of ["missing", "invalid"] as const) {
        const repo = `${NS}/legacy-watch-${initial}`;
        const unrelated = { repo, files: ["src/unrelated.ts"] };
        let tip = beforeMove;
        let reads = 0;
        stubMainTree(repo, () => tip, () => {
          reads++;
          if (tip === afterMove) return linkedRecipe(JSON.stringify(latestWatchRecipe));
          if (initial === "missing") return recipeTree();
          return reads === 2 ? Response.json({}, { status: 503 }) : linkedRecipe("{");
        });
        await insert(repo, "ready", { recipe: priorWatchRecipe, recipeSource: "agent",
          image: { ...warmImage, recipeHash: recipeHash(priorWatchRecipe) } });
        const created = fake.created;
        if (initial === "invalid") {
          assert.equal(await pushOutcome(runner.repoPushed(unrelated)), 503);
          assert.deepEqual((await detail(repo)).mainWatch?.paths, [target]);
          await runner.advanceOnboarding({ only: [repo] });
        } else {
          await runner.repoPushed(unrelated);
        }
        const watched = await row(repo);
        const d = onboarding.parseDetail(watched.onboarding_detail);
        assert.deepEqual([watched.onboarding_state, d.recipeSource, d.recipe, d.failure, d.mainWatch,
          d.mainObservation?.accepted.entry.kind, d.recheckMain, fake.created],
        ["ready", "agent", priorWatchRecipe, undefined, undefined, initial === "missing" ? "missing" : "symlink", undefined, created],
        "unknown or unusable main content does not replace the old recipe on an unrelated push");
        await runner.repoPushed(unrelated);
        assert.equal(reads, initial === "missing" ? 1 : 3, "an absent or invalid entry is still a settled observation");
        tip = afterMove;
        await runner.repoPushed({ repo, files: [initial === "missing" ? recipes.RECIPE_PATH : target] });
        assert.equal(await buildUsesLatest(repo), true);
        await finishWatchBuild(repo);
      }

      const runningRepo = `${NS}/legacy-target-during-agent`;
      let agentTip = beforeMove;
      globalThis.fetch = recipeGitFixture({
        repo: runningRepo, head: () => agentTip, at: (ref) => {
          assert.ok([beforeMove, currentTip, afterMove].includes(ref));
          return linkedRecipe(ref === afterMove ? JSON.stringify(newRecipe) : "{");
        },
      });
      await insert(runningRepo, "analyzing");
      assert.deepEqual(await runner.onboardRepo(runningRepo), { repo: runningRepo, agent: "thread-onb" });
      await restoreLegacyAgentRow(runningRepo);
      const live = (await detail(runningRepo)).run;
      await runner.repoPushed({ repo: runningRepo, files: ["src/unrelated.ts"], before: beforeMove, after: currentTip });
      assert.deepEqual([(await detail(runningRepo)).run, (await detail(runningRepo)).recheckMain], [live, undefined]);
      agentTip = afterMove;
      await runner.repoPushed({ repo: runningRepo, files: [target], before: currentTip, after: afterMove });
      assert.deepEqual([(await detail(runningRepo)).run, (await detail(runningRepo)).recheckMain], [live, true],
        "a legacy agent keeps running while a real target update is deferred");
      await completeAgent(runningRepo, { prUrl: `https://github.com/${runningRepo}/pull/7` });
      await runner.advanceOnboarding({ only: [runningRepo] });
      const settled = await detail(runningRepo);
      assert.deepEqual([settled.recipe, settled.recipeSource, settled.recheckMain, settled.run],
        [newRecipe, "committed", undefined, undefined]);
    } finally {
      globalThis.fetch = originalFetch;
      installationTokens.get = originalGet;
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
  }

  // A run that never gets recorded hands its lease back: here the sandbox cannot be created.
  const FLAKY = `${NS}/flaky`;
  await insert(FLAKY, "analyzing");
  modal.api = { ...fakeModal, create: async () => Promise.reject(new Error("modal is down")) };
  await assert.rejects(runner.onboardRepo(FLAKY), /modal is down/);
  modal.api = fakeModal;
  assert.deepEqual(await leases(), [], "a failed sandbox create releases the slot");
  assert.equal(await leaseSlot(eq(jobs.key, raceKey), [slotA]), slotA, "which a job can then lease");
  assert.deepEqual(await leases(), [[slotA, "job", jobId("linear", jobIds[3]!)]]);
  await db.update(jobs).set({ codex_slot: null }).where(eq(jobs.key, raceKey));
  assert.deepEqual(await leases(), [], "clearing the job's slot releases it");

  // A sandbox create that never answers, as when the machine sleeps through it, gives up well inside the
  // queue's step timeout: the slot goes back, the row is not failed, and the sandbox it returns late is ended.
  const SLOW = `${NS}/slow`;
  await insert(SLOW, "analyzing");
  let late: FakeSandbox | undefined;
  modal.createTimeoutMs = 50;
  modal.api = {
    ...fakeModal,
    create: async (spec) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return (late = (await fakeModal.create(spec)) as FakeSandbox);
    },
  };
  const slowStarted = Date.now();
  await assert.rejects(runner.onboardRepo(SLOW), /Modal did not create sandbox onboard-agent-.+ within 0.05 s/);
  assert.ok(Date.now() - slowStarted < 1_000, "the intent step returns at the create timeout");
  d = await detail(SLOW);
  assert.deepEqual([(await row(SLOW)).onboarding_state, d.run, d.failure, await leases()], ["analyzing", undefined, undefined, []], "a timed-out create leaves the row to its intent's retry");
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(late?.terminated, true, "the sandbox the abandoned create returned is ended");
  modal.api = fakeModal;
  modal.createTimeoutMs = 120_000;
  assert.deepEqual(await runner.onboardRepo(SLOW), { repo: SLOW, agent: "thread-onb" }, "the retry starts the agent");
  await db.update(repoSettings).set({ enabled: false, onboarding_detail: {} }).where(eq(repoSettings.repo, SLOW));
  await db.delete(codexSlotLeases).where(eq(codexSlotLeases.slot, slotA));

  // A runner that restarted between taking the slot and creating the sandbox: the next tick hands the
  // slot back and leaves the row for the retry of the intent it never recorded.
  const DIED = `${NS}/died`;
  const leftRun = { kind: "agent" as const, machine: TEST_MACHINE_ID, startedAt: new Date().toISOString(), slot: slotA };
  await insert(DIED, "analyzing", { run: leftRun });
  assert.deepEqual(await leases(), [[slotA, "onboarding", DIED]]);
  await runner.advanceOnboarding({ only: await ours() });
  d = await detail(DIED);
  assert.deepEqual([(await row(DIED)).onboarding_state, d.run, d.failure, await leases()], ["analyzing", undefined, undefined, []], "the abandoned run is cleared and its lease released");
  // The retry can come first: it clears the run itself instead of waiting on it.
  await db.update(repoSettings).set({ onboarding_detail: { run: leftRun } }).where(eq(repoSettings.repo, DIED));
  assert.deepEqual(await runner.onboardRepo(DIED), { repo: DIED, agent: "thread-onb" }, "an onboard retry starts over from this runner's abandoned run");
  await db.update(repoSettings).set({ enabled: false, onboarding_detail: {} }).where(eq(repoSettings.repo, DIED));
  await db.delete(codexSlotLeases).where(eq(codexSlotLeases.slot, slotA));
  // Another runner's run waits LEASING_GIVE_UP_MS for that runner, then fails for the owner to retry.
  const GONE = `${NS}/gone`;
  const goneRun = { kind: "agent" as const, machine: "another-machine", startedAt: new Date().toISOString(), slot: slotA };
  await insert(GONE, "analyzing", { run: goneRun });
  assert.match(JSON.stringify(await runner.onboardRepo(GONE)), /an agent run is in flight/, "another runner's run is waited for");
  await runner.advanceOnboarding({ only: await ours() });
  assert.deepEqual((await detail(GONE)).run, goneRun);
  await db.update(repoSettings).set({ onboarding_detail: { run: { ...goneRun, startedAt: new Date(Date.now() - 31 * 60_000).toISOString() } } }).where(eq(repoSettings.repo, GONE));
  await runner.advanceOnboarding({ only: await ours() });
  d = await detail(GONE);
  assert.deepEqual([(await row(GONE)).onboarding_state, d.run, await leases()], ["failed", undefined, []]);
  assert.match(d.failure!.reason, /stopped before its sandbox was created/);

  // A socket that dies under a checked-out client, as a transaction's does after the machine slept, does not end the runner.
  const checkedOut = await db.$client.connect();
  const socketErrors: unknown[] = [];
  console.error = (...args: unknown[]) => void socketErrors.push(...args);
  checkedOut.emit("error", new Error("read ECONNRESET"));
  console.error = realError;
  checkedOut.release(true);
  assert.match(String(socketErrors[0]), /ECONNRESET/, "the error is logged instead");

  // Leases no job or onboarding run records, such as one an older runner left between leasing and recording, are reaped.
  const longAgo = new Date(Date.now() - ORPHAN_LEASE_MS - 60_000);
  await db.insert(codexSlotLeases).values([
    { slot: slotA, holder_kind: "onboarding", holder_id: DIED, leased_at: longAgo },
    { slot: slotB, holder_kind: "job", holder_id: jobId("linear", jobIds[3]!), leased_at: longAgo },
  ]);
  assert.deepEqual((await releaseOrphanLeases()).sort(), [slotA, slotB].sort());
  assert.deepEqual(await leases(), [], "orphan leases are released");
  await db.insert(codexSlotLeases).values({ slot: slotA, holder_kind: "onboarding", holder_id: DIED });
  assert.deepEqual(await releaseOrphanLeases(), [], "a fresh lease is left to the runner taking it");
  await db.delete(codexSlotLeases).where(eq(codexSlotLeases.slot, slotA));
  await db.update(jobs).set({ codex_slot: slotA }).where(eq(jobs.key, raceKey));
  assert.deepEqual(await releaseOrphanLeases(Date.now() + 2 * ORPHAN_LEASE_MS), [], "a lease its job still records stays");
  await db.update(jobs).set({ codex_slot: null }).where(eq(jobs.key, raceKey));

  // Secrets: the value goes to the store and nowhere else; the names are recorded and the build starts.
  console.log = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));
  const stored = new Map<string, Record<string, string>>();
  let upsertFails = false;
  const secretDeps = (configured = true, user: typeof owner | null = owner) => ({
    user: async () => user,
    registry: async () => db.select().from(repoSettings),
    modalConfigured: () => configured,
    upsert: async (name: string, entries: Record<string, string>) => {
      if (upsertFails) throw new Error(`rejected ${Object.values(entries).join(",")}`);
      stored.set(name, { ...stored.get(name), ...entries });
    },
    recordNames: (repo: string, names: string[]) => actions.recordSecretNames(db, repo, names, new Date()),
  });
  assert.equal((await actions.saveRepoSecrets(secretDeps(true, null), { repo: AGENT, values: { API_KEY: VALUE } })).ok, false, "only the owner saves secrets");
  assert.match(JSON.stringify(await actions.saveRepoSecrets(secretDeps(false), { repo: AGENT, values: { API_KEY: VALUE } })), /bun scripts\/repo-secret.ts .+ API_KEY/, "without a Modal token the panel points to the CLI");
  assert.match(JSON.stringify(await actions.saveRepoSecrets(secretDeps(), { repo: AGENT, values: { OTHER: VALUE } })), /names no env var OTHER/);
  upsertFails = true;
  const refused = await actions.saveRepoSecrets(secretDeps(), { repo: AGENT, values: { API_KEY: VALUE } });
  assert.equal(refused.ok, false);
  assert.ok(!JSON.stringify(refused).includes(VALUE), "an error never echoes the value");
  upsertFails = false;
  assert.deepEqual(await actions.saveRepoSecrets(secretDeps(), { repo: AGENT, values: { API_KEY: VALUE } }), { ok: true });
  assert.deepEqual(stored.get(onboarding.modalSecretName(AGENT)), { API_KEY: VALUE }, "the value is in the repo's Modal secret");
  d = await detail(AGENT);
  assert.deepEqual([(await row(AGENT)).onboarding_state, d.secretsSet, d.missingSecrets], ["building", ["API_KEY"], []], "names only, and on to building");
  const leaks = await db.execute(sql`
    select (select count(*) from repo_settings where onboarding_detail::text like ${`%${VALUE}%`})
         + (select count(*) from intents where coalesce(detail, '') || coalesce(result, '') like ${`%${VALUE}%`})
         + (select count(*) from events where payload::text like ${`%${VALUE}%`}) as n`);
  assert.equal(Number((leaks.rows[0] as { n: string | number }).n), 0, "no table holds the value");
  const rebuildIntent = (await db.select().from(intents).where(eq(intents.detail, AGENT))).map((i) => i.kind);
  assert.deepEqual(rebuildIntent, ["rebuild_repo_image"], "a runner is asked to build");
  console.log = realLog;
  console.error = realError;
  assert.ok(!logged.some((l) => l.includes(VALUE)), "and no log line holds it");
  await runner.requestRebuild(AGENT, "the owner asked for a rebuild");
  d = await detail(AGENT);
  const agentBuild = sandboxOf(d.run?.sandboxId);
  assert.deepEqual(agentBuild.spec!.namedSecrets, [onboarding.modalSecretName(AGENT)], "the build sandbox gets the repo's secret by name");
  assert.equal(d.run?.checks, false, "an agent's recipe was checked by the agent");
  await finishBuild(AGENT, 0);
  await runner.advanceOnboarding({ only: await ours() });
  assert.equal((await row(AGENT)).onboarding_state, "ready");
  await db.update(repoSettings).set({ enabled: false }).where(eq(repoSettings.repo, AGENT));

  // Failure paths: an agent that writes no result, or gives up, fails the row with why.
  await insert(BROKEN, "analyzing");
  await runner.onboardRepo(BROKEN);
  threadState = "stopped";
  await runner.advanceOnboarding({ only: await ours() });
  d = await detail(BROKEN);
  assert.deepEqual([(await row(BROKEN)).onboarding_state, d.failure?.reason, d.failure?.log], ["failed", "The onboarding agent ended without writing its result.", "I wrote the recipe."]);
  threadState = "running";
  await actions.writeRepoRequest(db, "onboard_repo", BROKEN, new Date());
  assert.deepEqual([(await row(BROKEN)).onboarding_state, (await detail(BROKEN)).failure], ["analyzing", undefined], "Retry onboarding starts over");
  await runner.onboardRepo(BROKEN);
  threadState = "stopped";
  sandboxOf((await detail(BROKEN)).run?.sandboxId).files.set(runner.ONBOARDING_RESULT, JSON.stringify({ failed: "the repo needs a running Postgres for every check" }));
  await runner.advanceOnboarding({ only: await ours() });
  assert.equal((await detail(BROKEN)).failure?.reason, "The onboarding agent could not write a recipe: the repo needs a running Postgres for every check");
  threadState = "running";
  sandboxRuntime.image = () => null;
  await actions.writeRepoRequest(db, "onboard_repo", BROKEN, new Date());
  await runner.onboardRepo(BROKEN);
  assert.match((await detail(BROKEN)).failure!.reason, /^The onboarding cloud sandbox cannot start: no sandbox image is built/);
  sandboxRuntime.image = () => baseImage;

  const setupSources = ["setup", "other-branch", "fork", "missing-head-repo", "previous-commit", "legacy-setup", "legacy-other-branch"] as const;
  const setupFixtures = new Map(setupSources.map((source) => {
    const repo = `${NS}/setup-source-${source}`;
    const legacy = source.startsWith("legacy-");
    return [repo, {
      source,
      legacy,
      head: {
        sha: source === "previous-commit" ? "b".repeat(40) : setupCommit,
        ref: source.endsWith("other-branch") ? "feature/other" : "factory/onboarding",
        repo: source === "missing-head-repo" ? null : { full_name: source === "fork" ? `fork/${repo.split("/")[1]}` : repo.toUpperCase() },
      },
    }];
  }));
  const pullLookups = new Set<string>();
  const checkLookups = new Set<string>();
  const retryProbeRepo = `${NS}/setup-source-malformed`;
  let retryPullReads = 0;
  let retryCheckReads = 0;
  const setupApi = await serve(0, async (request) => {
    const { pathname } = new URL(request.url);
    const [, , owner, name] = pathname.split("/");
    const repo = `${owner}/${name}`;
    if (repo === retryProbeRepo && pathname === `/repos/${repo}/pulls/7`) {
      const pull = { state: "open", merged_at: null, head: { sha: setupCommit, ref: "factory/onboarding", repo: { full_name: repo } } };
      return Response.json(++retryPullReads === 1 ? pull : { ...pull, closed_at: null });
    }
    if (repo === retryProbeRepo && pathname === `/repos/${repo}/commits/${setupCommit}/check-runs`) {
      retryCheckReads++;
      return Response.json({ total_count: 1, check_runs: [kodyCheck] });
    }
    const fixture = setupFixtures.get(repo);
    if (fixture && pathname === `/repos/${repo}/pulls/${fixture.legacy ? 5 : 7}`) {
      pullLookups.add(repo);
      return Response.json({ state: "open", merged_at: null, closed_at: null, head: fixture.head });
    }
    if (fixture && pathname === `/repos/${repo}/commits/${fixture.head.sha}/check-runs`) {
      checkLookups.add(repo);
      const runs = fixture.source === "legacy-setup" ? [kodyCheck, { id: 2, name: "Cursor Bugbot", status: "queued", conclusion: null }] : [kodyCheck];
      return Response.json({ total_count: runs.length, check_runs: runs });
    }
    if ((fixture || repo === retryProbeRepo) && pathname === `/repos/${repo}/commits/${fixture?.head.sha ?? setupCommit}/check-suites`) {
      return Response.json({ total_count: 1, check_suites: [{ id: 1 }] });
    }
    if (fixture && pathname === `/repos/${repo}/commits/${fixture.head.sha}/status`) {
      return Response.json({ state: "pending", total_count: 0, statuses: [] });
    }
    return new Response(null, { status: 404 });
  });
  const setupDecisions = [];
  try {
    runner.onboardingRuntime.reviewersRan = pullsClient({
      api: `http://localhost:${setupApi.port}`,
      tokens: { get: async () => "stub-token", evict: () => undefined },
    }).reviewersRan;
    for (const [repo, { source, legacy }] of setupFixtures) {
      if (legacy) {
        await writeLegacyProbe(repo);
      } else {
        await actions.writeNewRepository(db, repo, OWNER, new Date());
        assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
        await completeAgent(repo, { prUrl: `https://github.com/${repo}/pull/7` });
      }
      if (source !== "legacy-setup") await db.update(repoSettings).set({ required_reviewers: ["retired-bot", "bugbot"] }).where(eq(repoSettings.repo, repo));
      const probe = (await detail(repo)).reviewerProbe;
      assert.ok(probe, `watch the reported ${source} PR before detecting reviewers`);
      runner.onboardingRuntime.now = () => new Date(Date.parse(probe.since) + config.factory.noCiGraceMinutes * 60_000);
      await runner.advanceOnboarding({ only: [repo] });
      runner.onboardingRuntime.now = realNow;
      const settings = await row(repo);
      setupDecisions.push({
        source, pullRead: pullLookups.has(repo), checksRead: checkLookups.has(repo), required: settings.required_reviewers,
        pending: onboarding.parseDetail(settings.onboarding_detail).reviewerProbe?.pending,
      });
    }
    const probe = {
      pr: `https://github.com/${retryProbeRepo}/pull/7`, since: probeStartedAt.toISOString(), headSha: setupCommit, pending: ["bugbot", "kody"],
    } satisfies NonNullable<OnboardingDetail["reviewerProbe"]>;
    await insert(retryProbeRepo, "needs_input", { reviewerProbe: probe });
    await db.update(repoSettings).set({ required_reviewers: ["retired-bot", "bugbot"] }).where(eq(repoSettings.repo, retryProbeRepo));
    const before = await row(retryProbeRepo);
    runner.onboardingRuntime.now = () => new Date(Date.parse(probe.since) + config.factory.noCiGraceMinutes * 60_000);
    const malformed = await runner.advanceOnboarding({ only: [retryProbeRepo] });
    assert.deepEqual([await row(retryProbeRepo), retryPullReads, retryCheckReads], [before, 1, 0],
      "a malformed HTTP 200 pull does not consume the persisted probe or change reviewer settings");
    assert.match(JSON.stringify(malformed.advanced ?? []), /invalid pull request response/i, "the tick reports an acquisition error");
    await runner.advanceOnboarding({ only: [retryProbeRepo] });
    await checkProbe(retryProbeRepo, ["retired-bot", "kody"]);
    assert.deepEqual([retryPullReads, retryCheckReads], [2, 1], "the next tick retries the pull and settles the original probe");
  } finally {
    runner.onboardingRuntime.now = realNow;
    runner.onboardingRuntime.reviewersRan = readReviewers;
    await setupApi.close();
  }

  const requestRaces = [];
  const requestTime = new Date();
  const requestIdOf = ({ onboarding_detail: value }: RepoRow) =>
    value && "requestId" in value && typeof value.requestId === "string" ? value.requestId : undefined;
  for (const scenario of ["initial-read", "retry-claim", "retry-watch"]) {
    const repo = `${NS}/same-millisecond-${scenario}`;
    if (scenario === "initial-read") {
      await actions.writeNewRepository(db, repo, OWNER, requestTime);
    } else {
      await insert(repo, "failed");
      await actions.writeRepoRequest(db, "onboard_repo", repo, requestTime);
    }
    const first = await row(repo);
    let replacement: RepoRow | undefined;
    if (scenario === "initial-read") committed[repo] = JSON.stringify(oldRecipe);
    if (scenario === "retry-watch") runner.onboardingRuntime.committedRecipe = async (name) => name === repo
      ? { kind: "symlink", commit: fixtureCommit, sha: "setup-link", target: "setup.json", resolvedSha: "old-recipe", paths: ["setup.json"], text: JSON.stringify(oldRecipe) }
      : readCommitted(name);
    try {
      await pauseAtTransaction("before", () => runner.onboardRepo(repo), async () => {
        await actions.writeRepoRequest(db, "onboard_repo", repo, requestTime);
        replacement = await row(repo);
        runner.onboardingRuntime.committedRecipe = readCommitted;
        committed[repo] = JSON.stringify(newRecipe);
      });
    } finally {
      runner.onboardingRuntime.committedRecipe = readCommitted;
    }
    assert.ok(replacement);
    const settled = await row(repo);
    const oldLease = (await leases()).some(([, , holder]) => holder === repo);
    if (settled.onboarding_detail?.run?.kind === "agent") await completeAgent(repo, { failed: "obsolete setup" });
    const next = await runner.onboardRepo(repo);
    requestRaces.push({
      scenario, sameTime: first.onboarding_started_at?.getTime() === replacement.onboarding_started_at?.getTime(),
      distinctIds: Boolean(requestIdOf(first) && requestIdOf(replacement) && requestIdOf(first) !== requestIdOf(replacement)),
      untouched: isDeepStrictEqual(settled, replacement), oldLease,
      nextRecipe: "recipe" in next ? next.recipe : undefined, setup: (await detail(repo)).recipe?.setup,
    });
  }

  const legacyWatch = `${NS}/legacy-request-watch`;
  await insert(legacyWatch, "needs_input", {
    recipe: oldRecipe, recipeSource: "committed",
    mainObservation: { accepted: { id: "f759e24e-a61b-4ea7-945e-8908e66aba8c", entry: { kind: "file", sha: "legacy-setup" } } },
    mainWatch: { generation: requestTime.getTime(), paths: ["setup.json"] },
  });
  await db.update(repoSettings).set({ onboarding_started_at: requestTime }).where(eq(repoSettings.repo, legacyWatch));
  committed[legacyWatch] = JSON.stringify(newRecipe);
  await runner.repoPushed({ repo: legacyWatch, files: ["setup.json"] });
  const watchedLegacy = await detail(legacyWatch);

  assert.deepEqual({ setupDecisions, requestRaces, legacyWatch: [watchedLegacy.recipe?.setup, watchedLegacy.mainWatch] }, {
    setupDecisions: setupSources.map((source) => ({
      source, pullRead: true, checksRead: source === "setup" || source === "legacy-setup",
      required: ["retired-bot", source === "setup" ? "kody" : "bugbot"], pending: undefined,
    })),
    requestRaces: ["initial-read", "retry-claim", "retry-watch"].map((scenario) => ({
      scenario, sameTime: true, distinctIds: true, untouched: true, oldLease: false, nextRecipe: "committed", setup: newRecipe.setup,
    })),
    legacyWatch: [newRecipe.setup, undefined],
  }, "only the setup head changes reviewer settings, and only the current request can publish a main read or claim a slot");

  {
    const checkout = mkdtempSync(join(tmpdir(), "onb-setup-head-"));
    const answer = fake.answer;
    try {
      pinGitOk("init", "-q", "-b", "main", checkout);
      pinGitOk("-C", checkout, "-c", "user.name=recipe fixture", "-c", "user.email=recipe-fixture@example.invalid", "commit", "--allow-empty", "-qm", "setup fixture");
      const head = pinGitOk("-C", checkout, "rev-parse", "HEAD");
      pinGitOk("-C", checkout, "update-ref", setupRef, head);
      for (const { name, attempts } of [
        { name: "recovers", attempts: 2 }, { name: "unavailable", attempts: 2 }, { name: "gone", attempts: 1 },
        { name: "superseded", attempts: 2 }, { name: "missing", attempts: 1 }, { name: "descendant", attempts: 1 },
      ]) {
        if (name === "missing") pinGitOk("-C", checkout, "update-ref", "-d", setupRef);
        if (name === "descendant") pinGitOk("-C", checkout, "update-ref", `${setupRef}/child`, head);
        const repo = `${NS}/setup-head-${name}`;
        const prUrl = `https://github.com/${repo}/pull/7`;
        const at = new Date();
        const required = ["retired-bot", "bugbot"];
        await actions.writeNewRepository(db, repo, OWNER, at);
        assert.deepEqual(await runner.onboardRepo(repo), { repo, agent: "thread-onb" });
        await db.update(repoSettings).set({ required_reviewers: required }).where(eq(repoSettings.repo, repo));
        const before = await detail(repo);
        const box = sandboxOf(before.run?.sandboxId);
        let reads = 0;
        fake.answer = async (sandbox, argv) => {
          if (sandbox !== box || argv[0] !== "git" || argv[2] !== REPO_DIR) return answer(sandbox, argv);
          reads++;
          if (name === "gone") throw Object.assign(new Error("sandbox not found"), { name: "ClientError", code: 5 });
          if (name === "unavailable") throw Object.assign(new Error("sandbox exec unavailable"), { name: "ClientError", code: 14 });
          if (reads === 1 && (name === "recovers" || name === "superseded")) {
            throw Object.assign(new Error("sandbox exec deadline exceeded"), { name: "ClientError", code: 4 });
          }
          if (name === "superseded") await actions.writeRepoRequest(db, "onboard_repo", repo, at);
          return pinGit("-C", checkout, ...argv.slice(3));
        };
        await completeAgent(repo, { prUrl });
        const saved = await row(repo);
        const finished = onboarding.parseDetail(saved.onboarding_detail);
        const replaced = name === "superseded";
        if (name === "recovers") {
          assert.deepEqual([finished.reviewerProbe?.pr, finished.reviewerProbe?.headSha, finished.reviewerProbe?.pending], [prUrl, head, ["bugbot", "kody"]], "a retry records the verified setup head");
        } else {
          assert.equal(finished.reviewerProbe, undefined, `no unverified or superseded probe for ${name}`);
        }
        assert.deepEqual([saved.onboarding_state, finished.recipePr, finished.run], [replaced ? "analyzing" : "needs_input", replaced ? undefined : prUrl, undefined], name);
        assert.equal(finished.requestId === before.requestId, !replaced, name);
        assert.equal(saved.onboarding_started_at?.getTime(), at.getTime(), name);
        assert.equal(reads, attempts, `bounded SHA reads for ${name}`);
        await runner.advanceOnboarding({ only: [repo] });
        assert.deepEqual((await row(repo)).required_reviewers, name === "recovers" ? [...required, "kody"] : required, name);
        assert.equal(fake.ops.filter((op) => op === `${box.sandboxId}: terminated`).length, 1, name);
        assert.deepEqual(await leases(), [], name);
      }
    } finally {
      fake.answer = answer;
      rmSync(checkout, { recursive: true, force: true });
    }
  }

  // Launch: a ready repo starts from its warm image, refreshed instead of cloned; outdated falls back; not onboarded waits.
  const launchImage = { ...warmImage, id: "im-warm-launch" };
  fake.images.set("im-warm-launch", new Map());
  fake.images.set("im-base", new Map());
  await insert(LAUNCH, "ready", { recipe, recipeSource: "committed", image: launchImage, secretsSet: ["API_KEY"] });
  await db.insert(jobs).values(jobIds.slice(0, 3).map((id, i) => linearJob(id, `ONB${i}-${stamp % 100000}`, { repo: LAUNCH })));
  const slot = { id: TEST_MACHINE_ID, repos: [LAUNCH], maxInFlight: 1000 };
  sandboxRuntime.slots = () => [slotA, slotB];
  config.factory.sandbox.maxParallel = 100;
  const entry = (i: number) => ({ key: `ONB${i}-${stamp % 100000}`, sandbox_id: null, attempt: 1, source: "linear" as const, repo: LAUNCH, branch: `factory/ONB${i}`, threadTitle: "t", message: "Work it", harness: { provider: "codex", model: "gpt-6-astra" }, ticket: null });
  fake.answer = (_sandbox, argv) => (argv.slice(0, 3).join(" ") === "t3 thread start" ? { stdout: '{"threadId":"thread-warm"}' } : argv[0] === "claude" ? { stdout: "[]" } : {});
  const registryNow = async () => db.select().from(repoSettings).where(eq(repoSettings.repo, LAUNCH));
  const [warmLaunch] = await launchInSandboxes([entry(0)], slot, async () => {}, await registryNow());
  assert.equal(warmLaunch!.threadId, "thread-warm", JSON.stringify(warmLaunch));
  const [warmJob] = await db.select().from(jobs).where(eq(jobs.id, jobId("linear", jobIds[0]!)));
  const warmBox = sandboxOf(warmJob!.sandbox_id!);
  assert.equal(warmBox.spec!.imageId, "im-warm-launch", "the job starts from the warm image");
  assert.deepEqual(warmBox.spec!.namedSecrets, [onboarding.modalSecretName(LAUNCH)], "with the repo's secret");
  const argvs = warmBox.execs.map((e) => e.argv.join(" "));
  assert.ok(!argvs.some((a) => a.startsWith("git clone")), "nothing is cloned");
  assert.ok(argvs.includes(`git -C ${REPO_DIR} checkout --quiet -B main origin/main`), "the checkout moves to origin/main");
  assert.ok(argvs.includes(`bash -c ${recipe.setup[0]}`), "and setup runs again");
  assert.match(warmBox.execs.find((e) => e.argv[2] === "start")!.input, /setup recipe is \.factory\/setup\.json/, "the thread is told about the recipe");
  assert.equal(warmBox.files.has(recipes.UNMERGED_RECIPE_PATH), false, "a recipe on main is read from the worktree");
  // A recipe only on the onboarding PR is not in the worktree, cut from main: the thread gets its commands, factory-verify a copy.
  const prDetail = { recipe, recipeSource: "agent" as const, recipePr: `https://github.com/${LAUNCH}/pull/3`, image: launchImage, secretsSet: ["API_KEY"] };
  await db.update(repoSettings).set({ onboarding_detail: prDetail }).where(eq(repoSettings.repo, LAUNCH));
  sandboxRuntime.image = () => ({ ...baseImage, builtAt: "2026-10-29T00:00:00.000Z" });
  await launchInSandboxes([entry(1)], slot, async () => {}, await registryNow());
  const [oldJob] = await db.select().from(jobs).where(eq(jobs.id, jobId("linear", jobIds[1]!)));
  const oldBox = sandboxOf(oldJob!.sandbox_id!);
  const prMessage = oldBox.execs.find((e) => e.argv[2] === "start")!.input;
  assert.doesNotMatch(prMessage, /setup recipe is \.factory\/setup\.json/, "the thread is not sent to a recipe its worktree lacks");
  assert.match(prMessage, /not on main yet \(it waits in https:\/\/github\.com\/.+\/pull\/3\)/);
  assert.ok(prMessage.includes(`    ${recipe.setup[0]}`) && prMessage.includes(`    test: ${recipe.checks!.test}`), "it gets the setup and check commands inline");
  assert.deepEqual(JSON.parse(oldBox.files.get(recipes.UNMERGED_RECIPE_PATH)!), recipe, "and factory-verify gets the recipe in the sandbox");
  assert.equal(oldBox.spec!.imageId, "im-base", "an outdated warm image falls back to the base image");
  assert.ok(oldBox.execs.some((e) => e.argv[0] === "git" && e.argv[1] === "clone"), "which clones as before");
  assert.ok(events.some((e) => e.event === "sandbox:warm-image-outdated"));
  sandboxRuntime.image = () => baseImage;
  await db.update(repoSettings).set({ onboarding_state: "analyzing", onboarding_detail: {} }).where(eq(repoSettings.repo, LAUNCH));
  assert.deepEqual(await launchInSandboxes([entry(2)], slot, async () => {}, await registryNow()), [], "a repo still onboarding launches nothing on Modal");
  assert.equal((await db.select().from(jobs).where(eq(jobs.id, jobId("linear", jobIds[2]!))))[0]!.t3_thread_id, null);

  console.log("onboarding regressions passed");
} catch (error) {
  console.log = realLog;
  console.error = realError;
  console.error(error);
  process.exitCode = 1;
} finally {
  console.log = realLog;
  console.error = realError;
  await db.delete(jobs).where(inArray(jobs.id, jobIds.map((id) => jobId("linear", id))));
  await db.delete(intents).where(like(intents.detail, `${NS}/%`));
  await db.delete(repoSettings).where(like(repoSettings.repo, `${NS}/%`));
  await db.delete(codexSlotLeases).where(inArray(codexSlotLeases.slot, [slotA, slotB]));
  process.exit(process.exitCode ?? 0);
}
