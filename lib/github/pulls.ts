import { posix } from "node:path";
import { z } from "zod";
import type { ReviewComment } from "../inbox";
import { DEFAULT_NO_CI_GRACE_MS, type ChangedFile, type CheckState, type MergeMethod } from "../merge-decision";
import type { MainRecipeEntry } from "../onboarding";
import { REVIEWERS, type Reviewer, type ReviewerReport, type ReviewFinding, type ReviewRun, type Severity } from "../reviewers";
import { GITHUB_API, GitHubError, githubRequest, installationTokens, type RepoName, type TokenSource } from "./app";

export type PullState = "open" | "closed" | "merged";
export type Mergeable = "mergeable" | "conflicting" | "unknown";
export type PullRequest = { state: PullState; mergeable: Mergeable; headSha: string; title: string };
export type HeadPull = { state: PullState; headSha: string; mergedAt: Date | null; closedAt: Date | null };
export type BranchPull = { url: string; state: "open" | "merged" };
export type MergeResult =
  | { kind: "merged"; sha: string }
  | { kind: "not_mergeable"; message: string }
  | { kind: "head_moved"; message: string }
  | { kind: "forbidden"; message: string };
export type MergeOptions = { method?: MergeMethod; title?: string; message?: string };
/** What the factory's merge needs to know about the PR right before it merges. */
export type MergeCandidate = {
  state: PullState;
  headSha: string;
  baseRef: string;
  title: string;
  number: number;
  commits: number;
  mergeCommitSha: string | null;
  /** A GitHub App merged it; the factory's own merges are its App's. */
  mergedByBot: boolean;
};
export type RepoMerging = { method: MergeMethod; canPush: boolean };
export type CommentWrite = "created" | "updated" | "unchanged";

export class EmptyRepositoryError extends Error {
  constructor(repo: RepoName) {
    super(`${repo} has no commits`);
  }
}

type FileEntry = Extract<MainRecipeEntry, { kind: "file" }>;
type SymlinkEntry = Extract<MainRecipeEntry, { kind: "symlink" }>;
type FileEntryLookup = MainRecipeEntry | { kind: "missing-commit"; error: GitHubError };
type PinnedFile = { commit: string } & (
  | Exclude<MainRecipeEntry, FileEntry | SymlinkEntry>
  | (FileEntry & { text: string })
  | (SymlinkEntry & { text?: string })
);

const PULL_URL = /^https:\/\/github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)(?:[/?#].*)?$/;

export function parsePullUrl(url: string): { repo: RepoName; number: number } {
  const match = PULL_URL.exec(url);
  if (!match) throw new Error(`${url} is not a GitHub pull request URL`);
  return { repo: match[1] as RepoName, number: Number(match[2]) };
}

const pullSchema = z.object({
  state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(),
  closed_at: z.string().nullable(),
  head: z.object({ sha: z.string() }),
});

const namedPullHeadSchema = pullSchema.extend({
  head: pullSchema.shape.head.extend({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullable() }),
});
type ExpectedPullHead = { ref: string; sha?: string };
type ReviewerDetection = { ran: Reviewer[] } & (
  | { complete: true; limit?: never }
  | { complete: false; limit?: "runs" | "suites" }
);

const stateOf = (pull: z.infer<typeof pullSchema>): PullState => (pull.merged_at ? "merged" : pull.state);

/** GitHub answers `mergeable: null` while it computes mergeability in the background. */
const mergeableOf = (mergeable: boolean | null): Mergeable =>
  mergeable === null ? "unknown" : mergeable ? "mergeable" : "conflicting";

const messageOf = (json: unknown) => z.object({ message: z.string() }).safeParse(json).data?.message ?? "";

export type PullDetail = { state: PullState; mergeable: Mergeable; headSha: string; baseRef: string; defaultBranch: string };

const fileSchema = z.object({
  filename: z.string(),
  additions: z.number(),
  deletions: z.number(),
});
const repositoryEmptySchema = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({ repository: z.object({ isEmpty: z.boolean() }) }),
});
const shaSchema = z.object({ sha: z.string().regex(/^[a-f0-9]{40}$/) });
const gitCommitSchema = shaSchema.extend({ tree: shaSchema });
const gitTreeSchema = z.object({
  tree: z.array(shaSchema.extend({ path: z.string().min(1), mode: z.string(), size: z.int().nonnegative().nullish().catch(undefined) })),
  truncated: z.boolean(),
});
const gitModeSchema = z.enum(["100644", "100755", "040000", "120000", "160000"]);
const gitBlobSchema = z.object({ content: z.string(), encoding: z.literal("base64") });
const LINUX_SYMLINK_HOPS = 40;
const SYMLINK_TARGET_BYTES = 4 * 1024 - 1;
const SYMLINK_BASE64_CHARS = 4 * Math.ceil(SYMLINK_TARGET_BYTES / 3);
const symlinkTargetDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

const checkRunSchema = z.object({
  name: z.string(),
  status: z.string(),
  conclusion: z.string().nullable(),
  started_at: z.iso.datetime().nullable().optional(),
  app: z.object({ slug: z.string() }).nullable().optional(),
});
type CheckRun = z.infer<typeof checkRunSchema>;
const checkRunsSchema = z.object({ total_count: z.number(), check_runs: z.array(checkRunSchema) });
const pullBaseRepoSchema = z.object({ base: z.object({ repo: z.object({ id: z.int().positive() }) }) });
const reviewerCheckRunsSchema = checkRunsSchema.extend({
  total_count: z.int().nonnegative(),
  check_runs: z.array(checkRunSchema.extend({
    id: z.int().positive().nullable().catch(null),
    pull_requests: z.array(pullBaseRepoSchema.extend({ number: z.int().positive() })).optional(),
  })),
});
const checkSuiteCountSchema = z.object({
  total_count: z.int().nonnegative(),
  check_suites: z.array(z.object({ id: z.int().positive() })),
});
const combinedStatusSchema = z.object({ state: z.string(), total_count: z.number() });

