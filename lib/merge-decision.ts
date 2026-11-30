import { z } from "zod";
import { DISMISSAL_KINDS, type Dismissal, type MergeAssessment } from "./assessment";
import { headEvidenceSchema, notVerifiedWhy, shortSha, type HeadEvidence } from "./evidence";
import { REVIEWERS, REVIEWER_LABELS, SEVERITIES, blocks, undismissable, type Reviewer, type ReviewerReport, type ReviewFinding, type Severity } from "./reviewers";
import { uiFiles } from "./screenshots";

// Whether a factory PR would merge on its own. The agent recommends merge unless it isn't confident
// (lib/assessment.ts); the runner enforces factual hard limits that no recommendation overrides. Pure, so the runner pass and the
// regressions share it.

export const AUTONOMY_LEVELS = ["off", "trial", "auto"] as const;
export const autonomySchema = z.enum(AUTONOMY_LEVELS);
export type Autonomy = z.infer<typeof autonomySchema>;

export const AUTONOMY_LABELS: Record<Autonomy, string> = { off: "Off", trial: "Trial", auto: "Merge when confident" };

export const CHECKS_TIMEOUT_MS = 60 * 60_000;
/** How long a head with no check run and no status may wait for CI to start before it counts as having none. */
export const DEFAULT_NO_CI_GRACE_MS = 5 * 60_000;
export const REVIEW_LABEL = "review";

/**
 * A reviewer the repo does not require is neither awaited nor held against the PR. A saved name this
 * build cannot read (unknownReviewers) hands the PR over rather than letting it merge unreviewed.
 */
export type RepoPolicy = { autonomy: Autonomy; requiredReviewers: Reviewer[]; unknownReviewers: string[] };
export const DEFAULT_POLICY: RepoPolicy = { autonomy: "off", requiredReviewers: ["bugbot"], unknownReviewers: [] };

export const MERGE_OUTCOMES = ["merge", "handover", "pending"] as const;
export type MergeOutcome = (typeof MERGE_OUTCOMES)[number];

export const MERGE_METHODS = ["squash", "merge", "rebase"] as const;
export type MergeMethod = (typeof MERGE_METHODS)[number];

/** Where a factory merge started: the timer's own decision, or the owner's approval in the inbox or in run detail. */
export const MERGE_VIAS = ["auto", "inbox", "run_detail"] as const;
export type MergeVia = (typeof MERGE_VIAS)[number];

export const WATCH_STATES = ["watching", "green", "expired", "reverted", "revert_failed"] as const;
export type WatchState = (typeof WATCH_STATES)[number];

/** What the factory merged; the post-merge watch reads the base branch at this commit. */
export const factoryMergeSchema = z.object({
  sha: z.string(),
  method: z.enum(MERGE_METHODS),
  at: z.string(),
  base: z.string(),
  title: z.string(),
  /** The PR's commit count; a rebase merge put that many commits on the base. */
  commits: z.number().int().positive(),
  /** Absent on merges recorded before the entry point was kept. */
  via: z.enum(MERGE_VIAS).optional(),
});
export type FactoryMerge = z.infer<typeof factoryMergeSchema>;

export const watchSchema = z.object({
  state: z.enum(WATCH_STATES),
  until: z.string(),
  /** The checks that failed on the base branch. */
  failed: z.array(z.string()),
  revertPr: z.string().nullable(),
  /** Why the revert failed. */
  reason: z.string().nullable(),
});
export type MergeWatch = z.infer<typeof watchSchema>;

/** The most changed files a review summary lists; fileCount still counts them all. */
export const REVIEW_FILE_LIMIT = 100;

const int = z.number().int();

