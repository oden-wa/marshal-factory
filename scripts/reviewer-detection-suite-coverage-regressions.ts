import "./test-guard";
import assert from "node:assert/strict";
import { pullsClient } from "../lib/github/pulls";
import { serve } from "./serve";

const sha = "a".repeat(40);
const head = { sha, ref: "factory/onboarding", repo: { full_name: "o/r" } };
const setup = { number: 7, base: { repo: { id: 123 } } };
const other = { ...setup, number: 8 };
const ci = { name: "CI", status: "completed", conclusion: "success" };
const kody = { name: "Kody Code Review", status: "completed", conclusion: "skipped", app: { slug: "kody-ai" }, pull_requests: [setup] };
const bugbot = { name: "Cursor Bugbot", status: "completed", conclusion: "neutral", pull_requests: [setup] };
const visibleRuns = [
  ci, { ...ci, conclusion: "failure" },
  ...Array.from({ length: 98 }, (_, i) => ({ ...ci, name: `CI ${i + 1}` })),
  { ...bugbot, pull_requests: [other] }, kody,
];
const recentSuites = Array.from({ length: 1000 }, (_, i) => ({
  id: 1001 - i,
  runs: visibleRuns.slice(i, i + 1),
}));
const suites = [...recentSuites, { id: 1, runs: [bugbot] }];
let listedSuites = suites;
let suiteReply: (() => Response) | undefined;
let suiteRequests = 0;
let reportedRunTotal: number | undefined;
let secondPageTotal: number | undefined;

function pageOf<T>(url: URL, items: T[]) {
  const page = Number(url.searchParams.get("page") ?? 1);
  const perPage = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
  return items.slice((page - 1) * perPage, page * perPage);
}

const stub = await serve(0, async (request) => {
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/repos/o/r/pulls/7":
      return Response.json({ ...setup, state: "open", merged_at: null, closed_at: null, head });
    case `/repos/o/r/commits/${sha}/check-runs`: {
      const visible = listedSuites.slice(0, 1000).flatMap(({ id, runs }) =>
        runs.map((run) => ({ ...run, id, check_suite: { id }, completed_at: new Date(id * 1000).toISOString() })),
      );
      const runs = url.searchParams.get("filter") === "all"
        ? visible : visible.filter(({ name }, i) => visible.findIndex((run) => run.name === name) === i);
      const pageTotal = url.searchParams.get("page") === "2" ? secondPageTotal : undefined;
      return Response.json({
        total_count: pageTotal ?? reportedRunTotal ?? runs.length,
        check_runs: pageTotal === 100 ? [] : pageOf(url, runs),
      });
    }
    case `/repos/o/r/commits/${sha}/check-suites`:
      suiteRequests++;
      return suiteReply?.() ?? Response.json({
        total_count: listedSuites.length,
        check_suites: pageOf(url, listedSuites).map(({ id }) => ({ id, head_sha: sha })),
      });
    case `/repos/o/r/commits/${sha}/status`:
      return Response.json({ state: "pending", total_count: 0, statuses: [] });
    default:
      return new Response(null, { status: 404 });
  }
});

try {
  const client = pullsClient({
    api: `http://localhost:${stub.port}`,
    tokens: { get: async () => "stub-token", evict: () => undefined },
  });
  const detect = () => client.reviewersRan("https://github.com/o/r/pull/7", head);

  assert.deepEqual(await detect(), { ran: ["kody"], complete: false, limit: "suites" }, "all visible run pages still omit the setup PR's Bugbot in the oldest suite");
  assert.equal(suiteRequests, 1, "one suite request is enough to detect truncated coverage");
  assert.deepEqual(await client.commitChecks("o/r", sha), { checks: "success", failed: [] }, "ordinary CI uses the latest run without suite coverage checks");
  assert.equal(suiteRequests, 1);

  listedSuites = [{ id: 1002, runs: [bugbot] }, ...suites];
  assert.deepEqual(await detect(), { ran: ["bugbot", "kody"], complete: false, limit: "suites" }, "truncated coverage never discards a genuine visible Bugbot run");

  listedSuites = recentSuites;
  assert.deepEqual(await detect(), { ran: ["kody"], complete: true }, "exactly 1,000 suites fit inside the run listing");
  for (const missingCoverage of [
    () => new Response(null, { status: 503 }),
    () => Response.json({ total_count: "1000", check_suites: [{ id: 1001 }] }),
    () => Response.json({ total_count: 1000, check_suites: [] }),
    () => Response.json({ total_count: 0, check_suites: [] }),
  ]) {
    suiteReply = missingCoverage;
    assert.deepEqual(await detect(), { ran: ["kody"], complete: false }, "unverifiable suite coverage retains the detected reviewer without certifying absence");
  }
  suiteReply = undefined;
  const measured = suiteRequests;
  secondPageTotal = 100;
  assert.deepEqual(await detect(), { ran: [], complete: false }, "a shrinking total can hide both an earlier page item and the real second page");
  assert.equal(suiteRequests, measured, "the suite count cannot certify an unstable listing");
  secondPageTotal = undefined;
  assert.deepEqual(await detect(), { ran: ["kody"], complete: true }, "a stable retry recovers the previously hidden reviewer");
  const measuredAfterRetry = suiteRequests;
  reportedRunTotal = visibleRuns.length - 1;
  assert.deepEqual(await detect(), { ran: ["kody"], complete: false }, "a run listing larger than its reported total cannot certify absence");
  assert.equal(suiteRequests, measuredAfterRetry, "the suite count cannot certify a contradictory run listing");

  reportedRunTotal = visibleRuns.length + 1;
  assert.deepEqual(await detect(), { ran: ["kody"], complete: false }, "a short run listing does not certify absence even if suites fit");
  assert.equal(suiteRequests, measuredAfterRetry, "an incomplete run listing does not need a suite request");

  listedSuites = [...recentSuites.slice(0, 102), ...recentSuites.slice(102).map((suite) => ({ ...suite, runs: [ci] }))];
  reportedRunTotal = 1001;
  assert.deepEqual(await detect(), { ran: ["kody"], complete: false, limit: "runs" }, "running out of pages is distinct from a short listing");
  assert.equal(suiteRequests, measuredAfterRetry, "an exhausted run listing does not need a suite request");
  secondPageTotal = 1002;
  assert.deepEqual(await detect(), { ran: ["kody"], complete: false, limit: "runs" }, "exhausting the page budget requires manual confirmation even when the total changed");
  assert.equal(suiteRequests, measuredAfterRetry);
  secondPageTotal = undefined;

  reportedRunTotal = undefined;
  listedSuites = [];
  assert.deepEqual(await detect(), { ran: [], complete: true }, "a verified empty history can still settle absence");
} finally {
  await stub.close();
}

console.log("reviewer detection suite coverage regressions passed");
