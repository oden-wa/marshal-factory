import "./test-guard";
import assert from "node:assert/strict";
import { eq, inArray, like } from "drizzle-orm";
import type { MergeAssessment } from "../lib/assessment";
import type { DecisionInput, PrFacts } from "../lib/merge-decision";
import { undismissable, type Reviewer, type ReviewerReport, type ReviewFinding, type ReviewRun } from "../lib/reviewers";

const OWNER = "owner@example.com";
process.env.FACTORY_OWNER_EMAILS = OWNER;

const { db } = await import("../db/client");
const { auditLog, events, jobEvidence, jobs, repoSettings, runs } = await import("../db/schema");
const { linearJob, usageRun } = await import("./fixtures");
const { jobId } = await import("../lib/sources/shapes");
const { SOURCES } = await import("../lib/sources");
const { TEST_MACHINE_ID } = await import("../lib/config");
const { eventSchema, stageReportSchema } = await import("../lib/events");
const { ingest } = await import("../lib/ingest");
const { hosts } = await import("../lib/host");
const { github, reviewsOf, checkStateOf, pullsClient } = await import("../lib/github/pulls");
const { parseAssessment } = await import("../lib/assessment");
const { decideMerge, DEFAULT_POLICY, mergeDecisionSchema, noCiReason, reviewSummary } = await import("../lib/merge-decision");
const { globToRegExp } = await import("../lib/globs");
const { readRepoSettings, resolvePolicy, writeRepoAutonomy } = await import("../lib/settings");
const { decideMerges, RECHECK_MS } = await import("../runner/merge-decision");
const { serve } = await import("./serve");

const assessment = (over: Partial<MergeAssessment> = {}): MergeAssessment => ({
  recommendation: "merge",
  interpretation: "Sort the list by name.",
  assumptions: ["Case-insensitive, like the search box."],
  confidence: { confident: true },
  ...over,
});
const unsure = (reason: string) => assessment({ recommendation: "handover", confidence: { confident: false, reason } });
const ok = (note = "fine") => ({ ok: true, note });
/** The six-check shape agents reported before confidence replaced it. */
const legacy = (over: Record<string, unknown> = {}) => ({
  recommendation: "merge",
  interpretation: "Sort the list by name.",
  assumptions: ["Case-insensitive, like the search box."],
  checks: { interpretation: ok(), proven: ok(), contained: ok(), reversible: ok(), noTasteCalls: ok(), noSurprises: ok() },
  ...over,
});

// --- report_stage schema
const prReport = { stage: "pr", summary: "Opened", prUrl: "https://github.com/o/r/pull/1" };
const accept = (input: unknown, why: string) => assert.ok(stageReportSchema.safeParse(input).success, why);
const reject = (input: unknown, why: string) => assert.ok(!stageReportSchema.safeParse(input).success, why);
accept({ ...prReport, assessment: assessment() }, "pr takes an assessment");
accept(prReport, "the assessment is optional");
accept({ ...prReport, assessment: unsure("I guessed the empty state from the issue's screenshot.") }, "a handover that says why");
accept({ ...prReport, assessment: assessment({ notes: "Adds the requested exports to index.ts." }) }, "free-text notes");
reject({ stage: "verifying", summary: "x", assessment: assessment() }, "only pr takes an assessment");
reject({ ...prReport, assessment: { ...assessment(), recommendation: "ship" } }, "an unknown recommendation");
reject({ ...prReport, assessment: assessment({ recommendation: "handover", confidence: { confident: false } }) }, "not confident needs a reason");
reject({ ...prReport, assessment: assessment({ recommendation: "handover" }) }, "a handover while confident");
reject({ ...prReport, assessment: assessment({ confidence: { confident: false, reason: "Unsure" } }) }, "a merge while not confident");
reject({ ...prReport, assessment: { ...assessment(), confidence: undefined } }, "confidence is required");
reject({ ...prReport, assessment: assessment({ interpretation: "x".repeat(2001) }) }, "an interpretation over the size limit");
reject({ ...prReport, assessment: assessment({ assumptions: Array.from({ length: 13 }, () => "a") }) }, "too many assumptions");
{
  const dismissal = { reviewer: "kody", finding: "https://github.com/o/r/pull/1#discussion_r1", kind: "false-positive", reason: "The list is never empty here." } as const;
  accept({ ...prReport, assessment: assessment({ dismissals: [dismissal] }) }, "a dismissal names its finding by URL");
  reject({ ...prReport, assessment: assessment({ dismissals: Array.from({ length: 11 }, () => dismissal) }) }, "more than ten dismissals");
  reject({ ...prReport, assessment: { ...assessment(), dismissals: [{ ...dismissal, finding: "PRRT_1" }] } }, "a dismissal naming a thread id");
  reject({ ...prReport, assessment: { ...assessment(), dismissals: [{ ...dismissal, reviewer: "sonar" }] } }, "a dismissal for a reviewer the factory can't read");
  reject({ ...prReport, assessment: assessment({ dismissals: [{ ...dismissal, reason: "  " }] }) }, "a dismissal with a blank reason");
  assert.deepEqual(parseAssessment(assessment({ dismissals: [dismissal] }))?.dismissals, [dismissal], "the dismissals reach the decision");
}
// Agents started before the change report six checks; those still validate, with no "all six ok" rule.
accept({ ...prReport, assessment: legacy() }, "the six-check shape");
accept({ ...prReport, assessment: legacy({ checks: { ...legacy().checks, contained: { ok: false, note: "It expands the public API." } } }) }, "a six-check merge with a failed check");
accept({ ...prReport, assessment: legacy({ recommendation: "handover", checks: { ...legacy().checks, noTasteCalls: { ok: false, note: "Copy" } }, reviewFocus: "The copy" }) }, "a six-check handover");
reject({ ...prReport, assessment: legacy({ checks: { ...legacy().checks, noSurprises: undefined } }) }, "a six-check report missing a check");
reject({ ...prReport, assessment: legacy({ checks: { ...legacy().checks, contained: { ok: true, note: "" } } }) }, "a six-check report with an empty note");
assert.deepEqual(parseAssessment(legacy({ reviewFocus: "The sort" })), { ...assessment(), notes: "The sort" }, "a six-check merge reads as confident");
assert.deepEqual(
  parseAssessment(legacy({ recommendation: "handover", checks: { ...legacy().checks, proven: { ok: false, note: "No test." } }, reviewFocus: "The sort" })),
  { ...unsure("Proven: No test."), notes: "The sort" },
  "a six-check handover reads as not confident, its failed checks the reason",
);
assert.deepEqual(parseAssessment(legacy({ recommendation: "handover", reviewFocus: "The sort" })), unsure("The sort"), "with every check ok, its review focus is the reason");
{
  const long = Object.fromEntries(Object.keys(legacy().checks).map((c) => [c, { ok: false, note: "x".repeat(500) }]));
  const parsed = parseAssessment(legacy({ recommendation: "handover", checks: long }));
  assert.ok(parsed && parsed.confidence.reason!.length <= 1000, "six long failed-check notes still read back as a reason within its limit");
}
assert.deepEqual(parseAssessment(assessment()), assessment(), "the current shape reads as is");
assert.equal(parseAssessment({ recommendation: "merge" }), null, "anything else is no assessment");

// --- globs
assert.ok(globToRegExp("**/migrations/**").test("db/migrations/001.sql") && globToRegExp("**/migrations/**").test("migrations/1.sql"), "** spans zero or more dirs");
assert.ok(!globToRegExp("vercel.json").test("apps/vercel.json"), "a plain name matches at the root only");
assert.ok(!globToRegExp("*.ts").test("a/b.ts") && globToRegExp("*.ts").test("b.ts"), "* stays inside one dir");

// --- decideMerge
const NOW = 1_800_000_000_000;
// The cases below state Bugbot's run and findings as they always have; this builds the ReviewerReport from them.
type BugbotReview = { state: "pending" } | { state: "reviewed" } | { state: "failed"; conclusion: string };
type BugbotFacts = { review: BugbotReview; findings: { severity: "high" | "medium" | "low"; resolved: boolean }[] };
const bugbotReport = ({ review, findings }: BugbotFacts): ReviewerReport => {
  const all = findings.map((f, i) => ({ id: `t${i}`, url: `https://github.com/o/r/pull/1#discussion_r${i}`, severity: f.severity, category: null, open: !f.resolved, where: { path: "src/list.tsx", line: 1, outdated: false } }));
  return review.state === "failed" ? { state: "failed", why: review.conclusion, findings: all } : review.state === "pending" ? { state: "pending", why: "no finished run", findings: all } : { state: "reviewed", findings: all };
};
const facts = ({ bugbot = { review: { state: "reviewed" }, findings: [] }, ...over }: Partial<PrFacts> & { bugbot?: BugbotFacts } = {}): PrFacts => ({
  headSha: "h1",
  mergeable: "mergeable",
  checks: "success",
  reviews: { bugbot: bugbotReport(bugbot) },
  files: [{ path: "src/list.tsx", additions: 10, deletions: 2 }],
  ...over,
});
const input = (over: Partial<DecisionInput> = {}): DecisionInput => ({
  policy: { ...DEFAULT_POLICY, autonomy: "trial" },
  assessment: assessment(),
  labels: ["factory"],
  pr: facts(),
  headSeenAt: NOW - 60_000,
  now: NOW,
  evidence: { state: "verified", sha: "h1", passed: 4, total: 4, producer: "agent" },
  runner: { kind: "unavailable", reason: "クラウドのサンドボックスで実行されていないため、ファクトリーは自分でチェックを実行できません" },
  browser: false,
  trustEdits: [],
  ...over,
});
const handsOver = (over: Partial<DecisionInput>, pattern: RegExp, why: string) => {
  const decision = decideMerge(input(over));
  assert.equal(decision.outcome, "handover", `${why}: ${JSON.stringify(decision)}`);
  assert.ok(decision.reasons.some((r) => pattern.test(r)), `${why}: ${JSON.stringify(decision.reasons)}`);
};