/** What the owner reviews in the inbox: the PR's changed files and its required reviewers' findings at one head. */
export const reviewSchema = z.object({
  headSha: z.string(),
  files: z.array(z.object({ path: z.string(), additions: z.number(), deletions: z.number() })),
  fileCount: int,
  reviewers: z.array(
    z.object({
      reviewer: z.enum(REVIEWERS),
      state: z.enum(["pending", "skipped", "reviewed", "failed"]),
      why: z.string().optional(),
      /** Unresolved findings by severity, the dismissed ones aside; unrated ones carry no severity badge. */
      open: z.object({ critical: int, high: int, medium: int, low: int, unrated: int }),
      resolved: int,
    }),
  ),
  dismissed: z.array(
    z.object({
      reviewer: z.enum(REVIEWERS),
      url: z.string(),
      severity: z.enum(SEVERITIES).nullable(),
      kind: z.enum(DISMISSAL_KINDS),
      reason: z.string(),
      path: z.string(),
      line: z.number().nullable(),
    }),
  ),
});
export type ReviewSummary = z.infer<typeof reviewSchema>;

export const verificationSchema = z.object({
  sha: z.string(),
  at: z.string(),
  state: z.enum(["running", "failed"]),
  reason: z.string().optional(),
});
export type RunnerVerificationRecord = z.infer<typeof verificationSchema>;

/**
 * Whether the runner can settle an unproven head by running the checks itself: it may start, it is
 * running them, it tried and couldn't, or it can't for this job at all.
 */
export type RunnerVerification = { kind: "available" } | { kind: "running" } | { kind: "failed"; reason: string } | { kind: "unavailable"; reason: string };

export const mergeDecisionSchema = z.object({
  outcome: z.enum(MERGE_OUTCOMES),
  reasons: z.array(z.string()),
  autonomy: autonomySchema,
  evaluatedAt: z.string(),
  /** The PR head the decision is about; null when autonomy is off and GitHub was not asked. */
  headSha: z.string().nullable(),
  /** When this head was first seen, so the checks timeout runs from the push, not the latest pass. */
  headSeenAt: z.string().nullable(),
  /** The stage event the decision read the assessment from. */
  stageEventId: z.string().nullable(),
  /** Why GitHub refused the factory's merge of this head; it is not tried again until the head moves. */
  blocked: z.string().optional(),
  /** Written right before the factory asks GitHub to merge, so a crash after the merge is recorded on a later pass. */
  merging: z.object({ headSha: z.string(), method: z.enum(MERGE_METHODS), at: z.string(), via: z.enum(MERGE_VIAS).optional() }).optional(),
  merged: factoryMergeSchema.optional(),
  watch: watchSchema.optional(),
  /** Fingerprints of the decision comments last posted on the PR and in the source. */
  comments: z.object({ pr: z.string().optional(), source: z.string().optional() }).optional(),
  /** The facts the decision read, for the inbox; absent when autonomy is off, which reads none, and on an older row, which the inbox reads afresh. */
  review: reviewSchema.optional().catch(undefined),
  /** Set when the owner approved this head in the inbox or run detail; the merge then skips the agent's and the policy's reasons. */
  approvedBy: z.string().optional(),
  /** What the evidence proved about headSha when the decision read it; absent when autonomy is off or before evidence existed. */
  evidence: headEvidenceSchema.optional(),
  /** The runner's own run of the checks at headSha in the job's sandbox; at most one per head. */
  verification: verificationSchema.optional(),
});
export type MergeDecision = z.infer<typeof mergeDecisionSchema>;

/** `none`: no check run or status reported on the head past the grace period, and the base branch requires none. */
export type CheckState = "success" | "pending" | "failure" | "none";
export type ChangedFile = { path: string; additions: number; deletions: number };

/** What GitHub says about the PR head. */
export type PrFacts = {
  headSha: string;
  mergeable: "mergeable" | "conflicting" | "unknown";
  /** Every check run and commit status on the head, the review bots' aside; pending also when none reported yet, none once the repo has no CI. */
  checks: CheckState;
  /** Each reviewer's report; a required reviewer without one is treated as still pending. */
  reviews: Partial<Record<Reviewer, ReviewerReport>>;
  files: readonly ChangedFile[];
};

