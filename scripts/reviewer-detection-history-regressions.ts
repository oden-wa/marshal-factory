import "./test-guard";
import assert from "node:assert/strict";
import { pullsClient } from "../lib/github/pulls";
import { serve } from "./serve";

const sha = "a".repeat(40);
const head = { sha, ref: "factory/onboarding", repo: { full_name: "o/r" } };
const setup = { number: 7, base: { repo: { id: 123 } } };
const other = { ...setup, number: 8 };
const bugbot = { name: "Cursor Bugbot", status: "completed" };
const ci = { name: "CI", status: "completed", conclusion: "success" };
const latest = [
  { ...bugbot, conclusion: "success", pull_requests: [other] },
  { name: "Kody Code Review", status: "completed", conclusion: "skipped", app: { slug: "kody-ai" }, pull_requests: [other] },
  ci,
];
const history = [
  ...latest,
  ...Array.from({ length: 97 }, () => ({ ...ci, conclusion: "failure" })),
  { ...bugbot, conclusion: "neutral", pull_requests: [setup] },
];
let historyTotal: number | string = history.length;

const stub = await serve(0, async (request) => {
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/repos/o/r/pulls/7":
      return Response.json({ ...setup, state: "open", merged_at: null, closed_at: null, head });
    case `/repos/o/r/commits/${sha}/check-runs`: {
      const all = url.searchParams.get("filter") === "all";
      const runs = all ? history : latest;
      const page = Number(url.searchParams.get("page") ?? 1);
      const perPage = Number(url.searchParams.get("per_page") ?? 30);
      return Response.json({ total_count: all ? historyTotal : latest.length, check_runs: runs.slice((page - 1) * perPage, page * perPage) });
    }
    case `/repos/o/r/commits/${sha}/check-suites`:
      return Response.json({ total_count: 1, check_suites: [{ id: 1 }] });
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

  assert.deepEqual(await detect(), { ran: ["bugbot"], complete: true }, "the setup PR counts its older check on a later history page, not another PR's checks");
  assert.deepEqual(await client.commitChecks("o/r", sha), { checks: "success", failed: [] }, "ordinary CI ignores failed historical runs hidden from the latest listing");

  historyTotal = history.length + 1;
  assert.deepEqual(await detect(), { ran: ["bugbot"], complete: false }, "a history shorter than its reported total is incomplete even if a reviewer was found");
  historyTotal = "invalid";
  await assert.rejects(detect, { name: "ZodError" }, "a malformed history cannot be reported as complete");
} finally {
  await stub.close();
}

console.log("reviewer detection history regressions passed");