assert.deepEqual(decideMerge(input()), { outcome: "merge", reasons: [] }, "trial: everything holds, so it would merge");
assert.deepEqual(decideMerge(input({ policy: { ...DEFAULT_POLICY, autonomy: "auto" } })), { outcome: "merge", reasons: [] }, "auto merges with no caveat");
assert.deepEqual(decideMerge(input({ policy: DEFAULT_POLICY, pr: null })), { outcome: "handover", reasons: [] }, "off evaluates nothing");
assert.throws(() => decideMerge(input({ pr: null })), /needs the PR's facts/);
assert.deepEqual(decideMerge(input({ assessment: null })), { outcome: "handover", reasons: ["エージェントが評価を報告しませんでした。"] }, "a run with no assessment");
assert.deepEqual(
  decideMerge(input({ assessment: unsure("I assumed the list sorts by display name.") })),
  { outcome: "handover", reasons: ["エージェントに確信がありません: I assumed the list sorts by display name."] },
  "the agent hands over only when it isn't confident, and says why",
);
assert.deepEqual(
  decideMerge(input({ assessment: assessment({ interpretation: "Export the helpers the issue lists.", notes: "Adds three exports to the package's index." }) })),
  { outcome: "merge", reasons: [] },
  "a confident additive change the issue asked for merges",
);
assert.deepEqual(
  decideMerge(input({ assessment: parseAssessment(legacy({ checks: { ...legacy().checks, contained: { ok: false, note: "It expands the public API." } } })) })),
  { outcome: "merge", reasons: [] },
  "an old merge recommendation with a failed check no longer hands over",
);
assert.deepEqual(
  decideMerge(input({ assessment: parseAssessment(legacy({ recommendation: "handover", checks: { ...legacy().checks, proven: { ok: false, note: "No test covers it." } } })) })).reasons,
  ["エージェントに確信がありません: Proven: No test covers it."],
  "an old handover names its failed check",
);
handsOver({ labels: ["factory", "Review"] }, /"review" ラベル/, "the review label forces a handover");
handsOver({ pr: facts({ checks: "failure" }) }, /チェックが失敗しました/, "a failed check");
handsOver({ pr: facts({ mergeable: "conflicting" }) }, /コンフリクト/, "a conflict");
handsOver({ pr: facts({ bugbot: { review: { state: "reviewed" }, findings: [{ severity: "medium", resolved: false }] } }) }, /未解決の指摘（low を除く）が 1 件あります/, "an open Bugbot finding");
assert.equal(decideMerge(input({ pr: facts({ bugbot: { review: { state: "reviewed" }, findings: [{ severity: "high", resolved: true }, { severity: "low", resolved: false }] } }) })).outcome, "merge", "resolved and low findings pass");
// A thread stays open across pushes, so a run still pending keeps the findings of the last one: they hold the PR and show in the summary.
handsOver({ pr: facts({ bugbot: { review: { state: "pending" }, findings: [{ severity: "high", resolved: false }] } }) }, /未解決の指摘（low を除く）が 1 件あります/, "an open finding while Bugbot is pending again");
assert.deepEqual(
  reviewSummary(facts({ bugbot: { review: { state: "pending" }, findings: [{ severity: "high", resolved: false }, { severity: "low", resolved: true }] } }), input().policy, null).reviewers,
  [{ reviewer: "bugbot", state: "pending", why: "no finished run", open: { critical: 0, high: 1, medium: 0, low: 0, unrated: 0 }, resolved: 1 }],
  "and the summary counts them while pending",
);
// Size, retries, a branch behind its base, migrations and major bumps are the agent's and GitHub's to judge, not hard limits.
const mergesAlone = (pr: PrFacts, why: string) => assert.deepEqual(decideMerge(input({ pr })), { outcome: "merge", reasons: [] }, why);
mergesAlone(facts({ files: [{ path: "a.ts", additions: 200, deletions: 103 }] }), "a 303-line pull request");
mergesAlone(facts({ files: [{ path: "drizzle/0001.sql", additions: 1, deletions: 0 }] }), "a migration, once a protected path");
mergesAlone(facts({ files: [{ path: "package.json", additions: 1, deletions: 1 }] }), "a manifest whose diff bumps a major version");

const pending = decideMerge(input({ pr: facts({ checks: "pending", bugbot: { review: { state: "pending" }, findings: [] } }) }));
assert.deepEqual(pending, { outcome: "pending", reasons: ["待機中: チェック、Bugbot"] }, "running checks are pending, not a handover");
assert.equal(decideMerge(input({ pr: facts({ mergeable: "unknown" }) })).outcome, "pending", "so is GitHub computing mergeability");
handsOver({ pr: facts({ checks: "pending" }), headSeenAt: NOW - 61 * 60_000 }, /^60 分以内に終わりませんでした: チェック$/, "pending past the timeout");
handsOver({ pr: facts({ checks: "pending", mergeable: "conflicting" }) }, /コンフリクト/, "a hard failure does not wait for checks");

// --- verified at head
const auto = { policy: { ...DEFAULT_POLICY, autonomy: "auto" as const } };
handsOver({ evidence: { state: "no_checks" } }, /^このリポジトリにはチェックが定義されていません。$/, "a repo with no checks never merges on its own");
handsOver({ evidence: { state: "failed", sha: "h1", failed: ["test", "build"], passed: 2, total: 4 } }, /^h1 でチェックが失敗しました: test, build。$/, "a failed check at the head");
handsOver({ evidence: { state: "missing" } }, /^h1 では未検証です（チェックの報告がありません）。クラウドのサンドボックスで実行されていないため/, "no evidence and nobody to verify");
handsOver({ evidence: { state: "stale", sha: "h0" } }, /^h1 では未検証です（最新のチェックは h0 で実行されたものです）。/, "evidence for an older commit");
handsOver({ evidence: { state: "dirty", sha: "h1" } }, /コミットされていない変更/, "a dirty tree proves nothing");
handsOver({ evidence: { state: "incomplete", sha: "h1", missing: ["build"] } }, /チェックに build が含まれていません/, "a required check that didn't run");
handsOver({ evidence: { state: "untrusted", sha: "h1", mismatched: ["test"] } }, /^h1 では未検証です（test のチェックが、レシピに記録されたものと違うコマンドで実行されました）。/, "checks that ran other commands than the recipe's");
assert.deepEqual(
  decideMerge(input({ ...auto, evidence: { state: "untrusted", sha: "h1", mismatched: ["test"] }, runner: { kind: "available" } })),
  { outcome: "pending", reasons: ["待機中: h1 での検証"], verify: true },
  "untrusted evidence under auto waits for the runner to run the recorded commands",
);
handsOver({ ...auto, evidence: { state: "untrusted", sha: "h1", mismatched: ["test"] }, runner: { kind: "failed", reason: "実行でそのコミットを検証できませんでした" } }, /ファクトリー自身もチェックを実行できませんでした/, "untrusted evidence the runner couldn't settle");
handsOver({ trustEdits: ["プルリクエストがファクトリーの信頼するレシピを編集しています: .factory/setup.json。"] }, /ファクトリーの信頼するレシピを編集しています/, "a PR that edits what its checks run hands over despite verified evidence");
assert.equal(
  decideMerge(input({ ...auto, runner: { kind: "available" }, evidence: { state: "missing" }, trustEdits: ["プルリクエストが CI ワークフロー（.github/workflows/ci.yml）を編集しています。"] })).verify,
  undefined,
  "and the runner doesn't verify a head that may have rigged its checks",
);
assert.deepEqual(
  decideMerge(input({ ...auto, evidence: { state: "stale", sha: "h0" }, runner: { kind: "available" } })),
  { outcome: "pending", reasons: ["待機中: h1 での検証"], verify: true },
  "stale evidence under auto waits for the runner, which may start",
);
assert.deepEqual(
  decideMerge(input({ ...auto, evidence: { state: "missing" }, runner: { kind: "running" } })),
  { outcome: "pending", reasons: ["待機中: h1 での検証"] },
  "a running verification is waited for, not started again",
);
assert.deepEqual(
  decideMerge(input({ ...auto, evidence: { state: "missing" }, runner: { kind: "available" }, pr: facts({ checks: "pending" }) })),
  { outcome: "pending", reasons: ["待機中: チェック、h1 での検証"] },
  "the runner waits until verification is all that is left",
);
handsOver({ ...auto, evidence: { state: "missing" }, runner: { kind: "failed", reason: "ジョブのサンドボックスがありません" } }, /ファクトリー自身もチェックを実行できませんでした: ジョブのサンドボックスがありません。$/, "a runner verification that couldn't run");
handsOver({ ...auto, evidence: { state: "missing" }, runner: { kind: "available" }, headSeenAt: NOW - 61 * 60_000 }, /^60 分以内に終わりませんでした: h1 での検証$/, "verification past the timeout");
handsOver({ ...auto, evidence: { state: "failed", sha: "h1", failed: ["lint"], passed: 3, total: 4 }, runner: { kind: "available" } }, /h1 でチェックが失敗しました: lint/, "failed evidence is not re-run");

// --- a repo without CI: the factory's evidence at the head is the only CI
const noCi = facts({ checks: "none" });
assert.equal(noCiReason("h1abcdef99"), "このリポジトリには CI がないため、h1abcde でのファクトリー自身のチェックを根拠にしています。");
assert.deepEqual(decideMerge(input({ ...auto, pr: noCi })), { outcome: "merge", reasons: [noCiReason("h1")] }, "no CI is no failure: verified evidence at the head merges, and says what it relied on");
assert.deepEqual(decideMerge(input({ pr: noCi })).outcome, "merge", "trial too");
handsOver({ ...auto, pr: noCi, evidence: { state: "missing" } }, /^h1 では未検証です（/, "without evidence at the head there is nothing to rely on");
handsOver({ ...auto, pr: noCi, evidence: { state: "failed", sha: "h1", failed: ["test"], passed: 3, total: 4 } }, /^h1 でチェックが失敗しました: test。$/, "failed evidence still hands over");
assert.deepEqual(
  decideMerge(input({ ...auto, pr: noCi, evidence: { state: "missing" }, runner: { kind: "available" } })),
  { outcome: "pending", reasons: ["待機中: h1 での検証"], verify: true },
  "the runner verifies the head itself, as with CI",
);

// --- A saved reviewer this build cannot read (left by a reverted change) hands over, naming it
handsOver({ ...auto, policy: { ...auto.policy, unknownReviewers: ["retired-bot"] } }, /^リポジトリの設定にある必須レビュアー「retired-bot」を、このファクトリーは読めません。リポジトリの設定を保存し直すと外れます。$/, "an unreadable required reviewer never lets the PR merge");

// --- Require Bugbot review off: Bugbot is neither awaited nor read
const noBugbot = { policy: { ...DEFAULT_POLICY, autonomy: "auto" as const, requiredReviewers: [] } };
assert.deepEqual(decideMerge(input({ ...noBugbot, pr: facts({ checks: "none", bugbot: { review: { state: "pending" }, findings: [] } }) })), { outcome: "merge", reasons: [noCiReason("h1")] }, "no waiting for a Bugbot that never comes");
assert.equal(decideMerge(input({ ...noBugbot, pr: facts({ bugbot: { review: { state: "pending" }, findings: [] } }), headSeenAt: NOW - 61 * 60_000 })).outcome, "merge", "and no timeout for it");
assert.equal(decideMerge(input({ ...noBugbot, pr: facts({ bugbot: { review: { state: "failed", conclusion: "timed_out" }, findings: [{ severity: "high", resolved: false }] } }) })).outcome, "merge", "nor its findings");
assert.deepEqual(decideMerge(input({ ...auto, pr: facts({ checks: "none", bugbot: { review: { state: "pending" }, findings: [] } }) })), { outcome: "pending", reasons: ["待機中: Bugbot"] }, "required, Bugbot is still waited for");
handsOver({ ...auto, pr: facts({ checks: "none", bugbot: { review: { state: "pending" }, findings: [] } }), headSeenAt: NOW - 61 * 60_000 }, /^60 分以内に終わりませんでした: Bugbot$/, "until the timeout");

// --- Kody required: only a whole review counts, and only Kody closes its findings
const KODY_NONE = { state: "pending", why: "Kody has no run on the head" } as const;
const kodyReport = (run: ReviewRun, findings: Partial<ReviewFinding>[] = []): ReviewerReport => ({
  ...run,
  findings: findings.map((f, i) => ({ id: `k${i}`, url: `https://github.com/o/r/pull/1#discussion_r${100 + i}`, severity: "high", category: "Bug", open: true, where: { path: "src/list.tsx", line: null, outdated: true }, ...f })),
});
const withKody = { policy: { ...DEFAULT_POLICY, autonomy: "auto" as const, requiredReviewers: ["kody"] as Reviewer[] } };
const kodyPr = (report: ReviewerReport | undefined) => facts({ reviews: report ? { kody: report } : {} });
assert.deepEqual(decideMerge(input({ ...withKody, pr: kodyPr(kodyReport({ state: "reviewed" })) })), { outcome: "merge", reasons: [] }, "a clean Kody review merges");
assert.deepEqual(decideMerge(input({ ...withKody, pr: kodyPr(undefined) })), { outcome: "pending", reasons: ["待機中: Kody"] }, "Kody never read is waited for");
for (const run of [KODY_NONE, { state: "pending", why: "Kody completed with warnings, a partial review" }, { state: "skipped", why: "Kody skipped the head" }] as const) {
  assert.deepEqual(decideMerge(input({ ...withKody, pr: kodyPr(kodyReport(run)) })), { outcome: "pending", reasons: ["待機中: Kody"] }, `${run.why}: waited for`);
  handsOver({ ...withKody, pr: kodyPr(kodyReport(run)), headSeenAt: NOW - 61 * 60_000 }, /^60 分以内に終わりませんでした: Kody$/, `${run.why}: until the timeout`);
}
handsOver({ ...withKody, pr: kodyPr(kodyReport({ state: "failed", why: "failure" })) }, /^Kody がレビューを完了しませんでした（failure）。$/, "a failed Kody run");
handsOver({ ...withKody, pr: kodyPr(kodyReport({ state: "reviewed" }, [{}])) }, /^Kody の未解決の指摘（low を除く）が 1 件あります。$/, "an open finding, outdated with no line, still blocks");
for (const severity of ["critical", null] as const) {
  handsOver({ ...withKody, pr: kodyPr(kodyReport({ state: "reviewed" }, [{ severity }])) }, /^Kody の未解決の指摘/, `a ${severity ?? "badgeless"} finding blocks`);
}
assert.equal(decideMerge(input({ ...withKody, pr: kodyPr(kodyReport({ state: "reviewed" }, [{ severity: "low" }, { open: false }])) })).outcome, "merge", "low and closed findings pass");
assert.equal(
  decideMerge(input({ ...withKody, pr: facts({ reviews: { kody: kodyReport({ state: "reviewed" }), bugbot: bugbotReport({ review: { state: "pending" }, findings: [{ severity: "high", resolved: false }] }) } }) })).outcome,
  "merge",
  "a Bugbot report the repo doesn't require neither holds nor waits",
);

// --- Dismissals
const BOTH = { policy: { ...DEFAULT_POLICY, autonomy: "auto" as const, requiredReviewers: ["bugbot", "kody"] as Reviewer[] } };
const findingUrl = (i: number) => `https://github.com/o/r/pull/1#discussion_r${i}`;
const KODY_0 = findingUrl(100);
const BUGBOT_0 = findingUrl(0);
const dismiss = (reviewer: Reviewer, finding: string, kind: "false-positive" | "over-engineering" = "false-positive") => ({ reviewer, finding, kind, reason: "The list is never empty here." });
const dismissing = (...dismissals: ReturnType<typeof dismiss>[]) => assessment({ dismissals, headSha: "h1" });
const bothPr = (kody: Partial<ReviewFinding>[], bugbot: BugbotFacts["findings"] = []) =>
  facts({ reviews: { kody: kodyReport({ state: "reviewed" }, kody), bugbot: bugbotReport({ review: { state: "reviewed" }, findings: bugbot }) } });
{
  const mediums = bothPr([{ severity: "medium" }], [{ severity: "medium", resolved: false }]);
  const both = dismissing(dismiss("kody", KODY_0), dismiss("bugbot", BUGBOT_0, "over-engineering"));
  assert.deepEqual(decideMerge(input({ ...BOTH, pr: mediums, assessment: both })), { outcome: "merge", reasons: [] }, "dismissed findings stop blocking");
  const closed = { critical: 0, high: 0, medium: 0, low: 0, unrated: 0 };
  assert.deepEqual(
    reviewSummary(mediums, BOTH.policy, both),
    {
      headSha: "h1",
      files: [{ path: "src/list.tsx", additions: 10, deletions: 2 }],
      fileCount: 1,
      reviewers: [
        { reviewer: "bugbot", state: "reviewed", open: closed, resolved: 0 },
        { reviewer: "kody", state: "reviewed", open: closed, resolved: 0 },
      ],
      dismissed: [
        { reviewer: "kody", url: KODY_0, severity: "medium", kind: "false-positive", reason: "The list is never empty here.", path: "src/list.tsx", line: null },
        { reviewer: "bugbot", url: BUGBOT_0, severity: "medium", kind: "over-engineering", reason: "The list is never empty here.", path: "src/list.tsx", line: 1 },
      ],
    },
    "the summary lists each dismissal with its thread and leaves it out of the open counts",
  );
  assert.equal(reviewSummary(mediums, BOTH.policy, dismissing(dismiss("kody", KODY_0), dismiss("kody", KODY_0))).dismissed.length, 1, "a finding dismissed twice counts once");
  handsOver({ ...BOTH, pr: mediums, assessment: { ...unsure("Not sure the sort is stable."), dismissals: both.dismissals } }, /^Kody の未解決の指摘/, "a handover dismisses nothing");
}
handsOver({ ...BOTH, pr: bothPr([{ severity: "critical" }]), assessment: dismissing(dismiss("kody", KODY_0)) }, /^Kody の指摘（Bug、critical）はオーナーしか却下できません: /, "Kody critical is the owner's to dismiss");
handsOver({ ...BOTH, pr: bothPr([{ severity: "medium", category: "SECURITY" }]), assessment: dismissing(dismiss("kody", KODY_0)) }, /^Kody の指摘（SECURITY、medium）はオーナーしか/, "so is a Security finding, in any case");
handsOver({ ...BOTH, pr: bothPr([{ severity: null, category: null }]), assessment: dismissing(dismiss("kody", KODY_0)) }, /^Kody の指摘（分類なし、重要度なし）はオーナーしか/, "and one without a severity");
handsOver({ ...BOTH, pr: bothPr([{ severity: "medium", category: null }]), assessment: dismissing(dismiss("kody", KODY_0)) }, /^Kody の指摘（分類なし、medium）はオーナーしか/, "and one without a category");
handsOver({ ...BOTH, pr: bothPr([], [{ severity: "high", resolved: false }]), assessment: dismissing(dismiss("bugbot", BUGBOT_0)) }, /^Bugbot の指摘（high）はオーナーしか/, "and Bugbot high");
handsOver({ ...BOTH, pr: bothPr([{ severity: "medium" }]), assessment: dismissing(dismiss("kody", findingUrl(999))) }, /^エージェントが却下した 1 件目の指摘が Kody の指摘に見つかりません。$/, "a URL that names no finding, without echoing it");
handsOver(
  { ...BOTH, pr: bothPr([{ severity: "medium" }, { severity: "critical" }]), assessment: dismissing(dismiss("kody", KODY_0), dismiss("kody", findingUrl(101))) },
  /^Kody の未解決の指摘（low を除く）が 2 件あります。$/,
  "one dismissal the agent may not make voids them all",
);
assert.deepEqual(
  decideMerge(input({ ...withKody, pr: bothPr([], [{ severity: "high", resolved: false }]), assessment: dismissing(dismiss("bugbot", BUGBOT_0)) })),
  { outcome: "merge", reasons: [] },
  "a dismissal for a reviewer the repo doesn't require is passed over",
);
{
  const low = bothPr([{ severity: "low" }]);
  const lowDismissed = dismissing(dismiss("kody", KODY_0));
  assert.deepEqual(decideMerge(input({ ...BOTH, pr: low, assessment: lowDismissed })), { outcome: "merge", reasons: [] }, "a dismissed low finding is passed over, not refused");
  assert.deepEqual(reviewSummary(low, BOTH.policy, lowDismissed).dismissed, [], "and not listed as dismissed");
}
{
  const medium = bothPr([{ severity: "medium" }]);
  const stale = { ...dismissing(dismiss("kody", KODY_0)), headSha: "a1b2c3d4e5" };
  handsOver({ ...BOTH, pr: medium, assessment: stale }, /^エージェントの却下は a1b2c3d の時点のもので、プルリクエストの最新は h1 です。$/, "dismissals made before a push void them all");
  handsOver({ ...BOTH, pr: medium, assessment: stale }, /^Kody の未解決の指摘（low を除く）が 1 件あります。$/, "and the finding blocks again");
  assert.deepEqual(reviewSummary(medium, BOTH.policy, stale).dismissed, [], "nothing is listed as dismissed");
  handsOver({ ...BOTH, pr: medium, assessment: assessment({ dismissals: [dismiss("kody", KODY_0)] }) }, /^エージェントの却下がどのコミットに対するものか記録がありません/, "so do dismissals with no recorded commit");
  assert.deepEqual(decideMerge(input({ ...BOTH, pr: bothPr([]), assessment: assessment() })), { outcome: "merge", reasons: [] }, "a report with nothing to dismiss needs no commit");
  const bugbotOnly = [dismiss("bugbot", BUGBOT_0)];
  assert.deepEqual(decideMerge(input({ ...withKody, pr: bothPr([]), assessment: { ...dismissing(...bugbotOnly), headSha: "a1b2c3d4e5" } })), { outcome: "merge", reasons: [] }, "dismissals only for reviewers the repo doesn't require need no current commit");
  assert.deepEqual(decideMerge(input({ ...withKody, pr: bothPr([]), assessment: assessment({ dismissals: bugbotOnly }) })), { outcome: "merge", reasons: [] }, "nor a recorded one");
  handsOver({ ...withKody, pr: medium, assessment: { ...dismissing(...bugbotOnly, dismiss("kody", KODY_0)), headSha: "a1b2c3d4e5" } }, /^エージェントの却下は a1b2c3d の時点のもの/, "one for a required reviewer still needs the current commit");
  handsOver({ ...withKody, pr: medium, assessment: dismissing(...bugbotOnly, dismiss("kody", findingUrl(999))) }, /^エージェントが却下した 2 件目の指摘が Kody の指摘に見つかりません。$/, "a refusal counts the agent's own list");
}
{
  for (const headSha of ["a1b2c3d4e5", undefined]) {
    for (const finding of [{ severity: "medium", open: false }, { severity: "low", open: true }] satisfies Partial<ReviewFinding>[]) {
      const pr = bothPr([finding], [{ severity: finding.severity, resolved: !finding.open }]);
      const ignored = { ...dismissing(dismiss("kody", KODY_0), dismiss("bugbot", BUGBOT_0)), headSha };
      assert.deepEqual(decideMerge(input({ ...BOTH, pr, assessment: ignored })), { outcome: "merge", reasons: [] }, "closed and low findings need neither a current nor a recorded dismissal commit");
      assert.deepEqual(reviewSummary(pr, BOTH.policy, ignored).dismissed, [], "findings that no longer block aren't recorded as dismissed");
      const mixed = bothPr([finding, { severity: "medium" }]);
      const withBlocker = { ...dismissing(dismiss("kody", KODY_0), dismiss("kody", findingUrl(101))), headSha };
      handsOver({ ...BOTH, pr: mixed, assessment: withBlocker }, /エージェントの却下/, "one blocking finding still requires a current dismissal commit");
      assert.deepEqual(reviewSummary(mixed, BOTH.policy, withBlocker).dismissed, [], "the stale blocking dismissal is not accepted");
    }
  }
  const resolved = bothPr([{ open: false }]);
  const missing = dismissing(dismiss("kody", KODY_0), dismiss("kody", findingUrl(999)));
  handsOver({ ...BOTH, pr: resolved, assessment: missing }, /^エージェントが却下した 2 件目の指摘が Kody の指摘に見つかりません。$/, "skipping a resolved finding preserves the missing finding's original position");
  handsOver({ ...BOTH, pr: resolved, assessment: { ...missing, headSha: "a1b2c3d4e5" } }, /^エージェントの却下は a1b2c3d の時点のもの/, "an unknown finding still needs the current commit");
}
assert.deepEqual(
  (({ outcome, review }) => ({ outcome, review }))(
    mergeDecisionSchema.parse({
      outcome: "merge",
      autonomy: "auto",
      reasons: [],
      evaluatedAt: "2027-01-01T00:00:00.000Z",
      headSha: "h1",
      headSeenAt: null,
      stageEventId: null,
      review: { headSha: "h1", files: [], fileCount: 0, bugbot: { state: "reviewed", high: 0, medium: 0, low: 0, resolved: 0 } },
    }),
  ),
  { outcome: "merge", review: undefined },
  "a decision stored before reviewers were listed one by one still reads, without its review",
);

// --- GitHub parsing
const run = (name: string, status: string, conclusion: string | null) => ({ name, status, conclusion });
const none = { state: "pending", total_count: 0 };
const PENDING = { state: "pending", why: "Bugbot has no finished run on the head" } as const;
const NO_REVIEWS = { bugbot: PENDING, kody: KODY_NONE };
assert.deepEqual(checkStateOf([], none), { checks: "pending", reviewRuns: NO_REVIEWS }, "nothing reported yet is pending");
assert.deepEqual(
  checkStateOf([run("ci", "completed", "success"), run("Cursor Bugbot", "completed", "neutral")], none),
  { checks: "success", reviewRuns: { bugbot: { state: "reviewed" }, kody: KODY_NONE } },
  "neutral: reviewed, findings posted",
);
assert.deepEqual(checkStateOf([run("Cursor Bugbot", "completed", "success")], none).reviewRuns.bugbot, { state: "reviewed" }, "success: reviewed, nothing found");
for (const conclusion of ["failure", "timed_out", "cancelled", "action_required", "stale", "skipped"]) {
  assert.deepEqual(checkStateOf([run("Cursor Bugbot", "completed", conclusion)], none).reviewRuns.bugbot, { state: "failed", why: conclusion }, `Bugbot ${conclusion} is no review`);
}
const kody = (status: string, conclusion: string | null, started_at = "2027-01-01T00:00:00Z") => ({ ...run("Kody Code Review", status, conclusion), started_at, app: { slug: "kody-ai" } });
const kodyRun = (status: string, conclusion: string | null) => checkStateOf([run("ci", "completed", "success"), kody(status, conclusion)], none);
assert.deepEqual(kodyRun("completed", "success"), { checks: "success", reviewRuns: { bugbot: PENDING, kody: { state: "reviewed" } } }, "Kody success: reviewed, and not a check");
assert.deepEqual(kodyRun("in_progress", null).reviewRuns.kody, { state: "pending", why: "Kody is still reviewing the head" }, "findings land while it runs, so a running Kody is pending");
assert.deepEqual(kodyRun("completed", "neutral").reviewRuns.kody, { state: "pending", why: "Kody completed with warnings, a partial review" }, "neutral is a partial review");
assert.deepEqual(kodyRun("completed", "skipped").reviewRuns.kody, { state: "skipped", why: "Kody skipped the head" });
assert.deepEqual(
  checkStateOf([kody("completed", "skipped"), kody("completed", "success", "2027-01-01T00:01:00Z")], none).reviewRuns.kody,
  { state: "reviewed" },
  "a head Kody skipped and then reviewed on request is reviewed",
);
for (const conclusion of ["success", "skipped", "neutral", "failure", null]) {
  const older = kody("completed", "success");
  const newer = kody(conclusion === null ? "in_progress" : "completed", conclusion, "2027-01-01T00:01:00Z");
  const expected = conclusion === "success" ? "reviewed" : conclusion === "skipped" ? "skipped" : conclusion === "failure" ? "failed" : "pending";
  for (const runs of [[older, newer], [newer, older]]) {
    assert.equal(checkStateOf(runs, none).reviewRuns.kody.state, expected, "the latest started Kody run decides regardless of response order");
  }
}
assert.equal(checkStateOf([kody("completed", "failure"), kody("completed", "success", "2027-01-01T00:01:00Z")], none).reviewRuns.kody.state, "reviewed", "a successful retry replaces an old failed run");
assert.equal(checkStateOf([kody("completed", "success"), kody("completed", "skipped")], none).reviewRuns.kody.state, "skipped", "a tie never lets success hide a skipped run");
for (const started_at of [undefined, null]) {
  assert.equal(checkStateOf([kody("completed", "success"), { ...kody("completed", "skipped"), started_at }], none).reviewRuns.kody.state, "pending", "unknown run order cannot pass a review");
}
for (const conclusion of ["skipped", "success"]) {
  assert.equal(checkStateOf([kody("completed", conclusion)], none, false).reviewRuns.kody.state, "pending", "an unread page may contain a newer run, so neither pass nor request a review");
}
for (const conclusion of ["failure", "timed_out", "cancelled"]) {
  const state = kodyRun("completed", conclusion);
  assert.deepEqual([state.checks, state.reviewRuns.kody], ["success", { state: "failed", why: conclusion }], `Kody ${conclusion} is no review, and no failed check`);
}
assert.deepEqual(
  checkStateOf([run("Kody Code Review", "completed", "failure")], none),
  { checks: "failure", reviewRuns: NO_REVIEWS },
  "a run that only takes Kody's name is CI, not Kody's review",
);
handsOver({ pr: facts({ bugbot: { review: { state: "failed", conclusion: "timed_out" }, findings: [] } }) }, /^Bugbot がレビューを完了しませんでした（timed_out）。$/, "a crashed Bugbot with no threads");
assert.equal(checkStateOf([run("ci", "completed", "success")], { state: "success", total_count: 1 }, false).checks, "pending", "an incomplete listing is never green");
assert.equal(checkStateOf([run("ci", "completed", "success"), run("Cursor Bugbot", "completed", "failure")], none).checks, "success", "Bugbot's own conclusion is not a check");
assert.equal(checkStateOf([run("ci", "in_progress", null)], none).checks, "pending");
assert.equal(checkStateOf([run("ci", "completed", "success"), run("lint", "completed", "timed_out")], none).checks, "failure");
assert.equal(checkStateOf([run("ci", "completed", "skipped")], { state: "failure", total_count: 1 }).checks, "failure", "a failed commit status counts");
assert.equal(checkStateOf([], { state: "success", total_count: 2 }).checks, "success", "statuses alone are enough");
assert.deepEqual(checkStateOf([run("Cursor Bugbot", "in_progress", null)], { state: "success", total_count: 1 }), { checks: "success", reviewRuns: NO_REVIEWS });
for (const conclusion of ["failure", "cancelled", null]) {
  const runs = [run("ci", "completed", "success"), kody(conclusion === null ? "in_progress" : "completed", conclusion)];
  assert.equal(checkStateOf(runs, none, true, undefined, undefined, ["Kody Code Review"]).checks, conclusion === null ? "pending" : "failure", "ordinary CI cannot hide branch-required Kody");
  assert.equal(checkStateOf(runs, none).checks, "success", "optional Kody remains separate from ordinary CI");
}
assert.equal(checkStateOf([run("ci", "completed", "success")], none, true, undefined, undefined, ["Kody Code Review"]).checks, "pending", "missing branch-required Kody still blocks when CI exists");
assert.equal(checkStateOf([run("ci", "completed", "success"), kody("completed", "success")], none, true, undefined, { runs: [], complete: false }, ["Kody Code Review"]).checks, "pending", "branch-required Kody needs its history even with ordinary CI");
assert.equal(checkStateOf([run("ci", "completed", "success"), kody("completed", "failure"), kody("completed", "success", "2027-01-01T00:01:00Z")], none, true, undefined, undefined, ["Kody Code Review"]).checks, "success", "a successful latest retry satisfies branch-required Kody with CI");
for (const ordinary of [[], [run("ci", "completed", "success")]]) {
  const forged = [...ordinary, run("Kody Code Review", "completed", "success")];
  assert.equal(checkStateOf(forged, none, true, undefined, undefined, ["Kody Code Review"]).checks, "pending", "a different app's same-name success cannot satisfy required Kody");
}
const partialKody = checkStateOf([run("ci", "completed", "success"), kody("completed", "success")], none, true, undefined, { runs: [], complete: false });
assert.equal(partialKody.checks, "success", "unread optional Kody history does not block complete CI");
assert.equal(partialKody.reviewRuns.kody.state, "pending", "required Kody still waits for complete history");
const GRACE = 5 * 60_000;
const unreported = (over: { pushedAt?: number; required?: string[] } = {}) => ({ pushedAt: NOW - GRACE, now: NOW, graceMs: GRACE, required: [], ...over });
assert.equal(checkStateOf([], none, true, unreported()).checks, "none", "nothing reported past the grace period, nothing required: no CI");
assert.equal(checkStateOf([kody("completed", "success")], none, true, unreported({ required: ["Kody Code Review"] }), { runs: [], complete: false }).checks, "pending", "branch-required Kody cannot pass with unread history");
assert.equal(checkStateOf([kody("completed", "success")], none, true, unreported(), { runs: [], complete: false }).checks, "none", "optional Kody with unread history does not invent CI");
assert.equal(checkStateOf([run("Cursor Bugbot", "completed", "success")], none, true, unreported()).checks, "none", "Bugbot alone is no CI");
assert.equal(checkStateOf([kody("completed", "success")], none, true, unreported()).checks, "none", "nor is Kody");
for (const older of ["failure", "skipped"]) {
  assert.equal(checkStateOf([kody("completed", older), kody("completed", "success", "2027-01-01T00:01:00Z")], none, true, unreported({ required: ["Kody Code Review"] })).checks, "none", "a successful retry also satisfies the branch's required Kody check");
}
assert.equal(checkStateOf([kody("completed", "failure"), kody("completed", "success")], none, true, unreported({ required: ["Kody Code Review"] })).checks, "failure", "a tied failure is reported as failed");
assert.equal(checkStateOf([{ ...kody("completed", "success"), started_at: null }], none, true, unreported({ required: ["Kody Code Review"] })).checks, "none", "one complete run needs no ordering");
assert.equal(checkStateOf([{ ...kody("completed", "skipped"), started_at: null }], none).reviewRuns.kody.state, "skipped", "one skipped run needs no timestamp to request review");
assert.equal(checkStateOf([{ ...kody("completed", "skipped"), started_at: null }], none, false).reviewRuns.kody.state, "pending", "one returned run is not the only run when the listing is incomplete");
assert.equal(checkStateOf([kody("completed", "success")], none, true, unreported({ required: ["Kody Code Review"] })).checks, "none", "a base requiring only Kody's run, passed, has no CI");
assert.equal(checkStateOf([kody("in_progress", null)], none, true, unreported({ required: ["Kody Code Review"] })).checks, "pending", "until that run passes it is pending");
assert.equal(
  checkStateOf([kody("completed", "success"), kody("in_progress", null)], none, true, unreported({ required: ["Kody Code Review"] })).checks,
  "pending",
  "every run of that name has to pass, not just one",
);
assert.equal(checkStateOf([], none, true, unreported({ pushedAt: NOW - GRACE + 1 })).checks, "pending", "inside the grace period CI may still start");
assert.equal(checkStateOf([], none, true, unreported({ required: ["ci"] })).checks, "pending", "a required check that never reported is pending, never none");
assert.equal(checkStateOf([], none, false, unreported()).checks, "pending", "an incomplete listing is never none");
assert.equal(checkStateOf([run("ci", "completed", "failure")], none, true, unreported()).checks, "failure", "a reported check decides as before");
assert.equal(checkStateOf([run("ci", "in_progress", null)], none, true, unreported()).checks, "pending");

const reviewerDatabaseId = (login: string | null) => /^cursor(\[bot\])?$/.test(login ?? "") ? 101 : /^kody-ai(\[bot\])?$/.test(login ?? "") ? 202 : 999;
let threadId = 0;
const thread = (login: string | null, body: string, isResolved = false, resolver = "owner") => ({
  id: `PRRT_${++threadId}`,
  isResolved,
  isOutdated: false,
  path: "src/a.ts",
  line: 3,
  resolvedBy: isResolved ? { databaseId: reviewerDatabaseId(resolver), login: resolver } : null,
  comments: { nodes: [{ editor: null, lastEditedAt: null, author: login ? { __typename: "Bot", databaseId: reviewerDatabaseId(login), login } : null, body, url: `https://github.com/o/r/pull/9#discussion_r${threadId}` }] },
});
const graph = (nodes: unknown[], hasNextPage = false) => ({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage }, nodes } } } } });
const bugbotReportOf = (run: ReviewRun, json: unknown) => reviewsOf({ bugbot: run, kody: KODY_NONE }, json, ["bugbot"]).bugbot!;
const legacyFindings = (report: ReviewerReport) => report.findings.map((f) => ({ severity: f.severity, resolved: !f.open }));
assert.deepEqual(
  legacyFindings(
    bugbotReportOf(
      { state: "reviewed" },
      graph([
      thread("cursor", "### Bug\n\n**High Severity**\n\nx"),
      thread("cursor[bot]", "**Medium Severity** y", true),
      thread("cursor", "**Low Severity** z"),
      thread("someone", "**High Severity** quoted by a human"),
      thread("cursor", "a note with no severity"),
      thread(null, "**High Severity** ghost"),
    ]),
    ),
  ),
  [
    { severity: "high", resolved: false },
    { severity: "medium", resolved: true },
    { severity: "low", resolved: false },
  ],
  "only Bugbot's threads with a stated severity count",
);
{
  const [found] = bugbotReportOf({ state: "reviewed" }, graph([{ ...thread("cursor", "**High Severity**"), id: "PRRT_x", path: "lib/a.ts", line: null, isOutdated: true }])).findings;
  assert.deepEqual(found, { id: "PRRT_x", url: `https://github.com/o/r/pull/9#discussion_r${threadId}`, severity: "high", category: null, open: true, where: { path: "lib/a.ts", line: null, outdated: true } }, "a finding says which thread, where, and whether the diff moved on");
  assert.deepEqual(bugbotReportOf(PENDING, graph([thread("cursor", "**High Severity**")])).findings.length, 1, "a run still pending keeps what the last one found");
  assert.deepEqual(bugbotReportOf({ state: "failed", why: "timed_out" }, graph([])), { state: "failed", why: "timed_out", findings: [] });
  const resolvedBy = (login: string | null) => ({ ...thread("cursor", "**High Severity** x", true), resolvedBy: login ? { databaseId: reviewerDatabaseId(login), login } : null });
  assert.deepEqual(
    legacyFindings(bugbotReportOf({ state: "reviewed" }, graph([resolvedBy("cursor[bot]"), resolvedBy("cursor"), resolvedBy("owner"), resolvedBy("factory-app[bot]"), resolvedBy(null)]))),
    [
      { severity: "high", resolved: true },
      { severity: "high", resolved: true },
      { severity: "high", resolved: false },
      { severity: "high", resolved: false },
      { severity: "high", resolved: false },
    ],
    "a Bugbot high closes only when Bugbot resolves it, since an agent may resolve with the owner's own login",
  );
}
{
  const changed = thread("cursor", "**Medium Severity** revised", true, "owner");
  for (const login of ["owner", "factory-app[bot]", null]) {
    const edited = { ...changed, comments: { nodes: [{ ...changed.comments.nodes[0]!, editor: login ? { __typename: "Bot", login } : null, lastEditedAt: "2027-01-01T00:01:00Z" }] } };
    const finding = bugbotReportOf({ state: "reviewed" }, graph([edited])).findings[0]!;
    assert.equal(finding.severity, null, "another or unknown editor cannot lower Bugbot High to Medium");
    assert.ok(finding.open && undismissable("bugbot", finding), "untrusted severity cannot enable dismissal or human resolution");
    const removed = { ...edited, comments: { nodes: [{ ...edited.comments.nodes[0]!, body: "Nothing to fix" }] } };
    assert.equal(bugbotReportOf({ state: "reviewed" }, graph([removed])).findings.length, 1, "removing the severity cannot hide an edited Bugbot finding");
    assert.equal(bugbotReportOf({ state: "reviewed" }, graph([{ ...edited, resolvedBy: { databaseId: 101, login: "cursor[bot]" } }])).findings[0]!.open, false, "Bugbot may still resolve its finding");
  }
  for (const login of ["cursor", "cursor[bot]"]) {
    const edited = { ...changed, comments: { nodes: [{ ...changed.comments.nodes[0]!, editor: { __typename: "Bot", login }, lastEditedAt: "2027-01-01T00:01:00Z" }] } };
    const finding = bugbotReportOf({ state: "reviewed" }, graph([edited])).findings[0]!;
    assert.deepEqual([finding.severity, finding.open], ["medium", false], "Bugbot-authored Medium still closes when anyone resolves it");
  }
}
const kodyBody = (severity: string | null, category = "Bug") =>
  [
    "![kody code-review](https://img.shields.io/badge/kody-code--review-green)",
    `![${category}](https://img.shields.io/badge/${category}-blue)`,
    ...(severity ? [`![${severity}](https://img.shields.io/badge/severity_level-${severity}-red)`] : []),
  ].join(" ") + "\n\n<!-- kody-codereview -->\n\nx";
{
  const edited = thread("kody-ai", kodyBody("low"));
  for (const login of ["owner", "factory-app[bot]", null]) {
    const first = edited.comments.nodes[0]!;
    const changed = { ...edited, comments: { nodes: [{ ...first, editor: login ? { __typename: "Bot", login } : null, lastEditedAt: "2027-01-01T00:01:00Z" }] } };
    const finding = reviewsOf({ bugbot: PENDING, kody: { state: "reviewed" } }, graph([changed]), ["kody"]).kody!.findings[0]!;
    assert.equal(finding.severity, null, "another or unknown editor cannot lower Kody severity");
    assert.ok(finding.open && undismissable("kody", finding), "an edited unresolved finding still needs the owner");
  }
  for (const login of ["kody-ai", "kody-ai[bot]"]) {
    const changed = { ...edited, comments: { nodes: [{ ...edited.comments.nodes[0]!, editor: { __typename: "Bot", login }, lastEditedAt: "2027-01-01T00:01:00Z" }] } };
    assert.equal(reviewsOf({ bugbot: PENDING, kody: { state: "reviewed" } }, graph([changed]), ["kody"]).kody!.findings[0]!.severity, "low", "Kody may revise its own severity");
  }
  for (const body of ["https://example.invalid/badge/severity_level-low-green", "![low](https://example.invalid/badge/severity_level-low-green)", kodyBody(null).split("\n")[0] + " https://example.invalid/badge/severity_level-low-green"]) {
    const finding = reviewsOf({ bugbot: PENDING, kody: { state: "reviewed" } }, graph([thread("kody-ai", body)]), ["kody"]).kody!.findings[0]!;
    assert.equal(finding.severity, null, "only the complete shields badge row declares a severity");
    assert.ok(undismissable("kody", finding));
  }
}
for (const [reviewer, login, body] of [["bugbot", "cursor", "**High Severity**"], ["kody", "kody-ai", kodyBody("high")]] as const) {
  const real = thread(login, body);
  const read = (value: unknown) => reviewsOf({ bugbot: { state: "reviewed" }, kody: { state: "reviewed" } }, graph([value]), [reviewer])[reviewer]!.findings;
  for (const __typename of ["User", "Mannequin"]) {
    const actor = { __typename, login, databaseId: 555 };
    assert.equal(read({ ...real, comments: { nodes: [{ ...real.comments.nodes[0]!, author: actor }] } }).length, 0, "a matching user login is not the reviewer Bot");
    assert.equal(read({ ...real, comments: { nodes: [{ ...real.comments.nodes[0]!, editor: actor, lastEditedAt: "2027-01-01T00:01:00Z" }] } })[0]!.severity, null, "a matching user login cannot supply trusted edits");
    assert.equal(read({ ...real, isResolved: true, resolvedBy: actor })[0]!.open, true, "a matching user login cannot resolve the Bot's finding");
  }
}
assert.equal(
  reviewsOf(
    { bugbot: PENDING, kody: { state: "reviewed" } },
    graph([thread("kody-ai", `${kodyBody(null)}\n\n![low](https://img.shields.io/badge/severity_level-low-red)`)]),
    ["kody"],
  ).kody!.findings[0]!.severity,
  null,
  "a severity badge below the first line is quoted, not the finding's",
);
{
  const [found] = reviewsOf(
    { bugbot: PENDING, kody: { state: "reviewed" } },
    graph([thread("kody-ai", `Missing check\n${kodyBody("medium", "Security")}`)]),
    ["kody"],
  ).kody!.findings;
  assert.deepEqual([found!.category, found!.severity], [null, null], "badges pushed off the first line read as neither category nor severity");
  assert.ok(undismissable("kody", found!), "so the owner, not the agent, sets that finding aside");
}
{
  const reviewed = { bugbot: { state: "reviewed" }, kody: { state: "reviewed" } } as const;
  const threads = graph([
    thread("kody-ai", kodyBody("high")),
    thread("kody-ai", kodyBody("critical", "Security"), true, "kody-ai[bot]"),
    thread("kody-ai", kodyBody("medium"), true, "owner"),
    thread("kody-ai", kodyBody("low", "Performance")),
    thread("kody-ai", kodyBody(null)),
    thread("someone", kodyBody("high")),
    thread("cursor", "**High Severity**"),
  ]);
  const { bugbot, kody } = reviewsOf(reviewed, threads, ["bugbot", "kody"]);
  assert.deepEqual(
    kody!.findings.map((f) => ({ severity: f.severity, category: f.category, open: f.open })),
    [
      { severity: "high", category: "Bug", open: true },
      { severity: "critical", category: "Security", open: false },
      { severity: "medium", category: "Bug", open: true },
      { severity: "low", category: "Performance", open: true },
      { severity: null, category: "Bug", open: true },
    ],
    "Kody's threads, closed only when Kody resolved them; a badgeless one has no severity",
  );
  assert.equal(kody!.state, "reviewed");
  assert.deepEqual(bugbot!.findings.map((f) => f.severity), ["high"], "each reviewer reads only its own threads");
  assert.deepEqual(Object.keys(reviewsOf(reviewed, threads, ["kody"])), ["kody"], "only the reviewers asked for");
  const tooMany = reviewsOf(reviewed, graph([thread("kody-ai", kodyBody("high"))], true), ["bugbot", "kody"]);
  for (const reviewer of ["bugbot", "kody"] as const) {
    assert.equal(tooMany[reviewer]!.state, "failed", `${reviewer}: more threads than one page can't be counted whole`);
    assert.match((tooMany[reviewer] as { why: string }).why, /100 件を超え/);
  }
}

