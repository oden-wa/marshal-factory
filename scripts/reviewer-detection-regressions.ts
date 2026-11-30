import "./test-guard";
import assert from "node:assert/strict";
import { pullsClient } from "../lib/github/pulls";
import { serve } from "./serve";

const bugbot = { name: "Cursor Bugbot", status: "queued", conclusion: null };
const kody = { name: "Kody Code Review", status: "completed", conclusion: "skipped", app: { slug: "kody-ai" } };
let runs: unknown[] = [];
const stub = await serve(0, async (request) => {
  switch (new URL(request.url).pathname) {
    case "/repos/o/r/pulls/7":
      return Response.json({ state: "open", merged_at: null, closed_at: null, head: { sha: "recipe-head" } });
    case "/repos/o/r/commits/recipe-head/check-runs":
      return Response.json({ total_count: runs.length, check_runs: runs });
    case "/repos/o/r/commits/recipe-head/status":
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
  const detect = () => client.reviewersRan("https://github.com/o/r/pull/7");
  assert.deepEqual(await detect(), [], "a head with no check runs has no detected reviewer");
  runs = [{ ...kody, app: { slug: "other-app" } }, { ...kody, name: "Kody Report" }, { ...kody, app: null }];
  assert.deepEqual(await detect(), [], "Kody must have both the exact check name and the right app identity");
  runs = [bugbot];
  assert.deepEqual(await detect(), ["bugbot"], "a queued check proves Bugbot is present");
  runs = [kody];
  assert.deepEqual(await detect(), ["kody"], "a skipped check proves Kody is present");
  runs = [{ ...kody, conclusion: "neutral" }, bugbot, kody];
  assert.deepEqual(await detect(), ["bugbot", "kody"], "a neutral Kody check also counts and repeated checks do not duplicate reviewers");
  runs = [{ ...kody, conclusion: "neutral" }];
  assert.deepEqual(await detect(), ["kody"], "neutral alone proves Kody is present");
} finally {
  await stub.close();
}

console.log("reviewer detection regressions passed");
