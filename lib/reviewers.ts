// The review bots a repo may require before the factory merges its PRs on its own. A reviewer is
// selectable only once the gate can read it: add its name here together with its reader.

export const REVIEWERS = ["bugbot", "kody"] as const;
export type Reviewer = (typeof REVIEWERS)[number];

export const REVIEWER_LABELS: Record<Reviewer, string> = { bugbot: "Bugbot", kody: "Kody" };

export const isReviewer = (value: string): value is Reviewer => (REVIEWERS as readonly string[]).includes(value);

export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type Severity = (typeof SEVERITIES)[number];

export type ReviewFinding = {
  /** The review thread's id. */
  id: string;
  /** The URL of the thread's first comment. */
  url: string;
  /** Null when the reviewer posted no severity badge. */
  severity: Severity | null;
  /** The reviewer's own category (Bug, Security, ...), when it gives one. */
  category: string | null;
  /** Not yet resolved, by the reviewer's own rule for what resolves a thread. */
  open: boolean;
  where: { path: string; line: number | null; outdated: boolean };
};

/** A reviewer's check run on the head. Skipped is a run that did not review this head. */
export type ReviewRun =
  | { state: "pending"; why: string }
  | { state: "skipped"; why: string }
  | { state: "failed"; why: string }
  | { state: "reviewed" };

/**
 * A reviewer's run on the head and every finding it has on the PR. Findings ride along in every
 * state: a thread stays open across pushes, so a new run still pending (or failed) must not hide
 * what the last one found.
 */
export type ReviewerReport = ReviewRun & { findings: ReviewFinding[] };

/** Whether an open finding stops the merge: anything but Low, so a finding without a badge does too. */
export function blocks(reviewer: Reviewer, finding: ReviewFinding): boolean {
  switch (reviewer) {
    case "bugbot":
    case "kody":
      return finding.open && finding.severity !== "low";
    default: {
      const never: never = reviewer;
      throw new Error(`unknown reviewer ${String(never)}`);
    }
  }
}

/** Whether only the owner may set a blocking finding aside. */
export function undismissable(reviewer: Reviewer, finding: ReviewFinding): boolean {
  switch (reviewer) {
    case "bugbot":
      return finding.severity === null || finding.severity === "high";
    case "kody":
      return finding.severity === null || finding.severity === "critical" || finding.category === null || /^security$/i.test(finding.category);
    default: {
      const never: never = reviewer;
      throw new Error(`unknown reviewer ${String(never)}`);
    }
  }
}