export type DecisionInput = {
  policy: RepoPolicy;
  assessment: MergeAssessment | null;
  labels: readonly string[];
  /** Null only when autonomy is off, which never asks GitHub. */
  pr: PrFacts | null;
  headSeenAt: number;
  now: number;
  checksTimeoutMs?: number;
  /** What the evidence for this attempt proves about the PR head; see lib/evidence.ts. */
  evidence: HeadEvidence;
  runner: RunnerVerification;
  /** Why the PR edits what its checks depend on (lib/trusted-checks.ts). Any makes it a handover whatever the evidence says. */
  trustEdits: readonly string[];
  /** Whether the agent had the sandbox's headless browser, so a change to a page can come with screenshots. */
  browser: boolean;
};

/** `verify` is set when only verification at the head stands between the PR and a merge, and the runner may run it. */
export type Decision = { outcome: MergeOutcome; reasons: string[]; verify?: true };

const minutes = (ms: number) => Math.round(ms / 60_000);

export type AcceptedDismissal = Omit<Dismissal, "finding"> & { finding: ReviewFinding };

/**
 * The agent's dismissals the gate accepts, or why it accepts none. Only a merge recommendation
 * dismisses anything. A dismissal for a reviewer the repo doesn't require, or of a finding that
 * doesn't block (low or resolved), is passed over, and one dismissal the agent may not make voids
 * them all. Dismissals made at another commit, or at one the reporter never recorded, void them all too.
 */
export function dismissalsOf(policy: RepoPolicy, assessment: MergeAssessment | null, pr: Pick<PrFacts, "headSha" | "reviews">): { accepted: AcceptedDismissal[]; refused: string[] } {
  const dismissals = assessment?.recommendation === "merge"
    ? [...(assessment.dismissals ?? []).entries()]
        .filter(([, d]) => policy.requiredReviewers.includes(d.reviewer))
        .map(([i, dismissal]) => ({ i, dismissal, finding: pr.reviews[dismissal.reviewer]?.findings.find((f) => f.url === dismissal.finding) }))
        .filter(({ dismissal, finding }) => !finding || blocks(dismissal.reviewer, finding))
    : [];
  if (!assessment || dismissals.length === 0) return { accepted: [], refused: [] };
  if (assessment.headSha !== pr.headSha) {
    const why = assessment.headSha
      ? `エージェントの却下は ${shortSha(assessment.headSha)} の時点のもので、プルリクエストの最新は ${shortSha(pr.headSha)} です。`
      : `エージェントの却下がどのコミットに対するものか記録がありません（プルリクエストの最新は ${shortSha(pr.headSha)}）。`;
    return { accepted: [], refused: [why] };
  }
  const accepted: AcceptedDismissal[] = [];
  const refused: string[] = [];
  for (const { i, dismissal, finding } of dismissals) {
    const label = REVIEWER_LABELS[dismissal.reviewer];
    if (!finding) {
      refused.push(`エージェントが却下した ${i + 1} 件目の指摘が ${label} の指摘に見つかりません。`);
      continue;
    }
    if (accepted.some((a) => a.finding.id === finding.id)) continue;
    if (undismissable(dismissal.reviewer, finding)) {
      const category = finding.category ?? (dismissal.reviewer === "kody" ? "分類なし" : null);
      const what = [category, finding.severity ?? "重要度なし"].filter(Boolean).join("、");
      refused.push(`${label} の指摘（${what}）はオーナーしか却下できません: ${finding.url}`);
      continue;
    }
    accepted.push({ ...dismissal, finding });
  }
  return refused.length > 0 ? { accepted: [], refused } : { accepted, refused };
}