const PASSING = new Set(["success", "neutral", "skipped"]);
/** Bugbot concludes neutral when it reviewed and posted findings, success when it found none. */
const BUGBOT_REVIEWED = new Set(["success", "neutral"]);
const isBugbot = (run: CheckRun) => /bugbot/i.test(run.name);

function bugbotRunOf(runs: readonly CheckRun[]): ReviewRun {
  if (runs.length === 0 || runs.some((run) => run.status !== "completed")) return { state: "pending", why: "Bugbot has no finished run on the head" };
  const failed = runs.find((run) => !BUGBOT_REVIEWED.has(run.conclusion ?? ""));
  return failed ? { state: "failed", why: failed.conclusion ?? "no conclusion" } : { state: "reviewed" };
}

const KODY_CHECK = "Kody Code Review";
const isKody = (run: CheckRun) => run.name === KODY_CHECK && run.app?.slug === "kody-ai";

/**
 * Only Kody's success is a whole review: neutral (completed with warnings) is a partial one, and
 * skipped is a head it did not review. Only the latest started run decides; tied runs must all pass.
 */
function latestKodyRuns(runs: readonly CheckRun[]): CheckRun[] {
  if (runs.length <= 1) return [...runs];
  const dated = runs.map((run) => ({ run, startedAt: run.started_at ? Date.parse(run.started_at) : NaN }));
  if (dated.some(({ startedAt }) => !Number.isFinite(startedAt))) return [];
  const newest = Math.max(...dated.map(({ startedAt }) => startedAt));
  return dated.filter(({ startedAt }) => startedAt === newest).map(({ run }) => run);
}

function kodyRunOf(runs: readonly CheckRun[]): ReviewRun {
  if (runs.length === 0) return { state: "pending", why: "Kody has no run on the head" };
  const latest = latestKodyRuns(runs);
  if (latest.length === 0) return { state: "pending", why: "Kody run order is unknown" };
  if (latest.some((run) => run.status !== "completed")) return { state: "pending", why: "Kody is still reviewing the head" };
  const failed = latest.find((run) => !PASSING.has(run.conclusion ?? ""));
  if (failed) return { state: "failed", why: failed.conclusion ?? "no conclusion" };
  if (latest.some((run) => run.conclusion === "neutral")) return { state: "pending", why: "Kody completed with warnings, a partial review" };
  if (latest.some((run) => run.conclusion === "skipped")) return { state: "skipped", why: "Kody skipped the head" };
  return { state: "reviewed" };
}

const RUNS: Record<Reviewer, { is: (run: CheckRun) => boolean; read: (runs: readonly CheckRun[]) => ReviewRun }> = {
  bugbot: { is: isBugbot, read: bugbotRunOf },
  kody: { is: isKody, read: kodyRunOf },
};

const isReviewRun = (run: CheckRun) => REVIEWERS.some((reviewer) => RUNS[reviewer].is(run));

const runState = (run: CheckRun): CheckState =>
  run.status !== "completed" ? "pending" : PASSING.has(run.conclusion ?? "") ? "success" : "failure";

const reviewRunsOf = (runs: readonly CheckRun[]) =>
  Object.fromEntries(REVIEWERS.map((reviewer) => [reviewer, RUNS[reviewer].read(runs.filter(RUNS[reviewer].is))])) as Record<Reviewer, ReviewRun>;

/**
 * What tells a commit nothing reported on from one whose CI has not started yet: when it was pushed,
 * the checks its base branch requires, and how long CI may take to show up.
 */
export type NoCiFacts = { pushedAt: number; now: number; graceMs: number; required: readonly string[] };

/**
 * Every check run and commit status on a commit, the review bots' runs aside: those come back as
 * each reviewer's run. A commit nothing reported on yet is pending: CI may not have started. It has
 * none once it is older than the grace period and its base branch requires no check but review
 * bots' runs that passed. One GitHub listed more checks for than it returned is pending.
 */
export function checkStateOf(
  runs: readonly CheckRun[],
  status: z.infer<typeof combinedStatusSchema>,
  complete = true,
  noCi?: NoCiFacts,
  kodyHistory?: { runs: readonly CheckRun[]; complete: boolean },
  requiredChecks: readonly string[] = noCi?.required ?? [],
): { checks: CheckState; reviewRuns: Record<Reviewer, ReviewRun> } {
  const states: CheckState[] = runs.filter((run) => !isReviewRun(run)).map(runState);
  if (status.total_count > 0) states.push(status.state === "success" ? "success" : status.state === "pending" ? "pending" : "failure");
  if (!complete) states.push("pending");
  const kodyRuns = kodyHistory?.runs ?? runs.filter(isKody);
  const kodyComplete = complete && (kodyHistory?.complete ?? true);
  const latestKody = latestKodyRuns(kodyRuns);
  const kodyStates: CheckState[] = kodyComplete && latestKody.length > 0 ? latestKody.map(runState) : ["pending"];
  const kodyCheck: CheckState = kodyStates.includes("failure") ? "failure" : kodyStates.includes("pending") ? "pending" : "success";
  const passed = (name: string) => {
    const named = runs.filter((run) => run.name === name);
    if (name === KODY_CHECK) return kodyCheck === "success";
    return named.length > 0 && named.every((run) => runState(run) === "success");
  };
  if (requiredChecks.includes(KODY_CHECK) && kodyCheck !== "success") states.push(kodyCheck);
  const unreported = states.length === 0 && noCi !== undefined && noCi.required.every(passed) && noCi.now - noCi.pushedAt >= noCi.graceMs;
  const checks: CheckState = states.includes("failure") ? "failure" : unreported ? "none" : states.length === 0 || states.includes("pending") ? "pending" : "success";
  const reviewRuns = reviewRunsOf(runs);
  reviewRuns.kody = kodyComplete ? kodyRunOf(kodyRuns) : { state: "pending", why: "The Kody check listing is incomplete" };
  return { checks, reviewRuns };
}