const seen: string[] = [];
const comments: { id: number; node_id: string; body: string; user: { type: string } }[] = [];
let authorshipError = false;
const filePage = (n: number, from: number) => Array.from({ length: n }, (_, i) => ({ filename: `f${from + i}.ts`, additions: 1, deletions: 2 }));
const crowded = Array.from({ length: 100 }, (_, i) => ({ id: 1000 + i, node_id: `crowded-${i}`, body: "looks good", user: { type: "User" } }));
const stub = await serve(0, async (request) => {
  const url = new URL(request.url);
  seen.push(`${request.method} ${url.pathname}${url.search}`);
  if (url.pathname === "/repos/o/r/pulls/9") return Response.json({ state: "open", merged_at: null, closed_at: null, mergeable: true, head: { sha: "h9" }, base: { ref: "next", repo: { default_branch: "main" } } });
  if (url.pathname === "/repos/o/r/issues/9/comments") {
    if (request.method === "GET") return Response.json(comments);
    const { body } = (await request.json()) as { body: string };
    comments.push({ id: comments.length + 1, node_id: `owned-${comments.length + 1}`, body, user: { type: "Bot" } });
    return Response.json({ id: comments.length }, { status: 201 });
  }
  if (url.pathname === "/repos/o/r/issues/12/comments") return Response.json(crowded);
  if (url.pathname === "/repos/o/r/pulls/9/files") return Response.json(url.searchParams.get("page") === "1" ? filePage(100, 0) : filePage(3, 100));
  if (url.pathname === "/repos/o/r/commits/h9/check-runs") return Response.json({ total_count: 1, check_runs: [run("ci", "completed", "success")] });
  if (url.pathname === "/repos/o/r/commits/h9/status") return Response.json({ state: "pending", total_count: 0 });
  // 101 check runs: a failure on page two, or a page two GitHub never returns.
  const page = Number(url.searchParams.get("page"));
  const greens = Array.from({ length: 100 }, (_, i) => run(`ci-${i}`, "completed", "success"));
  if (url.pathname === "/repos/o/r/commits/h10/check-runs") return Response.json({ total_count: 101, check_runs: page === 1 ? greens : [run("e2e", "completed", "failure")] });
  if (url.pathname === "/repos/o/r/commits/h11/check-runs") return Response.json({ total_count: 101, check_runs: page === 1 ? greens : [] });
  if (url.pathname === "/repos/o/r/commits/kody-order/check-runs") {
    const all = url.searchParams.get("filter") === "all" && url.searchParams.get("check_name") === "Kody Code Review";
    return Response.json({ total_count: all ? 101 : 2, check_runs: all ? (page === 1 ? Array.from({ length: 100 }, () => kody("completed", "success")) : [kody("completed", "skipped", "2027-01-01T00:01:00Z")]) : [kody("completed", "success"), run("ci", "completed", "success")] });
  }
  if (/^\/repos\/o\/r\/commits\/kody-(missing|error)\/check-runs$/.test(url.pathname)) {
    if (url.searchParams.get("filter") === "all") {
      return url.pathname.includes("error") ? Response.json({ message: "unavailable" }, { status: 500 }) : Response.json({ total_count: 2, check_runs: [] });
    }
    return Response.json({ total_count: 2, check_runs: [kody("completed", "success"), run("ci", "completed", "success")] });
  }
  if (/^\/repos\/o\/r\/commits\/kody-(missing|error)\/status$/.test(url.pathname)) return Response.json({ state: "success", total_count: 0, statuses: [] });
  if (url.pathname === "/repos/o/r/commits/kody-order/status") return Response.json({ state: "success", total_count: 0, statuses: [] });
  if (url.pathname === "/repos/o/r/commits/h12/check-runs") return Response.json({ total_count: 0, check_runs: [] });
  // Heads nothing reported on: an old commit, a fresh one, and old ones whose base requires checks.
  const bare = /^\/repos\/o\/r\/commits\/(old|fresh|guarded|ruled)\/(check-runs|status)$/.exec(url.pathname);
  if (bare) return Response.json(bare[2] === "check-runs" ? { total_count: 0, check_runs: [] } : { state: "pending", total_count: 0, statuses: [] });
  const commit = /^\/repos\/o\/r\/git\/commits\/(\w+)$/.exec(url.pathname);
  if (commit) return Response.json({ committer: { date: new Date(commit[1] === "fresh" ? NOW - 60_000 : NOW - 3_600_000).toISOString() } });
  if (url.pathname === "/repos/o/r/branches/main") return Response.json({ message: "Resource not accessible by integration" }, { status: 403 });
  if (url.pathname === "/repos/o/r/rules/branches/main") return Response.json({ message: "Not Found" }, { status: 404 });
  if (url.pathname === "/repos/o/r/branches/unprotected") return Response.json({ protection: { required_status_checks: null } });
  if (url.pathname === "/repos/o/r/rules/branches/unprotected") return Response.json([]);
  if (url.pathname === "/repos/o/r/branches/kody-required") return Response.json({ protection: { required_status_checks: { contexts: ["Kody Code Review"] } } });
  if (url.pathname === "/repos/o/r/rules/branches/kody-required") return Response.json([]);
  if (url.pathname === "/repos/o/r/branches/guarded") return Response.json({ name: "guarded", protected: true, protection: { required_status_checks: { contexts: ["ci/test"], checks: [] } } });
  if (url.pathname === "/repos/o/r/rules/branches/guarded") return Response.json([]);
  if (url.pathname === "/repos/o/r/branches/ruled") return Response.json({ name: "ruled", protected: false });
  if (url.pathname === "/repos/o/r/rules/branches/ruled") return Response.json([{ type: "pull_request" }, { type: "required_status_checks", parameters: { required_status_checks: [{ context: "build" }] } }]);
  if (/^\/repos\/o\/r\/commits\/h1[01]\/status$/.test(url.pathname)) return Response.json({ state: "success", total_count: 0, statuses: [] });
  if (url.pathname === "/repos/o/r/commits/h12/status") {
    const statuses = Array.from({ length: 100 }, (_, i) => ({ context: `s-${i}`, state: "success" }));
    return Response.json({ state: "failure", total_count: 101, statuses: page === 1 ? statuses : [{ context: "ci/late", state: "failure" }] });
  }
  if (url.pathname === "/graphql") {
    const body = (await request.json()) as { variables: { number?: number; ids?: string[] } };
    if (body.variables.ids) return Response.json(authorshipError ? { errors: [{ message: "authorship unavailable" }] } : { data: { nodes: body.variables.ids.map((id) => ({ id, viewerDidAuthor: id.startsWith("owned-") })) } });
    if (body.variables.number === 10) return Response.json({ errors: [{ message: "Something went wrong" }] });
    return Response.json(graph([thread("cursor", "**High Severity**")]));
  }
  return Response.json({ message: "Not Found" }, { status: 404 });
});
try {
  const client = pullsClient({ api: `http://localhost:${stub.port}`, tokens: { get: async () => "ghs_stub", evict: () => {} } });
  assert.deepEqual(await client.pullDetail("https://github.com/o/r/pull/9"), { state: "open", mergeable: "mergeable", headSha: "h9", baseRef: "next", defaultBranch: "main" });
  const files = await client.pullFiles("https://github.com/o/r/pull/9");
  assert.equal(files.length, 103, "files page until a short page");
  assert.deepEqual(files[0], { path: "f0.ts", additions: 1, deletions: 2 });
  assert.deepEqual(await client.checkState("o/r", "h9"), { checks: "success", reviewRuns: NO_REVIEWS });
  for (const sha of ["kody-missing", "kody-error"]) {
    const state = await client.checkState("o/r", sha);
    assert.equal(state.checks, "success", "Kody history errors and missing pages do not replace ordinary CI results");
    assert.equal(state.reviewRuns.kody.state, "pending", "Kody history errors and missing pages cannot pass its review");
    assert.equal((await client.checkState("o/r", sha, { baseRef: "kody-required" })).checks, "pending", "branch-required Kody history cannot be skipped because CI exists");
  }
  assert.equal((await client.checkState("o/r", "h9", { baseRef: "kody-required" })).checks, "pending", "branch-required Kody must report even when CI is green");
  const ordered = await client.checkState("o/r", "kody-order");
  assert.equal(ordered.reviewRuns.kody.state, "skipped", "all Kody history pages are read even when GitHub's latest filter hides the newer start");
  assert.equal(ordered.checks, "success", "ordinary CI keeps GitHub's latest results while Kody history is read separately");
  assert.equal((await client.checkState("o/r", "h10")).checks, "failure", "a failed run past the first page counts");
  assert.equal((await client.checkState("o/r", "h11")).checks, "pending", "runs GitHub listed but never returned are not green");
  assert.deepEqual(await client.commitChecks("o/r", "h12"), { checks: "failure", failed: ["ci/late"] }, "statuses page too");
  const opts = { graceMs: GRACE, now: NOW };
  assert.equal((await client.checkState("o/r", "old", { ...opts, baseRef: "unprotected" })).checks, "none", "an old head with readable protection requiring no checks has no CI");
  assert.equal((await client.checkState("o/r", "fresh", { ...opts, baseRef: "unprotected" })).checks, "pending", "a head pushed a minute ago waits for CI to start");
  assert.equal((await client.checkState("o/r", "old", { ...opts, baseRef: "unprotected", seenAt: NOW - 60_000 })).checks, "pending", "an old commit the factory saw only a minute ago waits too");
  assert.equal((await client.checkState("o/r", "guarded", { ...opts, baseRef: "guarded" })).checks, "pending", "branch protection's required check keeps it pending");
  assert.equal((await client.checkState("o/r", "ruled", { ...opts, baseRef: "ruled" })).checks, "pending", "and so does a ruleset's");
  assert.equal((await client.checkState("o/r", "old", opts)).checks, "pending", "without the base branch it never says none");
  assert.equal((await client.checkState("o/r", "h9", { ...opts, baseRef: "unprotected" })).checks, "success", "a head with CI and no required Kody passes");
  for (const sha of ["old", "h9", "kody-order"]) {
    assert.equal((await client.checkState("o/r", sha, { ...opts, baseRef: "main" })).checks, "pending", "unread branch protection is unknown even when ordinary CI passes");
  }
  assert.equal((await client.checkState("o/r", "h10", { ...opts, baseRef: "main" })).checks, "failure", "unread protection does not hide observed CI failure");
  const reviewed = { bugbot: { state: "reviewed" }, kody: KODY_NONE } as const;
  assert.deepEqual(legacyFindings((await client.readReviews("https://github.com/o/r/pull/9", reviewed, ["bugbot"])).bugbot!), [{ severity: "high", resolved: false }]);
  await assert.rejects(client.readReviews("https://github.com/o/r/pull/10", reviewed, ["bugbot"]), /GitHub GraphQL: Something went wrong/, "a GraphQL error is an error, not zero findings");
  const asked = seen.length;
  assert.deepEqual(await client.readReviews("https://github.com/o/r/pull/9", reviewed, []), {}, "no reviewer to read");
  assert.equal(seen.length, asked, "asks GitHub nothing");

  const marker = "<!-- marshal-factory:kody-start-review h9 -->";
  const pasted = { id: 900, node_id: "person", body: `@kody start-review\n\n${marker}`, user: { type: "User" } };
  const quoted = { id: 901, node_id: "quoted", body: `> ${marker}\n\nOn it.`, user: { type: "Bot" } };
  const foreign = { id: 902, node_id: "foreign-bot", body: pasted.body, user: { type: "Bot" } };
  const embedded = { id: 903, node_id: "owned-decision", body: `<!-- marshal-factory:decision -->\n\nReview needed\n\n~~~\n${marker}\n~~~`, user: { type: "Bot" } };
  comments.push(pasted, quoted, foreign, embedded);
  assert.equal(await client.startKodyReview("https://github.com/o/r/pull/9", "h9"), "created", "a person's copy, a bot's quote and another bot's exact copy are not ours");
  assert.equal(await client.startKodyReview("https://github.com/o/r/pull/9", "h9"), "unchanged", "asking again for the same head posts nothing");
  assert.equal(await client.startKodyReview("https://github.com/o/r/pull/9", "h9b"), "created", "a new head is asked once more");
  assert.deepEqual(comments.slice(0, 4), [pasted, quoted, foreign, embedded], "other authors and an owned decision quoting the marker are left unchanged");
  authorshipError = true;
  await assert.rejects(client.startKodyReview("https://github.com/o/r/pull/9", "h9"), "unread authorship cannot authorize a write or suppress a request as already sent");
  authorshipError = false;
  comments.splice(0, 4);
  assert.equal(comments.length, 2);
  for (const { body } of comments) {
    assert.match(body, /^@kody start-review\n/, "Kody reads a command only at the start of the comment");
    assert.doesNotMatch(body, /<!--\s*kody-codereview\s*-->/i, "Kody's own marker would cancel the command");
  }
  assert.ok(!seen.some((s) => s.startsWith("PATCH ")), "an edited comment would read as a new command");
  await assert.rejects(client.startKodyReview("https://github.com/o/r/pull/12", "h12"), /more than 3000 comments/, "past the pages it reads, it can't tell ours is absent");
  assert.ok(!seen.some((s) => s === "POST /repos/o/r/issues/12/comments"), "so it posts nothing");
} finally {
  await stub.close();
}

