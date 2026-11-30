import type { ReviewSummary } from "@/lib/merge-decision";
import { REVIEWER_LABELS } from "@/lib/reviewers";

type ReviewerLine = ReviewSummary["reviewers"][number];

/** One required reviewer's state in the Inbox, with the findings that still block the merge. */
export function reviewerLine({ reviewer, state, why, open, resolved }: ReviewerLine) {
  const label = REVIEWER_LABELS[reviewer];
  const blocking = open.critical + open.high + open.medium + open.unrated;
  const blockers = blocking > 0 ? ` · ${blocking} unresolved blocking finding${blocking === 1 ? "" : "s"}` : "";
  const tone = blocking > 0 ? "text-destructive" : "text-muted-foreground";
  switch (state) {
    case "pending":
      return { text: `${label} hasn't finished its review${blockers}.`, tone };
    case "skipped":
      return { text: `${label} skipped this commit${blockers}.`, tone };
    case "failed": {
      const findings = blocking > 0 ? `${blockers} in the threads read` : " · no unresolved blocking findings in the threads read";
      return { text: `${label} didn't complete its review${why ? ` (${why})` : ""}${findings}.`, tone: blocking > 0 ? "text-destructive" : "text-warning" };
    }
    case "reviewed": {
      const counts = [
        open.critical && `${open.critical} critical`,
        open.high && `${open.high} high`,
        open.medium && `${open.medium} medium`,
        open.low && `${open.low} low`,
        open.unrated && `${open.unrated} unrated`,
      ].filter(Boolean);
      const closed = resolved ? ` · ${resolved} resolved` : "";
      if (counts.length === 0) return { text: `${label}: no open findings${closed}`, tone: "text-success" };
      return { text: `${label}: ${counts.join(", ")} unresolved${closed}`, tone };
    }
    default: {
      const never: never = state;
      throw new Error(`unknown review state ${String(never)}`);
    }
  }
}