const onlyReviewBotsReported = (report: { runs: readonly CheckRun[]; status: { total_count: number }; complete: boolean }) =>
  report.complete && report.runs.every(isReviewRun) && report.status.total_count === 0;

const branchProtectionSchema = z.object({
  protection: z
    .object({ required_status_checks: z.object({ contexts: z.array(z.string()).default([]), checks: z.array(z.object({ context: z.string() })).default([]) }).nullable().optional() })
    .optional(),
});
const branchRulesSchema = z.array(
  z.object({ type: z.string(), parameters: z.object({ required_status_checks: z.array(z.object({ context: z.string() })).optional() }).optional() }),
);

/** The status checks a branch's protection and its rulesets require, from what the App may read. */
export function requiredChecksOf(protection: unknown, rules: unknown): string[] {
  const required = branchProtectionSchema.safeParse(protection).data?.protection?.required_status_checks;
  const fromRules = (branchRulesSchema.safeParse(rules).data ?? []).filter((r) => r.type === "required_status_checks").flatMap((r) => r.parameters?.required_status_checks ?? []);
  return [...new Set([...(required?.contexts ?? []), ...(required?.checks ?? []).map((c) => c.context), ...fromRules.map((c) => c.context)])];
}

/** How checkState tells a repo without CI from CI that has not started; `seenAt` is when the factory first saw the head. Without `baseRef` it never says none. */
export type CheckStateOptions = { baseRef?: string; seenAt?: number; graceMs?: number; now?: number };

const statusesSchema = combinedStatusSchema.extend({ statuses: z.array(z.object({ context: z.string(), state: z.string() })).default([]) });

/** The names of the failed check runs and commit statuses on a commit, the review bots' runs aside. */
export function failedChecksOf(runs: readonly CheckRun[], status: z.infer<typeof statusesSchema>): string[] {
  const failedRuns = runs.filter((run) => !isReviewRun(run) && run.status === "completed" && !PASSING.has(run.conclusion ?? "")).map((run) => run.name);
  const statuses = status.statuses.filter((s) => s.state === "failure" || s.state === "error").map((s) => s.context);
  return [...new Set([...failedRuns, ...statuses])];
}

const MERGE_METHOD_FLAGS = { squash: "allow_squash_merge", merge: "allow_merge_commit", rebase: "allow_rebase_merge" } as const;

/** Squash when the repo allows it, else the first method it allows; a repo that hides its flags gets squash. */
export function mergeMethodOf(repo: Partial<Record<(typeof MERGE_METHOD_FLAGS)[MergeMethod], boolean>>): MergeMethod {
  const allowed = (Object.keys(MERGE_METHOD_FLAGS) as MergeMethod[]).filter((m) => repo[MERGE_METHOD_FLAGS[m]] !== false);
  return allowed[0] ?? "squash";
}