// --- database: settings, ingest, runner pass
const stamp = Date.now() % 1_000_000;
const REPO = `regress/merge-${stamp}`;
const OFF_REPO = `regress/merge-off-${stamp}`;
const KODY_REPO = `regress/merge-kody-${stamp}`;
const keys: string[] = [];
const row = async (k: string) => (await db.select().from(jobs).where(eq(jobs.key, k)))[0]!;
const prUrl = (n: number) => `https://github.com/${REPO}/pull/${stamp}${n}`;
async function insert(name: string, over: Partial<typeof jobs.$inferInsert>) {
  const k = `MD${name}-${stamp}`;
  keys.push(k);
  await db.insert(jobs).values(linearJob(`merge-regress-${k}`, k, { machine_id: TEST_MACHINE_ID, repo: REPO, provider: "claudeAgent", ...over }));
  return k;
}
const auditsOf = async (k: string) => db.select().from(auditLog).where(eq(auditLog.job_id, (await row(k)).id));
const passedCheck = { name: "test" as const, command: "bun run test", exitCode: 0, startedAt: new Date(NOW).toISOString(), durationMs: 1200, outputTail: "ok", passed: true };
const verified = (k: string, sha: string) =>
  db.insert(jobEvidence).values({ job_key: k, sha, attempt: 1, repo: REPO, clean: true, producer: "agent", source: "package", checks: [passedCheck], event_id: `md-evidence-${k}-${sha}`, recorded_at: new Date() });