/** Hard limits only; each failure is one plain reason. */
function hardLimits(input: DecisionInput, pr: PrFacts) {
  const reasons: string[] = [];
  if (input.labels.some((l) => l.toLowerCase() === REVIEW_LABEL)) reasons.push(`イシューに "${REVIEW_LABEL}" ラベルが付いています。`);
  if (pr.checks === "failure") reasons.push("最新のコミットでチェックが失敗しました。");
  if (pr.mergeable === "conflicting") reasons.push("プルリクエストがベースブランチとコンフリクトしています。");
  const { accepted, refused } = dismissalsOf(input.policy, input.assessment, pr);
  for (const reviewer of input.policy.requiredReviewers) {
    const report = pr.reviews[reviewer];
    if (!report) continue;
    const label = REVIEWER_LABELS[reviewer];
    if (report.state === "failed") reasons.push(`${label} がレビューを完了しませんでした（${report.why}）。`);
    const open = report.findings.filter((f) => blocks(reviewer, f) && !accepted.some((a) => a.finding.id === f.id));
    if (open.length > 0) reasons.push(`${label} の未解決の指摘（low を除く）が ${open.length} 件あります。`);
  }
  reasons.push(...refused);
  for (const name of input.policy.unknownReviewers) reasons.push(`リポジトリの設定にある必須レビュアー「${name}」を、このファクトリーは読めません。リポジトリの設定を保存し直すと外れます。`);
  return reasons;
}

function agentReasons({ assessment }: DecisionInput) {
  if (!assessment) return ["エージェントが評価を報告しませんでした。"];
  if (assessment.recommendation === "merge") return [];
  return [`エージェントに確信がありません: ${assessment.confidence.reason ?? "引き継ぎを勧めています。"}`];
}

/** A change to a page needs screenshots of it, when the agent had a browser to take them with. */
function screenshotReasons({ assessment, browser }: DecisionInput, pr: PrFacts): string[] {
  if (!browser || !assessment || assessment.screenshots?.length) return [];
  const ui = uiFiles(pr.files.map((f) => f.path));
  if (ui.length === 0) return [];
  const named = ui.slice(0, 3).join(", ") + (ui.length > 3 ? `、ほか ${ui.length - 3} 件` : "");
  return [`プルリクエストが UI ファイル（${named}）を変更していますが、エージェントはスクリーンショットを添付していません。`];
}

/** The verified-at-head limit: what the agent or the runner ran at exactly the PR's head. */
function evidenceReasons({ evidence, runner }: DecisionInput, pr: PrFacts): string[] {
  const head = shortSha(pr.headSha);
  switch (evidence.state) {
    case "verified":
      return [];
    case "no_checks":
      return ["このリポジトリにはチェックが定義されていません。"];
    case "failed":
      return [`${head} でチェックが失敗しました: ${evidence.failed.join(", ")}。`];
    case "missing":
    case "stale":
    case "dirty":
    case "incomplete":
    case "untrusted":
      switch (runner.kind) {
        case "available":
        case "running":
          return [];
        case "failed":
          return [`${head} では未検証です（${notVerifiedWhy(evidence)}）。ファクトリー自身もチェックを実行できませんでした: ${runner.reason}。`];
        case "unavailable":
          return [`${head} では未検証です（${notVerifiedWhy(evidence)}）。${runner.reason}。`];
        default: {
          const never: never = runner;
          throw new Error(`unknown runner verification ${String(never)}`);
        }
      }
    default: {
      const never: never = evidence;
      throw new Error(`unknown evidence state ${String(never)}`);
    }
  }
}

const verificationWait = (pr: PrFacts) => `${shortSha(pr.headSha)} での検証`;

function waitingOn(input: DecisionInput, pr: PrFacts) {
  const waiting: string[] = [];
  if (pr.checks === "pending") waiting.push("チェック");
  for (const reviewer of input.policy.requiredReviewers) {
    const state = pr.reviews[reviewer]?.state ?? "pending";
    if (state === "pending" || state === "skipped") waiting.push(REVIEWER_LABELS[reviewer]);
  }
  if (pr.mergeable === "unknown") waiting.push("GitHub のマージ可否の確認");
  if (evidenceReasons(input, pr).length === 0 && input.evidence.state !== "verified") waiting.push(verificationWait(pr));
  return waiting;
}

/** Off evaluates nothing: the PR is ready for review, with no reasons to give. */
export const OFF_DECISION: Decision = { outcome: "handover", reasons: [] };

