import assert from "node:assert/strict";
import test from "node:test";

const approvedBuild = { kind: "build", id: "image-1", attempt: "rollout-1", repo: "owner/repo", input: "recipe-sha", runner: "target-sha" };
const deferredReview = { kind: "review", id: "original-review", runner: "target-sha" };
const ordinary = ["claim", "resume", "launch", "verify", "review", "retry", "onboard"].map((kind) => ({ kind, id: kind, runner: "target-sha" }));
const initial = () => ({
  phase: "normal",
  permits: [],
  attempt: "rollout-1",
  target: "target-sha",
  approval: approvedBuild,
  replay: deferredReview.id,
  settled: [],
  externalRuns: {},
});

const matches = (record, expected) => Object.entries(expected).every(([key, value]) => record[key] === value);
const approvedOutcome = (state) => state.settled.find(({ permit }) => permit.phase === "held" && matches(permit, state.approval))?.outcome;

function admit(state, request, registryReadable = true) {
  if (!registryReadable || state.permits.some(({ id }) => id === request.id)) return state;
  if (state.settled.some(({ permit }) => permit.id === request.id
    && (request.kind !== "build" || permit.phase === state.phase))) return state;
  const onTarget = request.runner === state.target;
  const allowed = state.phase === "normal"
    || (state.phase === "held" && onTarget && matches(request, state.approval))
    || (state.phase === "replay" && onTarget && request.kind === "review" && request.id === state.replay);
  if (!allowed) return state;
  const permit = { ...request, phase: state.phase, correlationKey: `${state.attempt}:${state.phase}:${request.id}` };
  return { ...state, permits: [...state.permits, permit] };
}

function transition(state, phase) {
  if (phase === "closing" && state.phase === "normal") return { ...state, phase };
  if (state.permits.length) return state;
  const replaySucceeded = state.settled.some(({ permit, outcome }) =>
    permit.phase === "replay" && permit.id === state.replay && outcome === "success");
  if ((state.phase === "closing" && phase === "held")
    || (state.phase === "held" && phase === "replay" && approvedOutcome(state) === "success")
    || (state.phase === "replay" && phase === "normal" && replaySucceeded)) return { ...state, phase };
  return state;
}

function reauthorize(state, newId) {
  if (state.phase !== "held" || approvedOutcome(state) !== "failed"
    || state.settled.some(({ permit }) => permit.id === newId)
    || state.permits.some(({ id }) => id === newId)) return state;
  return { ...state, approval: { ...state.approval, id: newId } };
}

function setProviderResult(state, id, outcome) {
  const permit = state.permits.find((item) => item.id === id);
  assert.ok(permit);
  return {
    ...state,
    externalRuns: { ...state.externalRuns, [permit.correlationKey]: { id: `provider:${id}`, outcome } },
  };
}

function settle(state, id) {
  const permit = state.permits.find((item) => item.id === id);
  const outcome = permit && state.externalRuns[permit.correlationKey]?.outcome;
  if (!permit || (outcome !== "success" && outcome !== "failed")) return state;
  return {
    ...state,
    permits: state.permits.filter((item) => item.id !== id),
    settled: [...state.settled, { permit, outcome }],
  };
}

const succeed = (state, id) => settle(setProviderResult(state, id, "success"), id);

test("either ordering of admission and closure accounts for pending work", () => {
  for (const [index, request] of ordinary.entries()) {
    const requestOnHost = { ...request, host: index % 2 };
    const beforeClose = transition(admit(initial(), requestOnHost), "closing");
    assert.equal(transition(beforeClose, "held"), beforeClose);
    const afterClose = transition(initial(), "closing");
    assert.equal(admit(afterClose, requestOnHost), afterClose);
    const settled = succeed(beforeClose, request.id);
    assert.equal(transition(settled, "held").phase, "held");
  }
});

test("held startup admits one approved rebuild across hosts and revisions", () => {
  const held = transition(transition(initial(), "closing"), "held");
  for (const host of [0, 1]) {
    for (const request of ordinary) assert.equal(admit(held, { ...request, host }), held);
    for (const mismatch of [
      { id: "unapproved" }, { attempt: "previous" }, { repo: "owner/other" }, { input: "older-input" }, { runner: "old-sha" },
    ]) assert.equal(admit(held, { ...approvedBuild, host, ...mismatch }), held);
    assert.equal(admit(held, { ...approvedBuild, host }, false), held);
  }
  const inProgress = admit(held, { ...approvedBuild, host: 0 });
  assert.equal(settle(inProgress, approvedBuild.id), inProgress, "no provider result leaves admission open");
  const restarted = JSON.parse(JSON.stringify(setProviderResult(inProgress, approvedBuild.id, "running")));
  assert.equal(restarted.externalRuns[restarted.permits[0].correlationKey].id, "provider:image-1");
  assert.equal(admit(restarted, { ...approvedBuild, host: 1 }), restarted);
  assert.equal(settle(restarted, approvedBuild.id), restarted, "the correlated provider run is still active");
  assert.equal(transition(restarted, "replay"), restarted);
  const completed = succeed(restarted, approvedBuild.id);
  assert.equal(admit(completed, { ...approvedBuild, host: 1 }), completed, "approval is consumed across hosts after success");
  assert.equal(transition(completed, "replay").phase, "replay");
});

test("rebuild failure needs fresh approval and a failure-free result", () => {
  const held = transition(transition(initial(), "closing"), "held");
  const failed = settle(setProviderResult(admit(held, approvedBuild), approvedBuild.id, "failed"), approvedBuild.id);
  assert.equal(failed.permits.length, 0);
  assert.equal(admit(failed, approvedBuild), failed);
  assert.equal(transition(failed, "replay"), failed);
  assert.equal(reauthorize(failed, approvedBuild.id), failed);
  const next = { ...approvedBuild, id: "approved-retry" };
  assert.equal(admit(failed, next), failed);
  const retry = admit(reauthorize(failed, next.id), next);
  assert.equal(transition(retry, "replay"), retry);
  assert.equal(transition(succeed(retry, next.id), "replay").phase, "replay");
});

test("old success under the same ID does not fulfill the rollout approval", () => {
  const old = { ...approvedBuild, attempt: "previous", input: "old-input", runner: "old-sha" };
  const before = succeed(admit(initial(), old), old.id);
  const held = transition(transition(before, "closing"), "held");
  assert.equal(transition(held, "replay"), held);
  const admitted = admit(held, approvedBuild);
  assert.notEqual(admitted.permits[0].correlationKey, before.settled[0].permit.correlationKey);
  assert.equal(transition(succeed(admitted, approvedBuild.id), "replay").phase, "replay");
});

test("replay admits the original review while ordinary work stays held", () => {
  const held = transition(transition(initial(), "closing"), "held");
  const replay = transition(succeed(admit(held, approvedBuild), approvedBuild.id), "replay");
  assert.equal(transition(replay, "normal"), replay, "replay cannot be skipped before admitting the selected review");
  assert.equal(admit(replay, { ...deferredReview, id: "replacement" }), replay);
  assert.equal(admit(replay, { ...deferredReview, runner: "old-sha" }), replay);
  const queued = admit(replay, deferredReview);
  assert.equal(transition(queued, "normal"), queued);
  const released = transition(succeed(queued, deferredReview.id), "normal");
  assert.equal(admit(released, deferredReview), released);
  assert.equal(admit(released, ordinary[0]).permits[0].id, ordinary[0].id);
});