const SEVERITY = /\*\*(High|Medium|Low) Severity\*\*/;
const BUGBOT_LOGIN = /^cursor(\[bot\])?$/;
const KODY_LOGIN = /^kody-ai(\[bot\])?$/;
/** Kody opens a finding with one line of badges: its own, the finding's category, then its severity. */
const KODY_CATEGORY = /!\[([^\]]+)\]\(https:\/\/img\.shields\.io\/badge\/(?!kody-|severity_level-)/;
const KODY_SEVERITY = new RegExp(
  String.raw`^!\[[^\]]*\]\(https://img\.shields\.io/badge/kody-[^\s)]+\)` +
  String.raw`(?:[ \t]+!\[[^\]]+\]\(https://img\.shields\.io/badge/(?!kody-|severity_level-)[^\s)]+\))?` +
  String.raw`[ \t]+!\[[^\]]*\]\(https://img\.shields\.io/badge/severity_level-(critical|high|medium|low)-[^\s)]+\)[ \t\r]*$`,
);
const TOO_MANY_THREADS = "レビューのスレッドが 100 件を超え、指摘を数えきれません";

const actorSchema = z.object({ __typename: z.string(), login: z.string(), databaseId: z.number().nullable().optional() }).nullable();

const threadsSchema = z.object({
  data: z.object({
    repository: z.object({
      pullRequest: z.object({
        reviewThreads: z.object({
          pageInfo: z.object({ hasNextPage: z.boolean() }),
          nodes: z.array(
            z.object({
              id: z.string(),
              isResolved: z.boolean(),
              isOutdated: z.boolean(),
              path: z.string(),
              line: z.number().nullable(),
              resolvedBy: z.object({ login: z.string(), databaseId: z.number().nullable() }).nullable(),
              comments: z.object({ nodes: z.array(z.object({ author: actorSchema, editor: actorSchema, lastEditedAt: z.iso.datetime().nullable(), body: z.string(), url: z.string() })) }),
            }),
          ),
        }),
      }),
    }),
  }),
});

type Thread = z.infer<typeof threadsSchema>["data"]["repository"]["pullRequest"]["reviewThreads"]["nodes"][number];

const isBugbotActor = (actor: z.infer<typeof actorSchema> | undefined) => actor?.__typename === "Bot" && BUGBOT_LOGIN.test(actor.login);
const isKodyActor = (actor: z.infer<typeof actorSchema> | undefined) => actor?.__typename === "Bot" && KODY_LOGIN.test(actor.login);

const whereOf = (thread: Thread) => ({ path: thread.path, line: thread.line, outdated: thread.isOutdated });

function bugbotFindingOf(thread: Thread): ReviewFinding | null {
  const first = thread.comments.nodes[0];
  if (!first || !isBugbotActor(first.author)) return null;
  const trusted = first.editor ? isBugbotActor(first.editor) : first.lastEditedAt === null;
  const severity = trusted ? (SEVERITY.exec(first.body)?.[1]?.toLowerCase() as Severity | undefined) ?? null : null;
  if (trusted && severity === null) return null;
  const resolvedByBot = first.author?.databaseId != null && first.author.databaseId === thread.resolvedBy?.databaseId;
  const resolved = thread.isResolved && ((severity !== null && severity !== "high") || resolvedByBot);
  return { id: thread.id, url: first.url, severity, category: null, open: !resolved, where: whereOf(thread) };
}

function kodyFindingOf(thread: Thread): ReviewFinding | null {
  const first = thread.comments.nodes[0];
  if (!first || !isKodyActor(first.author)) return null;
  const trusted = first.editor ? isKodyActor(first.editor) : first.lastEditedAt === null;
  const badges = trusted ? first.body.split("\n", 1)[0] : "";
  const resolvedByBot = first.author?.databaseId != null && first.author.databaseId === thread.resolvedBy?.databaseId;
  return {
    id: thread.id,
    url: first.url,
    severity: (KODY_SEVERITY.exec(badges)?.[1] as Severity | undefined) ?? null,
    category: KODY_CATEGORY.exec(badges)?.[1] ?? null,
    open: !(thread.isResolved && resolvedByBot),
    where: whereOf(thread),
  };
}

const FINDINGS: Record<Reviewer, (thread: Thread) => ReviewFinding | null> = { bugbot: bugbotFindingOf, kody: kodyFindingOf };

/**
 * Each reviewer's run on the head (from checkStateOf) with every finding it has on the PR. Past the
 * first 100 threads no reviewer's findings can be counted whole, so every report fails instead.
 */
export function reviewsOf(runs: Record<Reviewer, ReviewRun>, threadsJson: unknown, reviewers: readonly Reviewer[]): Partial<Record<Reviewer, ReviewerReport>> {
  const { pageInfo, nodes } = threadsSchema.parse(threadsJson).data.repository.pullRequest.reviewThreads;
  const reviews: Partial<Record<Reviewer, ReviewerReport>> = {};
  for (const reviewer of reviewers) {
    const findings = nodes.flatMap((thread) => FINDINGS[reviewer](thread) ?? []);
    reviews[reviewer] = pageInfo.hasNextPage ? { state: "failed", why: TOO_MANY_THREADS, findings } : { ...runs[reviewer], findings };
  }
  return reviews;
}

const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) { pageInfo { hasNextPage } nodes { id isResolved isOutdated path line resolvedBy { login databaseId } comments(first: 1) { nodes { author { __typename login ... on Bot { databaseId } } editor { __typename login } lastEditedAt body url } } } }
    }
  }
}`;

const FILE_PAGES = 30;
const CHECK_PAGES = 10;
const COMMIT_CHECK_SUITE_LIMIT = 1000;

export function pullsClient({ api, tokens }: { api: string; tokens: TokenSource }) {
  // A cached token GitHub stops accepting (revoked, or the installation changed) is dropped and
  // minted again once; a second 401 is a real failure.
  async function request(repo: RepoName, method: string, path: string, options?: Parameters<typeof githubRequest>[4]) {
    const token = await tokens.get(repo);
    try {
      return await githubRequest(api, token, method, path, options);
    } catch (error) {
      if (!(error instanceof GitHubError && error.status === 401)) throw error;
      tokens.evict(repo, token);
      return githubRequest(api, await tokens.get(repo), method, path, options);
    }
  }

  async function defaultBranchHead(repo: RepoName, { confirmEmpty = false } = {}): Promise<string> {
    const { json: metadata } = await request(repo, "GET", `/repos/${repo}`);
    const { default_branch: branch } = z.object({ default_branch: z.string().min(1) }).parse(metadata);
    const { json } = await request(repo, "GET", `/repos/${repo}/branches/${encodeURIComponent(branch)}`).catch(async (error: unknown) => {
      if (!confirmEmpty || !(error instanceof GitHubError && error.status === 404)) throw error;
      const [owner, name] = repo.split("/");
      const { json: result } = await request(repo, "POST", "/graphql", {
        body: {
          query: "query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { isEmpty } }",
          variables: { owner, name },
        },
      });
      if (repositoryEmptySchema.parse(result).data.repository.isEmpty) throw new EmptyRepositoryError(repo);
      throw error;
    });
    return z.object({ commit: shaSchema }).parse(json).commit.sha;
  }

  async function blobBytes(repo: RepoName, sha: string) {
    const { json } = await request(repo, "GET", `/repos/${repo}/git/blobs/${sha}`);
    return Buffer.from(gitBlobSchema.parse(json).content, "base64");
  }

  async function blobText(repo: RepoName, sha: string) {
    return (await blobBytes(repo, sha)).toString("utf8");
  }

  async function symlinkTarget(repo: RepoName, sha: string, size: number | null | undefined) {
    if (size != null && size > SYMLINK_TARGET_BYTES) return null;
    const { json } = await request(repo, "GET", `/repos/${repo}/git/blobs/${sha}`);
    const { content } = gitBlobSchema.parse(json);
    const encoded: string[] = [];
    for (const char of content) {
      if (!char.trim()) continue;
      if (encoded.length === SYMLINK_BASE64_CHARS) return null;
      encoded.push(char);
    }
    const bytes = Buffer.from(encoded.join(""), "base64");
    if (bytes.length > SYMLINK_TARGET_BYTES) return null;
    try {
      const target = symlinkTargetDecoder.decode(bytes);
      return target.includes("\0") ? null : target;
    } catch (error) {
      if (error instanceof TypeError) return null;
      throw error;
    }
  }

  async function fileEntryAt(repo: RepoName, path: string, commit: string): Promise<FileEntryLookup> {
    const commitPath = `/repos/${repo}/git/commits/${encodeURIComponent(commit)}`;
    const revision = await request(repo, "GET", commitPath, { allow: [404] });
    if (revision.status === 404) {
      const message = messageOf(revision.json);
      const error = new GitHubError(`GitHub GET ${commitPath} answered 404${message ? `: ${message}` : ""}`, 404);
      return { kind: "missing-commit", error };
    }
    const { sha, tree: root } = gitCommitSchema.parse(revision.json);
    if (sha !== commit) throw new Error(`GitHub returned commit ${sha} for ${commit} while reading ${path}`);
    const trees = new Map<string, z.infer<typeof gitTreeSchema>["tree"]>();
    async function treeAt(sha: string) {
      const cached = trees.get(sha);
      if (cached) return cached;
      const { json } = await request(repo, "GET", `/repos/${repo}/git/trees/${sha}`);
      const { tree, truncated } = gitTreeSchema.parse(json);
      if (truncated) throw new Error(`GitHub truncated tree ${sha} while reading ${path} at ${commit}`);
      trees.set(sha, tree);
      return tree;
    }

    let dir = { path: "", sha: root.sha };
    const parents: (typeof dir)[] = [];
    const targets = new Map<string, string>();
    const paths = new Set<string>();
    let parts: { part: string; origin: "request" | "link" }[] =
      path.split("/").map((part) => ({ part, origin: "request" }));
    let next = 0;
    let link: Required<Pick<SymlinkEntry, "sha" | "target" | "nestedLinkShas">> | undefined;
    const watch = (name: string) => {
      if (name && name !== path) paths.add(name);
    };
    function finish(entry: Exclude<MainRecipeEntry, SymlinkEntry>, dependency = ""): MainRecipeEntry {
      if (!link) return entry;
      watch(dependency);
      return {
        kind: "symlink", ...link, paths: [...paths],
        ...(entry.kind === "file" && { resolvedSha: entry.sha }),
      };
    }
    while (next < parts.length) {
      const { part, origin } = parts[next++];
      if (!part || part === ".") continue;
      if (part === "..") {
        const parent = parents.pop();
        if (!parent) return finish({ kind: "missing" });
        if (![path, ...paths].some((dependency) => dependency.startsWith(`${dir.path}/`))) watch(dir.path);
        dir = parent;
        continue;
      }
      const name = dir.path ? `${dir.path}/${part}` : part;
      const item = (await treeAt(dir.sha)).find((entry) => entry.path === part);
      const mode = item && gitModeSchema.parse(item.mode);
      if (item && mode === "120000") {
        watch(name);
        if (link?.nestedLinkShas.length === LINUX_SYMLINK_HOPS - 1) return finish({ kind: "missing" });
        const target = targets.get(item.sha) ?? await symlinkTarget(repo, item.sha, item.size);
        if (link) link.nestedLinkShas.push(item.sha);
        else link = { sha: item.sha, target, nestedLinkShas: [] };
        if (!target || posix.isAbsolute(target)) return finish({ kind: "missing" });
        targets.set(item.sha, target);
        const tail = parts.slice(next);
        parts = [...target.split("/").map((part): (typeof parts)[number] => ({ part, origin: "link" })), ...tail];
        next = 0;
        continue;
      }
      if (item && mode === "040000") {
        parents.push(dir);
        dir = { path: name, sha: item.sha };
        continue;
      }
      if (item && mode === "160000") return finish({ kind: "submodule", sha: item.sha }, name);
      if (item && next === parts.length) return finish({ kind: "file", sha: item.sha }, name);
      if (!item && link && origin === "request" && next === parts.length) {
        watch(dir.path);
        watch(name);
        return { kind: "missing", link: { ...link, paths: [...paths] } };
      }
      const rest = parts.slice(next);
      const backtrack = rest.findIndex(({ part }) => part === "..");
      const forward = backtrack === -1 ? rest : rest.slice(0, backtrack);
      const dependency = posix.normalize([name, ...forward.map(({ part }) => part)].join("/")).replace(/\/$/, "");
      if (link && backtrack === -1 && rest.at(-1)?.origin === "request") watch(posix.dirname(dependency));
      return finish({ kind: "missing" }, dependency);
    }
    return finish({ kind: "directory" }, dir.path);
  }

  /** Pages a commit list until it holds `total_count` items; `complete` is false when it never got there. */
  async function pages<T>(repo: RepoName, path: string, parse: (json: unknown) => { total: number; items: T[] }) {
    const items: T[] = [];
    let total = 0;
    let stableTotal = true;
    let exhausted = true;
    for (let page = 1; page <= CHECK_PAGES; page++) {
      const batch = parse((await request(repo, "GET", `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`)).json);
      if (page > 1 && batch.total !== total) stableTotal = false;
      total = batch.total;
      items.push(...batch.items);
      if (items.length >= total || batch.items.length === 0) {
        exhausted = false;
        break;
      }
    }
    return { items, total, complete: items.length >= total, stableTotal, limitReached: exhausted };
  }

  /** GitHub's GraphQL can answer an error with status 200 (an exceeded rate limit does), so its `errors` are thrown here rather than read as zero findings. */
  async function reviewThreads(url: string): Promise<unknown> {
    const { repo, number } = parsePullUrl(url);
    const [owner, name] = repo.split("/");
    const { json } = await request(repo, "POST", "/graphql", { body: { query: THREADS_QUERY, variables: { owner, name, number } } });
    const errors = z.object({ errors: z.array(z.object({ message: z.string() })) }).safeParse(json);
    if (errors.success) throw new Error(`GitHub GraphQL: ${errors.data.errors.map((e) => e.message).join("; ")}`);
    return json;
  }

  /** The commit a merged PR landed as, from its "merged" event; null when GitHub lists none. */
  async function mergedCommitOf(repo: RepoName, number: number): Promise<string | null> {
    const { json } = await request(repo, "GET", `/repos/${repo}/issues/${number}/events?per_page=100`);
    const events = z.array(z.object({ event: z.string(), commit_id: z.string().nullable().optional() })).parse(json);
    return events.findLast((e) => e.event === "merged")?.commit_id ?? null;
  }

  function commitCheckRuns<T extends CheckRun>(
    repo: RepoName, sha: string, schema: z.ZodType<{ total_count: number; check_runs: T[] }>,
    { filter }: { filter?: "all" } = {},
  ) {
    const path = `/repos/${repo}/commits/${sha}/check-runs`;
    return pages(repo, filter ? `${path}?filter=${filter}` : path, (json) => {
      const { total_count, check_runs } = schema.parse(json);
      return { total: total_count, items: check_runs };
    });
  }

  /** Every check run and commit status on a commit, all pages. */
  async function commitReport(repo: RepoName, sha: string) {
    let combined: z.infer<typeof statusesSchema> = { state: "pending", total_count: 0, statuses: [] };
    const [runs, statuses] = await Promise.all([
      commitCheckRuns(repo, sha, checkRunsSchema),
      pages(repo, `/repos/${repo}/commits/${sha}/status`, (json) => {
        combined = statusesSchema.parse(json);
        return { total: combined.total_count, items: combined.statuses };
      }),
    ]);
    return { runs: runs.items, status: { ...combined, statuses: statuses.items }, complete: runs.complete && statuses.complete };
  }

  async function commitCheckSuiteCount(repo: RepoName, sha: string) {
    const summary = await request(repo, "GET", `/repos/${repo}/commits/${sha}/check-suites?per_page=1`).then(
      ({ json }) => checkSuiteCountSchema.safeParse(json).data,
      () => undefined,
    );
    return summary && summary.check_suites.length === Math.min(summary.total_count, 1) ? summary.total_count : undefined;
  }

  async function reviewersRan(url: string): Promise<ReviewerDetection>;
  async function reviewersRan(url: string, expectedHead: ExpectedPullHead): Promise<ReviewerDetection | undefined>;
  async function reviewersRan(url: string, expectedHead?: ExpectedPullHead): Promise<ReviewerDetection | undefined> {
    const { repo, number } = parsePullUrl(url);
    const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
    let sha;
    if (expectedHead) {
      const pull = namedPullHeadSchema.safeParse(json);
      if (!pull.success) throw new Error(`GitHub returned an invalid pull request response for ${repo}#${number}`, { cause: pull.error });
      const { head } = pull.data;
      if (head.ref !== expectedHead.ref || head.repo?.full_name.toLowerCase() !== repo.toLowerCase() ||
        (expectedHead.sha !== undefined && head.sha !== expectedHead.sha)) return undefined;
      sha = head.sha;
    } else {
      sha = pullSchema.parse(json).head.sha;
    }
    const { items: runs, total, stableTotal, limitReached } = await commitCheckRuns(repo, sha, reviewerCheckRunsSchema, { filter: "all" });
    const baseRepoId = runs.some((run) => run.pull_requests?.length) ? pullBaseRepoSchema.parse(json).base.repo.id : undefined;
    const pullRuns = runs.filter(({ pull_requests }) =>
      !pull_requests?.length || pull_requests.some((pull) => pull.number === number && pull.base.repo.id === baseRepoId),
    );
    const ran = REVIEWERS.filter((reviewer) => pullRuns.some(RUNS[reviewer].is));
    if (limitReached) return { ran, complete: false, limit: "runs" };
    if (!stableTotal || runs.length !== total) return { ran, complete: false };
    const runIds = new Set(runs.map(({ id }) => id));
    const suiteCount = !runIds.has(null) && runIds.size === runs.length ? await commitCheckSuiteCount(repo, sha) : undefined;
    if (suiteCount !== undefined && suiteCount > COMMIT_CHECK_SUITE_LIMIT) return { ran, complete: false, limit: "suites" };
    return suiteCount !== undefined && (suiteCount > 0 || runs.length === 0) ? { ran, complete: true } : { ran, complete: false };
  }

  /** The checks the base branch requires, or null when protection or rulesets cannot be read. */
  async function requiredStatusChecks(repo: RepoName, baseRef: string) {
    const branch = encodeURIComponent(baseRef);
    const [protection, rules] = await Promise.all([
      request(repo, "GET", `/repos/${repo}/branches/${branch}`, { allow: [403, 404] }),
      request(repo, "GET", `/repos/${repo}/rules/branches/${branch}`, { allow: [403, 404] }),
    ]);
    return protection.status === 200 && rules.status === 200 ? requiredChecksOf(protection.json, rules.json) : null;
  }

  /** When the commit was made, or when the factory first saw it if that is later, since a pushed commit can be older than its push. */
  async function pushedAt(repo: RepoName, sha: string, seenAt: number | undefined) {
    const { json } = await request(repo, "GET", `/repos/${repo}/git/commits/${sha}`);
    const committed = Date.parse(z.object({ committer: z.object({ date: z.string() }) }).parse(json).committer.date);
    return Math.max(committed, seenAt ?? 0);
  }

  /**
   * Creates or edits the one comment on the PR that starts with `prefix`, so a decision is never posted
   * twice. Ours is authored by the authenticated App and starts with the generated identifier:
   * other authors and quoted markers are left alone. Past the pages it reads it can't tell, so it throws.
   */
  async function upsertComment(url: string, prefix: string, body: string): Promise<CommentWrite> {
    const { repo, number } = parsePullUrl(url);
    const commentSchema = z.array(
      z.object({ id: z.number(), node_id: z.string(), body: z.string().nullable().optional(), user: z.object({ type: z.string() }).nullable().optional() }),
    );
    for (let page = 1; page <= FILE_PAGES; page++) {
      const { json } = await request(repo, "GET", `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`);
      const batch = commentSchema.parse(json);
      const candidates = batch.filter((c) => c.user?.type === "Bot" && (c.body === prefix || c.body?.startsWith(`${prefix}\n`)));
      let ours: (typeof batch)[number] | undefined;
      if (candidates.length > 0) {
        const { json } = await request(repo, "POST", "/graphql", {
          body: {
            query: "query($ids: [ID!]!) { nodes(ids: $ids) { ... on IssueComment { id viewerDidAuthor } } }",
            variables: { ids: candidates.map((c) => c.node_id) },
          },
        });
        const { data } = z.object({
          errors: z.array(z.unknown()).max(0).optional(),
          data: z.object({ nodes: z.array(z.object({ id: z.string(), viewerDidAuthor: z.boolean() })) }),
        }).parse(json);
        const authors = new Map(data.nodes.map((node) => [node.id, node.viewerDidAuthor]));
        if (candidates.some((c) => !authors.has(c.node_id))) throw new Error("GitHub did not identify the comment authors");
        ours = candidates.find((c) => authors.get(c.node_id));
      }
      if (ours) {
        if (ours.body === body) return "unchanged";
        await request(repo, "PATCH", `/repos/${repo}/issues/comments/${ours.id}`, { body: { body } });
        return "updated";
      }
      if (batch.length < 100) {
        await request(repo, "POST", `/repos/${repo}/issues/${number}/comments`, { body: { body } });
        return "created";
      }
    }
    throw new Error(`GitHub: ${url} has more than ${FILE_PAGES * 100} comments, so ours may be among the unread ones`);
  }

  return {
    async pullRequest(url: string): Promise<PullRequest> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
      const pull = pullSchema.extend({ mergeable: z.boolean().nullable(), title: z.string() }).parse(json);
      return { state: stateOf(pull), mergeable: mergeableOf(pull.mergeable), headSha: pull.head.sha, title: pull.title };
    },

    async pullsForHead(repo: RepoName, branch: string): Promise<HeadPull[]> {
      const query = new URLSearchParams({ head: `${repo.split("/")[0]}:${branch}`, state: "all", per_page: "100" });
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls?${query}`);
      return z
        .array(pullSchema)
        .parse(json)
        .map((pull) => ({
          state: stateOf(pull),
          headSha: pull.head.sha,
          mergedAt: pull.merged_at ? new Date(pull.merged_at) : null,
          closedAt: pull.closed_at ? new Date(pull.closed_at) : null,
        }));
    },

    /** The branch's open PR, else its latest merged one; null when it has neither. */
    async pullRequestForBranch(repo: RepoName, branch: string): Promise<BranchPull | null> {
      const query = new URLSearchParams({ head: `${repo.split("/")[0]}:${branch}`, state: "all", per_page: "100" });
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls?${query}`);
      const pulls = z
        .array(pullSchema.extend({ html_url: z.string() }))
        .parse(json)
        .map((pull) => ({ url: pull.html_url, state: stateOf(pull), mergedAt: pull.merged_at ?? "" }));
      const open = pulls.find((p) => p.state === "open");
      if (open) return { url: open.url, state: "open" };
      const merged = pulls.filter((p) => p.state === "merged").sort((a, b) => b.mergedAt.localeCompare(a.mergedAt))[0];
      return merged ? { url: merged.url, state: "merged" } : null;
    },

    async pullDetail(url: string): Promise<PullDetail> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
      const pull = pullSchema
        .extend({ mergeable: z.boolean().nullable(), base: z.object({ ref: z.string(), repo: z.object({ default_branch: z.string() }) }) })
        .parse(json);
      return {
        state: stateOf(pull),
        mergeable: mergeableOf(pull.mergeable),
        headSha: pull.head.sha,
        baseRef: pull.base.ref,
        defaultBranch: pull.base.repo.default_branch,
      };
    },

    /** A file's text at a branch or commit, or null when it has none there. */
    async fileAt(repo: RepoName, path: string, ref: string): Promise<string | null> {
      const { status, json } = await request(repo, "GET", `/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, { allow: [404] });
      if (status === 404) return null;
      return Buffer.from(z.object({ content: z.string() }).parse(json).content, "base64").toString("utf8");
    },

    defaultBranchHead,

    fileEntryAt,

    async defaultBranchFile(repo: RepoName, path: string): Promise<PinnedFile> {
      const commit = await defaultBranchHead(repo, { confirmEmpty: true });
      const entry = await fileEntryAt(repo, path, commit);
      if (entry.kind === "missing-commit") throw entry.error;
      if (entry.kind === "file") return { ...entry, commit, text: await blobText(repo, entry.sha) };
      if (entry.kind === "symlink" && entry.resolvedSha) return { ...entry, commit, text: await blobText(repo, entry.resolvedSha) };
      return { ...entry, commit };
    },

    async pullFiles(url: string): Promise<ChangedFile[]> {
      const { repo, number } = parsePullUrl(url);
      const files: ChangedFile[] = [];
      for (let page = 1; page <= FILE_PAGES; page++) {
        const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
        const batch = z.array(fileSchema).parse(json);
        files.push(
          ...batch.map((f) => ({ path: f.filename, additions: f.additions, deletions: f.deletions })),
        );
        if (batch.length < 100) break;
      }
      return files;
    },

    async checkState(repo: RepoName, sha: string, { baseRef, seenAt, graceMs = DEFAULT_NO_CI_GRACE_MS, now = Date.now() }: CheckStateOptions = {}) {
      const report = await commitReport(repo, sha);
      const kodyHistory = report.runs.some(isKody)
        ? await pages(repo, `/repos/${repo}/commits/${sha}/check-runs?check_name=${encodeURIComponent(KODY_CHECK)}&filter=all`, (json) => {
            const { total_count, check_runs } = checkRunsSchema.parse(json);
            return { total: total_count, items: check_runs };
          }).then(
            ({ items, complete }) => ({ runs: items.filter(isKody), complete: complete && items.some(isKody) }),
            () => ({ runs: [], complete: false }),
          )
        : undefined;
      // Without the base branch its required checks are unknown, so an empty report stays pending.
      if (!baseRef) return checkStateOf(report.runs, report.status, report.complete, undefined, kodyHistory);
      const required = await requiredStatusChecks(repo, baseRef);
      if (required === null) {
        const state = checkStateOf(report.runs, report.status, report.complete, undefined, kodyHistory);
        return { ...state, checks: state.checks === "failure" ? "failure" as const : "pending" as const };
      }
      if (!onlyReviewBotsReported(report)) return checkStateOf(report.runs, report.status, report.complete, undefined, kodyHistory, required);
      const pushed = await pushedAt(repo, sha, seenAt);
      return checkStateOf(report.runs, report.status, report.complete, { pushedAt: pushed, now, graceMs, required }, kodyHistory);
    },

    reviewersRan,

    /**
     * The reports of `reviewers` on a head whose review runs are `runs` (from checkState). Read the
     * runs first: a reviewer posts findings while its run is still going.
     */
    async readReviews(url: string, runs: Record<Reviewer, ReviewRun>, reviewers: readonly Reviewer[]): Promise<Partial<Record<Reviewer, ReviewerReport>>> {
      if (reviewers.length === 0) return {};
      return reviewsOf(runs, await reviewThreads(url), reviewers);
    },

    /**
     * Asks Kody to review a head it skipped. One comment per head, so asking again changes nothing:
     * Kody also takes an edited comment as a new command.
     */
    async startKodyReview(url: string, headSha: string): Promise<CommentWrite> {
      const marker = `<!-- marshal-factory:kody-start-review ${headSha} -->`;
      const body = `@kody start-review\n\n${marker}`;
      return upsertComment(url, body, body);
    },

    /** `sha` pins the head, so a push since the decision makes GitHub refuse the merge. */
    async mergePull(url: string, headSha: string, { method = "squash", title, message }: MergeOptions = {}): Promise<MergeResult> {
      const { repo, number } = parsePullUrl(url);
      const { status, json } = await request(repo, "PUT", `/repos/${repo}/pulls/${number}/merge`, {
        body: { merge_method: method, sha: headSha, ...(title && { commit_title: title }), ...(message && { commit_message: message }) },
        allow: [403, 404, 405, 409],
      });
      if (status === 403 || status === 404) return { kind: "forbidden", message: messageOf(json) || `GitHub answered ${status}` };
      if (status === 405) return { kind: "not_mergeable", message: messageOf(json) };
      if (status === 409) return { kind: "head_moved", message: messageOf(json) };
      return { kind: "merged", sha: z.object({ sha: z.string() }).parse(json).sha };
    },

    async mergeCandidate(url: string): Promise<MergeCandidate> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}`);
      const pull = pullSchema
        .extend({
          base: z.object({ ref: z.string() }),
          title: z.string(),
          commits: z.number().int(),
          // API version 2026-03-10 dropped it; a merged PR's "merged" event still carries the commit.
          merge_commit_sha: z.string().nullish(),
          merged_by: z.object({ login: z.string(), type: z.string() }).nullable().optional(),
        })
        .parse(json);
      const state = stateOf(pull);
      return {
        state,
        headSha: pull.head.sha,
        baseRef: pull.base.ref,
        title: pull.title,
        number,
        commits: Math.max(1, pull.commits),
        mergeCommitSha: state === "merged" ? (pull.merge_commit_sha ?? (await mergedCommitOf(repo, number))) : null,
        mergedByBot: pull.merged_by?.type === "Bot",
      };
    },

    /** The merge method to use, and whether the token may push at all, a cheap probe before a merge. */
    async repoMerging(repo: RepoName): Promise<RepoMerging> {
      const { json } = await request(repo, "GET", `/repos/${repo}`);
      const flags = z
        .object({
          allow_squash_merge: z.boolean().optional(),
          allow_merge_commit: z.boolean().optional(),
          allow_rebase_merge: z.boolean().optional(),
          permissions: z.object({ push: z.boolean().optional(), pull: z.boolean().optional() }).optional(),
        })
        .parse(json);
      // GitHub can answer an installation token's read with every permission false, pull included,
      // though the token just read the repo: such an object says nothing about the token, whose
      // contents grant is what a merge needs. A merge it cannot make is refused, and handed over, then.
      const describesToken = flags.permissions?.pull !== false;
      return { method: mergeMethodOf(flags), canPush: !describesToken || flags.permissions?.push !== false };
    },

    /** The commit's checks with the names of those that failed, the review bots' runs aside. */
    async commitChecks(repo: RepoName, sha: string): Promise<{ checks: CheckState; failed: string[] }> {
      const { runs, status, complete } = await commitReport(repo, sha);
      return { checks: checkStateOf(runs, status, complete).checks, failed: failedChecksOf(runs, status) };
    },

    upsertComment,

    /** Closes the PR unmerged; closing one already closed changes nothing. */
    async closePull(url: string): Promise<void> {
      const { repo, number } = parsePullUrl(url);
      await request(repo, "PATCH", `/repos/${repo}/pulls/${number}`, { body: { state: "closed" } });
    },

    /** The inline comments of one review, in the order GitHub lists them. */
    async reviewComments(url: string, reviewId: number): Promise<ReviewComment[]> {
      const { repo, number } = parsePullUrl(url);
      const { json } = await request(repo, "GET", `/repos/${repo}/pulls/${number}/reviews/${reviewId}/comments?per_page=100`);
      return z
        .array(z.object({ path: z.string(), line: z.number().nullable().optional(), original_line: z.number().nullable().optional(), body: z.string() }))
        .parse(json)
        .map((c) => ({ path: c.path, line: c.line ?? c.original_line ?? null, body: c.body }));
    },

    /** Opens a PR, or returns the open one GitHub already has for the branch. */
    async createPull(repo: RepoName, pull: { title: string; head: string; base: string; body: string }): Promise<{ url: string }> {
      const { status, json } = await request(repo, "POST", `/repos/${repo}/pulls`, { body: pull, allow: [422] });
      if (status !== 422) return { url: z.object({ html_url: z.string() }).parse(json).html_url };
      const query = new URLSearchParams({ head: `${repo.split("/")[0]}:${pull.head}`, state: "open" });
      const existing = z.array(z.object({ html_url: z.string() })).parse((await request(repo, "GET", `/repos/${repo}/pulls?${query}`)).json)[0];
      if (!existing) throw new GitHubError(`GitHub POST /repos/${repo}/pulls answered 422: ${messageOf(json)}`, 422);
      return { url: existing.html_url };
    },
  };
}

export type PullsClient = ReturnType<typeof pullsClient>;

export const github: PullsClient = pullsClient({ api: GITHUB_API, tokens: installationTokens });
