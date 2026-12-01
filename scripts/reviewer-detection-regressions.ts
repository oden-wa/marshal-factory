import "./test-guard";
import assert from "node:assert/strict";
import { pullsClient } from "../lib/github/pulls";
import { serve } from "./serve";

const bugbot = { id: 1, name: "Cursor Bugbot", status: "queued", conclusion: null };
const kody = { id: 2, name: "Kody Code Review", status: "completed", conclusion: "skipped", app: { slug: "kody-ai" } };
let runs: unknown[] = [];
let reportedTotal: number | undefined;
let unrelatedStatus: (() => Response) | undefined;
let unrelatedStatusRequests = 0;
const stub = await serve(0, async (request) => {
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/repos/o/r/pulls/7":
      return Response.json({ state: "open", merged_at: null, closed_at: null, head: { sha: "recipe-head" } });
    case "/repos/o/r/commits/recipe-head/check-runs":
      return Response.json({ total_count: reportedTotal ?? runs.length, check_runs: url.searchParams.get("page") === "1" ? runs : [] });
    case "/repos/o/r/commits/recipe-head/check-suites":
      return Response.json({ total_count: 1, check_suites: [{ id: 1 }] });
    case "/repos/o/r/commits/recipe-head/status":
      if (unrelatedStatus) {
        unrelatedStatusRequests++;
        return unrelatedStatus();
      }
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
  const detect = async () => (await client.reviewersRan("https://github.com/o/r/pull/7")).ran;
  assert.deepEqual(await detect(), [], "a head with no check runs has no detected reviewer");
  runs = [{ ...kody, id: 3, app: { slug: "other-app" } }, { ...kody, id: 4, name: "Kody Report" }, { ...kody, id: 5, app: null }];
  assert.deepEqual(await detect(), [], "Kody must have both the exact check name and the right app identity");
  runs = [bugbot];
  assert.deepEqual(await detect(), ["bugbot"], "a queued check proves Bugbot is present");
  runs = [kody];
  assert.deepEqual(await detect(), ["kody"], "a skipped check proves Kody is present");
  runs = [{ ...kody, id: 6, conclusion: "neutral" }, bugbot, kody];
  assert.deepEqual(await detect(), ["bugbot", "kody"], "a neutral Kody check also counts and repeated checks do not duplicate reviewers");
  runs = [{ ...kody, id: 6, conclusion: "neutral" }];
  assert.deepEqual(await detect(), ["kody"], "neutral alone proves Kody is present");
  runs = [bugbot];
  reportedTotal = 2;
  assert.deepEqual(await client.reviewersRan("https://github.com/o/r/pull/7"), { ran: ["bugbot"], complete: false }, "an incomplete check list still reports the reviewer it found");
  reportedTotal = undefined;
  assert.deepEqual(await client.reviewersRan("https://github.com/o/r/pull/7"), { ran: ["bugbot"], complete: true }, "the same detected reviewer can come from a complete list");

  const paginatedStatus = () => Response.json({ state: "success", total_count: 1_000_000, statuses: [{ context: "unrelated CI", state: "success" }] });
  for (const status of [paginatedStatus, () => new Response(null, { status: 503 })]) {
    unrelatedStatus = status;
    runs = [kody];
    reportedTotal = undefined;
    assert.deepEqual(await client.reviewersRan("https://github.com/o/r/pull/7"), { ran: ["kody"], complete: true }, "unrelated statuses do not affect a complete check run list");
    reportedTotal = 2;
    assert.deepEqual(await client.reviewersRan("https://github.com/o/r/pull/7"), { ran: ["kody"], complete: false }, "unrelated statuses cannot make an incomplete check run list complete");
  }
  assert.equal(unrelatedStatusRequests, 0, "reviewer detection never reads commit statuses");

  unrelatedStatus = paginatedStatus;
  reportedTotal = undefined;
  assert.deepEqual(await client.commitChecks("o/r", "recipe-head"), { checks: "pending", failed: [] }, "CI still waits when commit statuses are incomplete");
  assert.ok(unrelatedStatusRequests > 1, "CI still pages commit statuses");
} finally {
  await stub.close();
}

console.log("reviewer detection regressions passed");