try {
  // Policy: defaults when unset; owner checks and validation live in repositories-regressions.
  assert.deepEqual(resolvePolicy(await readRepoSettings(db), REPO), DEFAULT_POLICY, "an unset repo is off with the defaults");
  await writeRepoAutonomy(db, { repo: REPO, autonomy: "trial" }, OWNER, new Date());
  assert.deepEqual(resolvePolicy(await readRepoSettings(db), REPO), { ...DEFAULT_POLICY, autonomy: "trial" });
  await db.update(repoSettings).set({ required_reviewers: [] }).where(eq(repoSettings.repo, REPO));
  assert.deepEqual(resolvePolicy(await readRepoSettings(db), REPO).requiredReviewers, [], "the repo's required reviewers reach its policy");
  await db.update(repoSettings).set({ required_reviewers: ["bugbot", "retired-bot"] }).where(eq(repoSettings.repo, REPO));
  assert.deepEqual(resolvePolicy(await readRepoSettings(db), REPO), { autonomy: "trial", requiredReviewers: ["bugbot"], unknownReviewers: ["retired-bot"] }, "a saved reviewer this build cannot read is kept apart, not dropped");
  await db.update(repoSettings).set({ required_reviewers: ["bugbot"] }).where(eq(repoSettings.repo, REPO));

  // Ingest: the pr report's assessment lands on the job and stays in the event.
  const INGEST = await insert("INGEST", { stage: "verifying", stage_at: new Date(Date.now() - 60_000) });
  const session = `merge-regress-session-${stamp}`;
  const stage = (n: number, body: Record<string, unknown>) =>
    eventSchema.parse({ kind: "stage", sessionId: session, eventId: `${session}-${n}`, at: Date.now() - 50_000 + n * 1000, jobKey: INGEST, branch: `factory/${INGEST}`, ...body });
  await ingest(db, [stage(1, { ...prReport, prUrl: prUrl(0), assessment: assessment() })]);
  assert.deepEqual((await row(INGEST)).merge_assessment, assessment(), "the job keeps the assessment");
  const [stored] = await db.select().from(events).where(eq(events.event_id, `${session}-1`));
  assert.deepEqual((stored!.payload as { assessment: unknown }).assessment, assessment(), "and so does the event");
  await ingest(db, [stage(2, { stage: "implementing", summary: "conflict" })]);
  assert.deepEqual((await row(INGEST)).merge_assessment, assessment(), "another stage leaves it");
  const second = { ...unsure("The sort order is a guess."), notes: "Look at the sort order." };
  await ingest(db, [stage(3, { ...prReport, prUrl: prUrl(0), assessment: second })]);
  assert.deepEqual((await row(INGEST)).merge_assessment, second, "the latest pr report wins");
  const old = legacy({ recommendation: "handover", checks: { ...legacy().checks, proven: { ok: false, note: "No test." } } });
  await ingest(db, [stage(6, { ...prReport, prUrl: prUrl(0), assessment: old })]);
  assert.deepEqual((await row(INGEST)).merge_assessment, unsure("Proven: No test."), "a six-check report is stored in the current shape");
  const [storedOld] = await db.select().from(events).where(eq(events.event_id, `${session}-6`));
  assert.deepEqual((storedOld!.payload as { assessment: unknown }).assessment, old, "while its event keeps what the agent sent");
  await ingest(db, [stage(7, { ...prReport, prUrl: prUrl(0), assessment: second })]);
  await ingest(db, [stage(8, { stage: "implementing", summary: "again" }), stage(9, { ...prReport, prUrl: prUrl(0) })]);
  assert.equal((await row(INGEST)).merge_assessment, null, "a pr report without one clears it");
  await ingest(db, [stage(10, { ...prReport, prUrl: prUrl(0), headSha: "c0ffee1", assessment: { ...assessment(), headSha: "forged" } })]);
  assert.deepEqual((await row(INGEST)).merge_assessment, { ...assessment(), headSha: "c0ffee1" }, "the commit is the reporter's, never the agent's");
  assert.equal(parseAssessment((await row(INGEST)).merge_assessment)?.headSha, "c0ffee1", "and reaches the decision");
  await ingest(db, [stage(11, { ...prReport, prUrl: prUrl(0), assessment: { ...assessment(), headSha: "forged" } })]);
  assert.deepEqual((await row(INGEST)).merge_assessment, assessment(), "a report without one stores none");

  // The runner pass, against stubbed GitHub and Linear.
  hosts.wake = async (job) => {
    throw new Error(`woke ${job.key}`);
  };
  const heads = new Map<string, string>();
  const calls: string[] = [];
  const bases = new Map<string, string>();
  github.pullDetail = async (url) => (calls.push(`detail ${url}`), { state: "open", mergeable: "mergeable", headSha: heads.get(url) ?? "h1", baseRef: bases.get(url) ?? "main", defaultBranch: "main" });
  github.pullFiles = async () => (calls.push("files"), [{ path: "src/list.tsx", additions: 5, deletions: 1 }]);
  let checks: "success" | "pending" = "success";
  let reviewRuns: Record<Reviewer, ReviewRun> = { bugbot: { state: "reviewed" }, kody: KODY_NONE };
  github.checkState = async () => (calls.push("checks"), { checks, reviewRuns });
  github.readReviews = async (_url, runs, reviewers) => (calls.push(`reviews ${reviewers.join(",")}`), Object.fromEntries(reviewers.map((r) => [r, { ...runs[r], findings: [] }])));
  const kodyAsked: string[] = [];
  github.startKodyReview = async (url, headSha) => (kodyAsked.push(`${url} ${headSha}`), "created");
  const labels = new Map<string, string[]>();
  SOURCES.linear.labels = async (job) => (calls.push(`labels ${job.key}`), labels.get(job.key) ?? ["factory"]);
  const commented: string[] = [];
  github.upsertComment = async (url) => (commented.push(`pr ${url}`), "created");
  SOURCES.linear.note = async (job) => void commented.push(`note ${job.key}`);
  // auto-merge-regressions covers the merge itself; here the head always moves away first.
  github.mergeCandidate = async () => ({ state: "open", headSha: "moved", baseRef: "main", title: "t", number: 1, commits: 1, mergeCommitSha: null, mergedByBot: false });

  const at = (minutes: number) => NOW + minutes * 60_000;
  const prEvent = (k: string) => `merge-regress-pr-${k}`;
  const GOOD = await insert("GOOD", { stage: "pr", pr_url: prUrl(1), stage_event_id: prEvent("GOOD"), merge_assessment: assessment() });
  const ASLEEP = await insert("ASLEEP", { stage: "pr", pr_url: prUrl(2), sandbox_id: null, sandbox_snapshot: "im-snap-merge", merge_assessment: assessment() });
  const LABELED = await insert("LABELED", { stage: "pr", pr_url: prUrl(3), merge_assessment: assessment() });
  const OFF = await insert("OFF", { stage: "pr", pr_url: prUrl(4), repo: OFF_REPO });
  const CODEX = await insert("CODEX", { stage: "pr", pr_url: prUrl(5), provider: "codex", merge_assessment: assessment() });
  const WORKING = await insert("WORKING", { stage: "implementing", pr_url: prUrl(6) });
  const UNCOUNTED = await insert("UNCOUNTED", { stage: "pr", pr_url: prUrl(7), provider: "codex", merge_assessment: assessment() });
  const UNPRICED = await insert("UNPRICED", { stage: "pr", pr_url: prUrl(8), provider: "codex", merge_assessment: assessment() });
  const PRICEY = await insert("PRICEY", { stage: "pr", pr_url: prUrl(9), provider: "codex", merge_assessment: assessment() });
  labels.set(LABELED, ["factory", "review"]);
  for (const k of [GOOD, ASLEEP, LABELED, CODEX, UNCOUNTED, UNPRICED, PRICEY]) await verified(k, "h1");
  for (const k of [GOOD, ASLEEP, LABELED]) await db.insert(runs).values(usageRun(k));
  await db.insert(runs).values(usageRun(CODEX, "gpt-6.1-sol"));
  await db.insert(runs).values(usageRun(UNPRICED, "gpt-9-nova"));
  // 1M output tokens of gpt-6-astra: $50. Spend never stops a merge.
  await db.insert(runs).values(usageRun(PRICEY, "gpt-6-astra", { output: 1_000_000 }));
  const only = { only: [GOOD, ASLEEP, LABELED, OFF, CODEX, WORKING, UNCOUNTED, UNPRICED, PRICEY] };

  const first = await decideMerges({ ...only, now: at(0) });
  assert.deepEqual(
    Array.isArray(first) ? [...first].sort() : first,
    [`${GOOD}:merge`, `${ASLEEP}:merge`, `${LABELED}:handover`, `${OFF}:handover`, `${CODEX}:merge`, `${UNCOUNTED}:merge`, `${UNPRICED}:merge`, `${PRICEY}:merge`].sort(),
  );
  const good = (await row(GOOD)).merge_decision!;
  assert.deepEqual(
    { ...good, evaluatedAt: undefined, comments: undefined },
    {
      comments: undefined,
      outcome: "merge",
      reasons: [],
      autonomy: "trial",
      headSha: "h1",
      headSeenAt: new Date(at(0)).toISOString(),
      stageEventId: prEvent("GOOD"),
      evaluatedAt: undefined,
      evidence: { state: "verified", sha: "h1", passed: 1, total: 1, producer: "agent" },
      review: {
        headSha: "h1",
        fileCount: 1,
        files: [{ path: "src/list.tsx", additions: 5, deletions: 1 }],
        reviewers: [{ reviewer: "bugbot", state: "reviewed", open: { critical: 0, high: 0, medium: 0, low: 0, unrated: 0 }, resolved: 0 }],
        dismissed: [],
      },
    },
  );
  assert.deepEqual((await row(ASLEEP)).sandbox_snapshot, "im-snap-merge", "a hibernated job is decided on GitHub alone and stays asleep");
  assert.deepEqual((await row(LABELED)).merge_decision!.reasons, ['イシューに "review" ラベルが付いています。']);
  assert.deepEqual((await row(OFF)).merge_decision, { outcome: "handover", reasons: [], autonomy: "off", headSha: null, headSeenAt: null, stageEventId: null, evaluatedAt: new Date(at(0)).toISOString() });
  assert.ok(!calls.some((c) => c.includes(prUrl(4)) || c.includes(OFF)), "an off repo asks neither GitHub nor Linear");
  assert.deepEqual((await row(CODEX)).merge_decision!.reasons, [], "a Codex run merges like Claude");
  assert.deepEqual((await row(UNCOUNTED)).merge_decision!.reasons, [], "a Codex run with no usage recorded merges: cost is measured, not a limit");
  assert.deepEqual((await row(UNPRICED)).merge_decision!.reasons, [], "and so does one on a model with no price");
  assert.deepEqual((await row(PRICEY)).merge_decision!.reasons, [], "and one that spent $50");
  assert.equal((await row(WORKING)).merge_decision, null, "only jobs in pr");
  const [goodAudit] = await auditsOf(GOOD);
  assert.deepEqual([goodAudit!.action, goodAudit!.actor, goodAudit!.head_sha, goodAudit!.detail], ["merge_decided", "factory", "h1", "Would merge (trial)"]);

  // Unchanged: only the head is read, nothing is stored or audited.
  calls.length = 0;
  assert.deepEqual(await decideMerges({ ...only, now: at(2) }), []);
  assert.ok(calls.every((c) => c.startsWith("detail ")), JSON.stringify(calls));
  assert.equal((await auditsOf(GOOD)).length, 1);
  assert.equal((await row(GOOD)).merge_decision!.evaluatedAt, new Date(at(0)).toISOString());

  // A stale decision is evaluated again, but the same outcome is not audited again.
  assert.deepEqual(await decideMerges({ ...only, now: at(0) + RECHECK_MS + 1 }), []);
  assert.equal((await row(GOOD)).merge_decision!.evaluatedAt, new Date(at(0) + RECHECK_MS + 1).toISOString(), "the re-read is stored");
  assert.equal((await auditsOf(GOOD)).length, 1, "but not audited");

  // A new head: recomputed, pending while checks run, then a handover once they time out.
  heads.set(prUrl(1), "h2");
  await verified(GOOD, "h2");
  checks = "pending";
  const t1 = at(30);
  assert.deepEqual(await decideMerges({ only: [GOOD], now: t1 }), [`${GOOD}:pending`]);
  const moved = (await row(GOOD)).merge_decision!;
  assert.deepEqual([moved.headSha, moved.headSeenAt, moved.reasons], ["h2", new Date(t1).toISOString(), ["待機中: チェック"]]);
  assert.deepEqual(await decideMerges({ only: [GOOD], now: t1 + 5 * 60_000 }), [], "pending is read every pass, with no new audit while it holds");
  assert.equal((await row(GOOD)).merge_decision!.headSeenAt, new Date(t1).toISOString(), "the timeout runs from when the head was first seen");
  assert.deepEqual(await decideMerges({ only: [GOOD], now: t1 + 61 * 60_000 }), [`${GOOD}:handover`]);
  assert.deepEqual((await row(GOOD)).merge_decision!.reasons, ["60 分以内に終わりませんでした: チェック"]);
  assert.equal((await auditsOf(GOOD)).length, 3);

  // Autonomy and a new report both force a fresh decision.
  checks = "success";
  await writeRepoAutonomy(db, { repo: REPO, autonomy: "auto" }, OWNER, new Date());
  assert.deepEqual(await decideMerges({ only: [LABELED], now: at(40) }), [`${LABELED}:handover`], "the review label still holds under auto");
  assert.equal((await row(LABELED)).merge_decision!.autonomy, "auto");
  await db.update(jobs).set({ stage_event_id: "merge-regress-new-report" }).where(eq(jobs.key, GOOD));
  assert.deepEqual(await decideMerges({ only: [GOOD], now: t1 + 62 * 60_000 }), [`${GOOD}:merge`]);
  assert.deepEqual((await row(GOOD)).merge_decision!.reasons, []);

  await writeRepoAutonomy(db, { repo: KODY_REPO, autonomy: "trial" }, OWNER, new Date());
  await db.update(repoSettings).set({ required_reviewers: ["kody"] }).where(eq(repoSettings.repo, KODY_REPO));
  const KODY = await insert("KODY", { stage: "pr", pr_url: prUrl(10), repo: KODY_REPO, merge_assessment: assessment() });
  await verified(KODY, "h1");
  reviewRuns = { bugbot: { state: "reviewed" }, kody: { state: "skipped", why: "Kody skipped the head" } };
  calls.length = 0;
  assert.deepEqual(await decideMerges({ only: [KODY], now: at(70) }), [`${KODY}:pending`]);
  assert.deepEqual((await row(KODY)).merge_decision!.reasons, ["待機中: Kody"]);
  assert.deepEqual(kodyAsked, [`${prUrl(10)} h1`], "asked for the head it skipped");
  assert.ok(calls.includes("reviews kody"), `only the reviewers the repo requires are read: ${JSON.stringify(calls)}`);
  bases.set(prUrl(10), "feature");
  assert.deepEqual(await decideMerges({ only: [KODY], now: at(71) }), []);
  assert.equal(kodyAsked.length, 1, "a PR into another branch is not asked");
  bases.delete(prUrl(10));
  reviewRuns = { bugbot: { state: "reviewed" }, kody: { state: "reviewed" } };
  assert.deepEqual(await decideMerges({ only: [KODY], now: at(72) }), [`${KODY}:merge`], "Kody's review in, the PR would merge");
  assert.equal(kodyAsked.length, 1);
  await db.update(repoSettings).set({ required_reviewers: ["bugbot"] }).where(eq(repoSettings.repo, KODY_REPO));
  reviewRuns = { bugbot: { state: "reviewed" }, kody: { state: "skipped", why: "Kody skipped the head" } };
  calls.length = 0;
  await decideMerges({ only: [KODY], now: at(72) + RECHECK_MS + 1 });
  assert.equal(kodyAsked.length, 1, "a repo that doesn't require Kody never asks it");
  assert.ok(calls.includes("reviews bugbot"), JSON.stringify(calls));

  await db.update(repoSettings).set({ required_reviewers: ["kody"] }).where(eq(repoSettings.repo, KODY_REPO));
  const readDetail = github.pullDetail;
  const changedBeforeRequest = [{ headSha: "h2" }, { baseRef: "feature" }, { state: "closed" }] as const;
  let lastRace = KODY;
  for (const [i, change] of changedBeforeRequest.entries()) {
    lastRace = await insert(`KODYRACE${i}`, { stage: "pr", pr_url: prUrl(20 + i), repo: KODY_REPO, merge_assessment: assessment() });
    await verified(lastRace, "h1");
    let reads = 0;
    github.pullDetail = async (url) => {
      const detail = await readDetail(url);
      return ++reads === 1 ? detail : { ...detail, ...change };
    };
    const askedBefore: number = kodyAsked.length;
    await decideMerges({ only: [lastRace], now: at(80) });
    assert.equal(reads, 2, "the PR is checked again immediately before requesting Kody");
    assert.equal(kodyAsked.length, askedBefore, "a changed head, changed base or closed PR receives no stale request");
  }
  github.pullDetail = readDetail;
  const askedBefore: number = kodyAsked.length;
  await decideMerges({ only: [lastRace], now: at(81) });
  assert.equal(kodyAsked.length, askedBefore + 1, "the next eligible evaluation can request the current head");

  // A job that left pr meanwhile keeps no decision written for the old report.
  github.pullDetail = async (url) => {
    await db.update(jobs).set({ stage: "implementing", stage_event_id: "merge-regress-conflict" }).where(eq(jobs.pr_url, url));
    return { state: "open", mergeable: "mergeable", headSha: "h3", baseRef: "main", defaultBranch: "main" };
  };
  const before = (await row(ASLEEP)).merge_decision;
  assert.deepEqual(await decideMerges({ only: [ASLEEP], now: at(50) }), []);
  assert.deepEqual((await row(ASLEEP)).merge_decision, before, "the guarded update skips it");

  console.log("merge decision regressions passed");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  const ids = (await db.select({ id: jobs.id }).from(jobs).where(like(jobs.id, `${jobId("linear", "merge-regress-")}%`))).map((j) => j.id);
  if (ids.length > 0) await db.delete(auditLog).where(inArray(auditLog.job_id, ids));
  if (keys.length > 0) await db.delete(events).where(inArray(events.job_key, keys));
  if (keys.length > 0) await db.delete(jobEvidence).where(inArray(jobEvidence.job_key, keys));
  if (keys.length > 0) await db.delete(runs).where(inArray(runs.job_key, keys));
  await db.delete(jobs).where(like(jobs.id, `${jobId("linear", "merge-regress-")}%`));
  await db.delete(repoSettings).where(inArray(repoSettings.repo, [REPO, OFF_REPO, KODY_REPO]));
  process.exit(process.exitCode ?? 0);
}
