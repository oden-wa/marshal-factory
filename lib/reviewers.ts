// The review bots a repo may require before the factory merges its PRs on its own. A reviewer is
// selectable only once the gate can read it: add its name here together with its reader.

export const REVIEWERS = ["bugbot"] as const;
export type Reviewer = (typeof REVIEWERS)[number];

export const REVIEWER_LABELS: Record<Reviewer, string> = { bugbot: "Bugbot" };

export const isReviewer = (value: string): value is Reviewer => (REVIEWERS as readonly string[]).includes(value);

export type Severity = "critical" | "high" | "medium" | "low";

export type ReviewFinding = {
  /** The review thread's id. */
  id: string;
  /** Null when the reviewer posted no severity badge. */
  severity: Severity | null;
  /** The reviewer's own category (Bug, Security, ...), when it gives one. */
  category: string | null;
  /** Not yet resolved, by the reviewer's own rule for what resolves a thread. */
  open: boolean;
  where: { path: string; line: number | null; outdated: boolean };
};

/**
 * A reviewer's run on the head and every finding it has on the PR. Findings ride along in every
 * state: a thread stays open across pushes, so a new run still pending (or failed) must not hide
 * what the last one found.
 */
export type ReviewerReport = { findings: ReviewFinding[] } & (
  | { state: "pending"; why: string }
  | { state: "failed"; why: string }
  | { state: "reviewed" }
);

/** Whether an open finding stops the merge. Bugbot: anything but Low. */
export function blocks(reviewer: Reviewer, finding: ReviewFinding): boolean {
  switch (reviewer) {
    case "bugbot":
      return finding.open && finding.severity !== "low";
    default: {
      const never: never = reviewer;
      throw new Error(`unknown reviewer ${String(never)}`);
    }
  }
}
