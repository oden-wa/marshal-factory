import "./test-guard";
import assert from "node:assert/strict";
import { pullsClient } from "../lib/github/pulls";
import { serve } from "./serve";

const sha = "a".repeat(40);
const head = { sha, ref: "factory/onboarding", repo: { full_name: "o/r" } };
const setup = { number: 7, base: { repo: { id: 123 } } };
const other = { ...setup, number: 8 };
const bugbot = { name: "Cursor Bugbot", status: "completed" };
const kody = { id: 2, name: "Kody Code Review", status: "completed", conclusion: "skipped", app: { slug: "kody-ai" } };
const ci = { id: 3, name: "CI", status: "completed", conclusion: "success" };
const latest = [
  { ...bugbot, id: 1, conclusion: "success", pull_requests: [other] },
  { ...kody, pull_requests: [other] },
  ci,
];
const history = [
  ...latest,
  ...Array.from({ length: 97 }, (_, i) => ({ ...ci, id: i + 4, conclusion: "failure" })),
  { ...bugbot, id: 101, conclusion: "neutral", pull_requests: [setup] },
];
let historyRuns: unknown[] = history;
let historyTotal: number | string = history.length;

const stub = await serve(0, async (request) => {
  const url = new URL(request.url);
  switch (url.pathname) {
    case "/repos/o/r/pulls/7":
      return Response.json({ ...setup, state: "open", merged_at: null, closed_at: null, head });
    case `/repos/o/r/commits/${sha}/check-runs`: {
      const all = url.searchParams.get("filter") === "all";
      const runs = all ? historyRuns : latest;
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

  const overlap = { ...ci, id: 102, pull_requests: [other] };
  const firstPage = [...history.slice(0, 99), overlap];
  const laterKody = { ...kody, id: 103, pull_requests: [setup] };
  historyTotal = firstPage.length + 2;
  historyRuns = [...firstPage, { ...overlap, id: 104 }, laterKody];
  assert.deepEqual(await detect(), { ran: ["kody"], complete: true }, "distinct IDs across pages certify coverage even for checks with the same name");

  historyRuns = [...firstPage, overlap, laterKody];
  assert.deepEqual(await detect(), { ran: ["kody"], complete: false }, "a repeated ID across pages cannot certify absence, but a later genuine reviewer still counts");

  for (const id of [undefined, "104", 0, 104.5, Number.MAX_SAFE_INTEGER + 1]) {
    historyRuns = [...firstPage, { ...overlap, id }, laterKody];
    assert.deepEqual(await detect(), { ran: ["kody"], complete: false }, "missing or invalid IDs cannot certify absence or hide a genuine reviewer");
  }
} finally {
  await stub.close();
}

console.log("reviewer detection history regressions passed");
