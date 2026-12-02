import "./test-guard";
import assert from "node:assert/strict";
import { pullsClient } from "../lib/github/pulls";
import { serve } from "./serve";

const sha = "a".repeat(40);
const repo = { id: 123, name: "r", full_name: "o/r", url: "https://api.github.com/repos/o/r" };
const pull = (number: number, ref: string, baseRepo = repo) => ({
  id: baseRepo.id * 100 + number,
  number,
  url: `${baseRepo.url}/pulls/${number}`,
  base: { sha: "b".repeat(40), ref: "main", repo: baseRepo },
  head: { sha, ref, repo },
});
const setup = pull(7, "factory/onboarding");
const other = pull(8, "topic");
const elsewhere = pull(7, "topic", { id: 456, name: "r", full_name: "another/r", url: "https://api.github.com/repos/another/r" });
const kody = { id: 1, name: "Kody Code Review", status: "completed", conclusion: "skipped", app: { slug: "kody-ai" } };
const bugbot = { id: 2, name: "Cursor Bugbot", status: "queued", conclusion: null };
const otherRun = { ...kody, id: 3, pull_requests: [other] };
let pages: unknown[][] = [[otherRun]];
let reportedTotal: number | undefined;
let setupBase: unknown = setup.base;

const stub = await serve(0, async (request) => {
  const url = new URL(request.url);
  const state = { state: "open", merged_at: null, closed_at: null };
  switch (url.pathname) {
    case "/repos/o/r/pulls/7":
      return Response.json({ ...setup, ...state, base: setupBase });
    case "/repos/o/r/pulls/8":
      return Response.json({ ...other, ...state });
    case `/repos/o/r/commits/${sha}/check-runs`:
      return Response.json({ total_count: reportedTotal ?? pages.flat().length, check_runs: pages[Number(url.searchParams.get("page")) - 1] ?? [] });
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
  const detect = ({ number, head }: typeof setup = setup) =>
    client.reviewersRan(`https://github.com/o/r/pull/${number}`, { ref: head.ref, sha: head.sha });

  assert.deepEqual(await detect(other), { ran: ["kody"], complete: true }, "a skipped Kody check counts for the PR it lists");
  assert.deepEqual(await detect(), { ran: [], complete: true }, "Kody on a different PR with the same SHA does not count for the setup PR");

  pages = [[{ ...kody, id: 4, pull_requests: [elsewhere] }, { ...bugbot, pull_requests: [other] }]];
  assert.deepEqual(await detect(), { ran: [], complete: true }, "neither a matching PR number in another repository nor Bugbot on another PR counts");

  pages = [
    [otherRun],
    [{ ...bugbot, pull_requests: [setup] }, { ...kody, id: 5, conclusion: "neutral", pull_requests: [other, setup] }],
  ];
  assert.deepEqual(await detect(), { ran: ["bugbot", "kody"], complete: true }, "matching checks on a later page count even if they also list another PR");
  reportedTotal = 4;
  assert.deepEqual(await detect(), { ran: ["bugbot", "kody"], complete: false }, "filtering out another PR does not make an incomplete listing complete");
  reportedTotal = undefined;

  for (const run of [kody, { ...kody, pull_requests: [] }]) {
    pages = [[run]];
    assert.deepEqual(await detect(), { ran: ["kody"], complete: true }, "a commit check with no PR association still counts");
  }
  assert.equal(await detect({ ...setup, head: { ...setup.head, sha: "c".repeat(40) } }), undefined, "a moved setup head still invalidates detection");

  for (const pull_requests of [null, [{ ...setup, base: { repo: { id: "invalid" } } }]]) {
    pages = [[{ ...kody, pull_requests }]];
    await assert.rejects(detect, "malformed PR associations cannot produce a complete reviewer listing");
  }
  pages = [[otherRun]];
  setupBase = null;
  await assert.rejects(detect, "the target base repository ID is needed to classify explicit associations");

  pages = [[{ name: "CI", status: "completed", conclusion: "success", pull_requests: null }]];
  assert.deepEqual(await client.commitChecks("o/r", sha), { checks: "success", failed: [] }, "commit CI still ignores PR associations");
} finally {
  await stub.close();
}

console.log("reviewer detection association regressions passed");
