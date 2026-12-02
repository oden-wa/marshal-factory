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
  completed: [],
});

function admit(state, request, registryReadable = true) {
  if (!registryReadable || state.permits.some(({ id }) => id === request.id) || state.completed.includes(request.id)) return state;
  const onTarget = request.runner === state.target;
  const matches = Object.keys(state.approval).every((key) => request[key] === state.approval[key]);
  const allowed = state.phase === "normal"
    || (state.phase === "held" && onTarget && matches)
    || (state.phase === "replay" && onTarget && request.kind === "review" && request.id === state.replay);
  return allowed ? { ...state, permits: [...state.permits, request] } : state;
}

function transition(state, phase) {
  if (phase === "closing" && state.phase === "normal") return { ...state, phase };
  if (state.permits.length) return state;
  if ((state.phase === "closing" && phase === "held")
    || (state.phase === "held" && phase === "replay" && state.completed.includes(state.approval.id))
    || (state.phase === "replay" && phase === "normal")) return { ...state, phase };
  return state;
}

function settle(state, id) {
  assert.ok(state.permits.some((permit) => permit.id === id));
  return {
    ...state,
    permits: state.permits.filter((permit) => permit.id !== id),
    completed: [...state.completed, id],
  };
}

test("either ordering of admission and closure accounts for pending work", () => {
  for (const [index, request] of ordinary.entries()) {
    const requestOnHost = { ...request, host: index % 2 };
    const beforeClose = transition(admit(initial(), requestOnHost), "closing");
    assert.equal(transition(beforeClose, "held"), beforeClose);
    const afterClose = transition(initial(), "closing");
    assert.equal(admit(afterClose, requestOnHost), afterClose);
    const settled = settle(beforeClose, request.id);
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
  const restarted = JSON.parse(JSON.stringify(inProgress));
  assert.deepEqual(admit(restarted, { ...approvedBuild, host: 1 }), restarted);
  assert.deepEqual(transition(restarted, "replay"), restarted, "a crash does not settle a permit");
  assert.equal(transition(settle(restarted, approvedBuild.id), "replay").phase, "replay");
});

test("replay admits the original review while ordinary work stays held", () => {
  const held = transition(transition(initial(), "closing"), "held");
  const replay = transition(settle(admit(held, approvedBuild), approvedBuild.id), "replay");
  assert.equal(admit(replay, { ...deferredReview, id: "replacement" }), replay);
  assert.equal(admit(replay, { ...deferredReview, runner: "old-sha" }), replay);
  const queued = admit(replay, deferredReview);
  assert.equal(transition(queued, "normal"), queued);
  const released = transition(settle(queued, deferredReview.id), "normal");
  assert.equal(admit(released, deferredReview), released);
  assert.deepEqual(admit(released, ordinary[0]).permits, [ordinary[0]]);
});