export function decideMerge(input: DecisionInput): Decision {
  if (input.policy.autonomy === "off") return OFF_DECISION;
  if (!input.pr) throw new Error("decideMerge needs the PR's facts unless autonomy is off");
  const reasons = [...agentReasons(input), ...hardLimits(input, input.pr), ...screenshotReasons(input, input.pr), ...input.trustEdits, ...evidenceReasons(input, input.pr)];
  if (reasons.length > 0) return { outcome: "handover", reasons };
  const waiting = waitingOn(input, input.pr);
  if (waiting.length > 0) {
    const timeout = input.checksTimeoutMs ?? CHECKS_TIMEOUT_MS;
    if (input.now - input.headSeenAt < timeout) {
      const onlyVerification = waiting.length === 1 && waiting[0] === verificationWait(input.pr) && input.runner.kind === "available";
      return { outcome: "pending", reasons: [`待機中: ${waiting.join("、")}`], ...(onlyVerification && { verify: true as const }) };
    }
    return { outcome: "handover", reasons: [`${minutes(timeout)} 分以内に終わりませんでした: ${waiting.join("、")}`] };
  }
  return { outcome: "merge", reasons: input.pr.checks === "none" ? [noCiReason(input.pr.headSha)] : [] };
}

/** Said on a merge where the factory's evidence at the head stood in for CI. */
export const noCiReason = (headSha: string) => `このリポジトリには CI がないため、${shortSha(headSha)} でのファクトリー自身のチェックを根拠にしています。`;

/** Each required reviewer's line and the accepted dismissals; a reviewer never read shows as pending with nothing found. */
export function reviewSummary(pr: Pick<PrFacts, "headSha" | "files" | "reviews">, policy: RepoPolicy, assessment: MergeAssessment | null): ReviewSummary {
  const { accepted } = dismissalsOf(policy, assessment, pr);
  const dismissedIds = new Set(accepted.map((a) => a.finding.id));
  return {
    headSha: pr.headSha,
    files: pr.files.slice(0, REVIEW_FILE_LIMIT).map(({ path, additions, deletions }) => ({ path, additions, deletions })),
    fileCount: pr.files.length,
    reviewers: policy.requiredReviewers.map((reviewer) => {
      const report = pr.reviews[reviewer] ?? { state: "pending" as const, why: "not read", findings: [] };
      const open = report.findings.filter((f) => f.open && !dismissedIds.has(f.id));
      const count = (severity: Severity | null) => open.filter((f) => f.severity === severity).length;
      return {
        reviewer,
        state: report.state,
        ...("why" in report && { why: report.why }),
        open: { critical: count("critical"), high: count("high"), medium: count("medium"), low: count("low"), unrated: count(null) },
        resolved: report.findings.filter((f) => !f.open).length,
      };
    }),
    dismissed: accepted.map(({ reviewer, kind, reason, finding }) => ({ reviewer, url: finding.url, severity: finding.severity, kind, reason, path: finding.where.path, line: finding.where.line })),
  };
}

/**
 * What still stops a merge the owner approved. Only facts about the PR count: the agent's
 * reasons, the policy's limits and the reviewers' findings are the owner's to overrule.
 */
export function approvalBlockers(pr: Pick<PrFacts, "checks" | "mergeable">): string[] {
  const reasons: string[] = [];
  if (pr.checks === "failure") reasons.push("最新のコミットでチェックが失敗しました。");
  if (pr.checks === "pending") reasons.push("最新のコミットでチェックがまだ実行中です。");
  if (pr.mergeable === "conflicting") reasons.push("プルリクエストがベースブランチとコンフリクトしています。");
  if (pr.mergeable === "unknown") reasons.push("GitHub がプルリクエストを問題なくマージできるか確認しています。");
  return reasons;
}

/** The reason a decision hands over when GitHub refuses the factory's merge. */
export const blockedReason = (detail: string) => `ファクトリーの GitHub App はこのリポジトリでマージできません: ${detail}`;
