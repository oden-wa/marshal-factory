import assert from "node:assert/strict";
import test from "node:test";

const approvedBuild = { kind: "build", id: "image-1", approvalId: "approval-1", attempt: "rollout-1", repo: "owner/repo", input: "recipe-sha", runner: "target-sha" };
const deferredReview = { kind: "review", id: "original-review", runner: "target-sha" };
const ordinary = ["claim", "resume", "launch", "verify", "review", "retry", "onboard"].map((kind) => ({ kind, id: kind, runner: "target-sha" }));
const defaultIdempotency = { scope: "provider-a", validUntil: 100, rejectsExpiredRequests: true };
const initial = () => ({
  phase: "normal",
  permits: [],
  claims: [],
  attempt: "rollout-1",
  target: "target-sha",
  requiredBuilds: [{ id: approvedBuild.id, repo: approvedBuild.repo, input: approvedBuild.input }],
  approvals: [approvedBuild],
  repairApprovals: [],
  retiredApprovals: [],
  degradedBuilds: [],
  revokedDegradations: [],
  repoHolds: [],
  mergeHolds: [],
  replay: [deferredReview.id],
  replayPlanVersion: 1,
  replayScope: { version: 1, attempt: "rollout-1", target: "target-sha", ids: [deferredReview.id], kinds: [deferredReview.kind] },
  intents: Object.fromEntries([...ordinary, deferredReview, { id: "second-review", kind: "review" },
    { id: "image-1", kind: "build" }, { id: "prior-resume", kind: "resume" }]
    .map(({ id, kind }) => [id, {
      repo: approvedBuild.repo, kind,
      ...(id === deferredReview.id ? { pr: "owner/repo#1" } : id === "second-review" ? { pr: "owner/repo#2" } : {}),
    }])),
  replayDeferrals: [],
  settled: [],
  externalRuns: {},
  fencedCallers: [],
  providerAcceptances: [],
  rejectedSends: [],
  unsentSends: [],
  dispatched: [],
  reservedSends: [],
  inTransit: [],
  providerIdempotency: null,
  now: 1,
});

const matches = (record, expected) => Object.entries(expected).every(([key, value]) => record[key] === value);
const sameApproval = (a, b) => a.attempt === b.attempt && a.approvalId === b.approvalId;
const approvalKey = ({ attempt, approvalId }) => JSON.stringify([attempt, approvalId]);
const finishedIntent = (state, id) => state.settled.find((execution) => {
  const { permit, outcome } = execution;
  return permit.type === "ordinary" && permit.id === id && matchesIntent(state, permit)
    && (outcome === "success" || outcome === "failed") && hasTerminalEvidence(state, execution);
});
const approvedExecution = (state, approval) => state.settled.find(({ permit }) =>
  permit.type === "rollout-build" && permit.phase === "held" && permit.attempt === state.attempt && permit.runner === state.target && !state.retiredApprovals.includes(approvalKey(permit)) && matches(permit, approval));

const nonempty = (value) => typeof value === "string" && value.trim().length > 0;
const positiveInteger = (value) => Number.isSafeInteger(value) && value > 0;
const plainRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const validList = (value, element) => Array.isArray(value) && value.every(element);
const validBuild = (build) => nonempty(build?.id) && nonempty(build.repo) && nonempty(build.input);
const validApproval = (approval) => validBuild(approval) && approval.kind === "build" &&
  nonempty(approval.attempt) && nonempty(approval.approvalId) && nonempty(approval.runner);
const allBuildApprovals = (state) => [...state.approvals, ...state.repairApprovals];
const validPermit = (permit) => nonempty(permit?.id) && nonempty(permit.kind) && nonempty(permit.repo) &&
  nonempty(permit.correlationKey) && nonempty(permit.instance) && Number.isInteger(permit.host) &&
  nonempty(permit.runner) && (
    (permit.type === "ordinary" && permit.phase === "normal") ||
    (permit.type === "ordinary" && permit.phase === "replay" && nonempty(permit.replayAttempt) && positiveInteger(permit.replayPlanVersion)) ||
    (permit.type === "rollout-build" && permit.phase === "held" && validApproval(permit)) ||
    (permit.type === "repair-build" && permit.phase === "normal" && validApproval(permit))
  );
const validSettlement = (record) => validPermit(record?.permit) && ["success", "failed", "retryable", "unsent"].includes(record.outcome);
const openInPhase = (permit, phase) => permit.phase === phase || (phase === "closing" && permit.phase === "normal");
const validTransmission = (send) => positiveInteger(send?.id) && nonempty(send.correlationKey);
const validReservation = (send) => validTransmission(send) && Number.isInteger(send.host) && nonempty(send.instance);
const validAcceptance = (event) => positiveInteger(event?.transmissionId) && nonempty(event.correlationKey) && nonempty(event.providerRunId);
const validObservation = (result) => nonempty(result?.id) && nonempty(result.outcome);
const validGuarantee = (guarantee) => guarantee === null
  || (nonempty(guarantee?.scope) && positiveInteger(guarantee.validUntil) && typeof guarantee.rejectsExpiredRequests === "boolean");
const validExecutionLedger = (state) => {
  const open = new Set(state.permits.map(({ correlationKey }) => correlationKey));
  const closed = new Set(state.settled.map(({ permit }) => permit.correlationKey));
  if (open.size !== state.permits.length || closed.size !== state.settled.length
    || new Set(state.permits.map(({ id }) => id)).size !== state.permits.length
    || [...open].some((key) => closed.has(key))) return false;
  const represented = new Set();
  const check = (id, key, pending) => {
    if (state.dispatched[id - 1]?.correlationKey !== key || represented.has(id)
      || (!open.has(key) && (pending || !closed.has(key)))) return false;
    represented.add(id);
    return true;
  };
  return state.dispatched.every((send, index) => send.id === index + 1)
    && [state.reservedSends, state.inTransit].every((records) => records.every(({ id, correlationKey }) => check(id, correlationKey, true)))
    && [state.rejectedSends, state.unsentSends].every((records) => records.every(({ id, correlationKey }) => check(id, correlationKey, false)))
    && state.providerAcceptances.every(({ transmissionId, correlationKey }) => check(transmissionId, correlationKey, false))
    && represented.size === state.dispatched.length;
};
const validRegistry = (state) => ["normal", "closing", "held", "replay"].includes(state?.phase)
  && nonempty(state.attempt) && nonempty(state.target) && Array.isArray(state.replay) && state.replay.every(nonempty)
  && new Set(state.replay).size === state.replay.length && Array.isArray(state.replayDeferrals)
  && positiveInteger(state.replayPlanVersion)
  && validList(state.permits, (permit) => validPermit(permit) && openInPhase(permit, state.phase))
  && validList(state.settled, validSettlement)
  && validList(state.reservedSends, validReservation) && validList(state.inTransit, validTransmission)
  && validList(state.providerAcceptances, validAcceptance)
  && validList(state.dispatched, (send) => validTransmission(send) && validGuarantee(send.idempotency)
    && (send.retryDeadline === null || (positiveInteger(send.retryDeadline) && send.idempotency?.rejectsExpiredRequests
      && send.retryDeadline <= send.idempotency.validUntil)))
  && validList(state.rejectedSends, (send) => validTransmission(send) && nonempty(send.reference))
  && validList(state.unsentSends, validTransmission) && validExecutionLedger(state)
  && validList(state.claims, (key) => state.permits.some(({ correlationKey }) => key === correlationKey))
  && new Set(state.claims).size === state.claims.length && validList(state.fencedCallers, nonempty)
  && plainRecord(state.externalRuns) && Object.values(state.externalRuns).every(validObservation)
  && validGuarantee(state.providerIdempotency) && positiveInteger(state.now)
  && Array.isArray(state.requiredBuilds) && state.requiredBuilds.every(validBuild)
  && Array.isArray(state.repoHolds) && state.repoHolds.every(nonempty)
  && Array.isArray(state.mergeHolds) && state.mergeHolds.every(nonempty)
  && plainRecord(state.intents)
  && Array.isArray(state.degradedBuilds) && validList(state.revokedDegradations, nonempty)
  && Array.isArray(state.approvals) && state.approvals.every(validApproval)
  && Array.isArray(state.repairApprovals) && state.repairApprovals.every((approval) => validApproval(approval) && approval.repair === true)
  && validList(state.retiredApprovals, nonempty)
  && new Set(allBuildApprovals(state).map(approvalKey)).size === allBuildApprovals(state).length;

const replayContextIsCurrent = (state) => state.replayScope?.attempt === state.attempt && state.replayScope?.target === state.target;
const replayIsCurrent = (state) => replayContextIsCurrent(state) && state.replayScope.version === state.replayPlanVersion
  && Array.isArray(state.replayScope.ids) && state.replayScope.ids.length === state.replay.length
  && validList(state.replayScope.kinds, nonempty) && state.replayScope.kinds.length === state.replay.length
  && state.replay.every((id, index) => id === state.replayScope.ids[index] && resolveIntent(state, id)?.kind === state.replayScope.kinds[index]);
const selectReplay = (state, ids = state.replay) => {
  if (!validRegistry(state) || (state.phase === "replay" && !replayContextIsCurrent(state))
    || !validList(ids, (id) => {
      if (!nonempty(id)) return false;
      const intent = resolveIntent(state, id);
      return nonempty(intent?.kind) && nonempty(intent.repo);
    }) || new Set(ids).size !== ids.length) return state;
  const version = state.replayPlanVersion + 1;
  return { ...state, replay: [...ids], replayPlanVersion: version,
    replayScope: { version, attempt: state.attempt, target: state.target, ids: [...ids], kinds: ids.map((id) => resolveIntent(state, id).kind) } };
};
const changeRollout = (state, { attempt = state.attempt, target = state.target }) => {
  if (attempt === state.attempt && target === state.target) return state;
  const issued = [...state.permits, ...state.settled.map(({ permit }) => permit)].filter(buildPermit);
  const retiredApprovals = [...new Set([...state.retiredApprovals, ...[...allBuildApprovals(state), ...issued].map(approvalKey)])];
  return { ...state, attempt, target, replayScope: null, approvals: [], repairApprovals: [], retiredApprovals };
};
const resolveIntent = (state, id) => Object.hasOwn(state.intents, id) ? state.intents[id] : undefined;
const matchesIntent = (state, permit) => {
  const intent = resolveIntent(state, permit.id);
  return intent?.kind === permit.kind && intent?.repo === permit.repo && nonempty(permit.repo);
};
const repoMayRun = (state, repo) => nonempty(repo) && !state.repoHolds.includes(repo);
const buildPermit = (permit) => permit.type === "rollout-build" || permit.type === "repair-build";

function buildMayRun(state, request, type) {
  if (request.attempt !== state.attempt || request.runner !== state.target || state.retiredApprovals.includes(approvalKey(request))) return false;
  if (type === "repair-build") return (state.phase === "normal" || state.phase === "closing") && state.repoHolds.includes(request.repo) &&
    state.repairApprovals.some((approval) => matches(request, approval));
  return state.phase === "held" && state.approvals.some((approval) => matches(request, approval));
}

function admit(state, request, registryReadable = true) {
  if (!registryReadable || !validRegistry(state) || state.permits.some(({ id }) => id === request.id)) return state;
  const approvedBuildRequest = request.approvalId !== undefined;
  if (approvedBuildRequest && (request.kind !== "build" || !validApproval(request))) return state;
  const type = approvedBuildRequest ? request.repair === true ? "repair-build" : "rollout-build" : "ordinary";
  if (approvedBuildRequest && state.permits.some((permit) => buildPermit(permit) && sameApproval(permit, request))) return state;
  if (state.settled.some(({ permit, outcome }) => approvedBuildRequest
    ? buildPermit(permit) && sameApproval(permit, request)
    : permit.type === "ordinary" && permit.id === request.id && matchesIntent(state, permit) && (outcome === "success" || outcome === "failed"))) return state;
  const onTarget = request.runner === state.target;
  const allowed = approvedBuildRequest
    ? state.phase !== "closing" && buildMayRun(state, request, type)
    : state.phase === "normal" || (state.phase === "replay" && onTarget && state.replay.includes(request.id) && replayIsCurrent(state) && requiredBuildsReady(state));
  const intent = approvedBuildRequest ? undefined : resolveIntent(state, request.id);
  const repo = approvedBuildRequest ? request.repo : intent?.repo;
  if (!allowed || (!approvedBuildRequest && (intent?.kind !== request.kind || !repoMayRun(state, repo) ||
    (request.repo !== undefined && request.repo !== repo)))) return state;
  const correlationKey = JSON.stringify(approvedBuildRequest
    ? ["rollout", request.attempt, request.approvalId]
    : ["ordinary", request.id, state.settled.length]);
  const permit = {
    ...request, repo, type,
    host: request.host ?? 0, instance: request.instance ?? "default-instance", phase: state.phase, correlationKey,
    ...(state.phase === "replay" && { replayAttempt: state.attempt, replayPlanVersion: state.replayPlanVersion }),
  };
  return validPermit(permit) ? { ...state, permits: [...state.permits, permit] } : state;
}

function revokeDegradation(state, correlationKey) {
  if (!validRegistry(state) || !state.degradedBuilds.some((record) => record?.correlationKey === correlationKey)
    || state.revokedDegradations.includes(correlationKey)) return state;
  return {
    ...state,
    degradedBuilds: state.degradedBuilds.filter((record) => record?.correlationKey !== correlationKey),
    revokedDegradations: [...state.revokedDegradations, correlationKey],
  };
}

function requiredBuildsReady(state) {
  return state.requiredBuilds.every((build) => state.approvals.some((approval) => {
    if (!matches(approval, build)) return false;
    const execution = approvedExecution(state, approval);
    if (!execution || !hasTerminalEvidence(state, execution)) return false;
    return execution.outcome === "success" || (execution.outcome === "failed"
      && !state.revokedDegradations.includes(execution.permit.correlationKey) && state.degradedBuilds.some((record) =>
      record && matches(record, approval) && record.correlationKey === execution.permit.correlationKey &&
      nonempty(record.owner) && nonempty(record.reference) && nonempty(record.heldWork) && state.repoHolds.includes(record.repo)));
  }));
}

function transition(state, phase) {
  if (!validRegistry(state)) return state;
  if (phase === "closing" && state.phase === "normal") return { ...state, phase };
  if (state.permits.length) return state;
  const replayFinished = state.replay.every((id) => {
    const review = finishedIntent(state, id);
    return review?.outcome === "success" || state.replayDeferrals.some((deferral) => validDeferral(state, review, id, deferral));
  });
  if (phase === "held" && (state.phase === "closing" || (state.phase === "replay" && (!replayIsCurrent(state) || !requiredBuildsReady(state))))) {
    return state.settled.every((execution) => verifiedSettlement(state, execution)) ? { ...state, phase } : state;
  }
  if ((state.phase === "held" && phase === "replay" && replayIsCurrent(state) && requiredBuildsReady(state))
    || (state.phase === "replay" && phase === "normal" && replayIsCurrent(state) && requiredBuildsReady(state) && replayFinished)) return { ...state, phase };
  return state;
}

function reauthorize(state, previousId, approvalId) {
  if (!validRegistry(state) || !nonempty(approvalId)) return state;
  const previous = state.approvals.find((approval) => approval.approvalId === previousId && approval.attempt === state.attempt);
  if (state.phase !== "held" || !previous) return state;
  const execution = approvedExecution(state, previous);
  const approval = { ...previous, approvalId };
  if (!execution || (execution.outcome !== "failed" && execution.outcome !== "unsent")
    || !verifiedSettlement(state, execution)
    || state.retiredApprovals.includes(approvalKey(approval))
    || allBuildApprovals(state).some((item) => sameApproval(item, approval))
    || state.settled.some(({ permit }) => sameApproval(permit, approval))
    || state.permits.some((permit) => sameApproval(permit, approval))) return state;
  return { ...state, approvals: state.approvals.map((item) => item === previous ? approval : item) };
}

function validDeferral(state, review, id, deferral) {
  const intent = resolveIntent(state, id);
  return review?.outcome === "failed" && deferral?.id === id
    && nonempty(deferral.owner) && nonempty(deferral.evidence?.reference)
    && deferral.evidence.correlationKey === review.permit.correlationKey
    && Array.isArray(deferral.scopes) && deferral.scopes.length > 0 && deferral.scopes.every((scope) =>
      scope?.kind === "repo-intake" ? scope.target === intent?.repo && state.repoHolds.includes(scope.target)
        : scope?.kind === "merge" && scope.target === intent?.pr && state.mergeHolds.includes(scope.target));
}

function deferReplay(state, deferral) {
  const { id } = deferral;
  if (!validRegistry(state) || state.phase !== "replay" || !replayIsCurrent(state) || !state.replay.includes(id) || !validDeferral(state, finishedIntent(state, id), id, deferral)) return state;
  return { ...state, replayDeferrals: [...state.replayDeferrals.filter((record) => record?.id !== id), deferral] };
}

function fenceCaller(state, correlationKey) {
  return { ...state, fencedCallers: [...state.fencedCallers, correlationKey] };
}

const isCaller = (record, correlationKey, host, instance) =>
  record.correlationKey === correlationKey && record.host === host && record.instance === instance;

function ownsOpenPermit(state, correlationKey, host, instance) {
  return validRegistry(state) && !state.fencedCallers.includes(correlationKey) && state.permits.some((permit) =>
    isCaller(permit, correlationKey, host, instance) &&
    (permit.type === "ordinary" || (buildPermit(permit) && buildMayRun(state, permit, permit.type))) &&
    (permit.phase !== "replay" || (state.phase === "replay" && permit.replayAttempt === state.attempt && permit.replayPlanVersion === state.replayPlanVersion && permit.runner === state.target &&
      state.replay.includes(permit.id) && replayIsCurrent(state) && requiredBuildsReady(state))) &&
    (permit.type !== "ordinary" || (matchesIntent(state, permit) && repoMayRun(state, permit.repo))));
}

function writeClaim(state, correlationKey, { host, instance }) {
  if (!ownsOpenPermit(state, correlationKey, host, instance) || state.claims.includes(correlationKey)) return state;
  return { ...state, claims: [...state.claims, correlationKey] };
}

const currentGuarantee = (state) => state.providerIdempotency?.validUntil > state.now ? state.providerIdempotency : null;

function guaranteeStillApplies(state, guarantee) {
  return guarantee !== null && guarantee.validUntil > state.now && currentGuarantee(state)?.scope === guarantee.scope;
}

function reserveProviderCall(state, correlationKey, host, instance) {
  if (!ownsOpenPermit(state, correlationKey, host, instance)) return state;
  const previous = state.dispatched.filter((send) => send.correlationKey === correlationKey);
  const guarantee = currentGuarantee(state);
  if (previous.length && (!guarantee?.rejectsExpiredRequests || previous.some((send) =>
    !guaranteeStillApplies(state, send.idempotency) || !send.idempotency.rejectsExpiredRequests))) return state;
  const retryDeadline = previous.length
    ? previous.reduce((deadline, send) => Math.min(deadline, send.idempotency.validUntil), guarantee.validUntil) : null;
  const send = { id: state.dispatched.length + 1, correlationKey, host, instance };
  return {
    ...state,
    dispatched: [...state.dispatched, { id: send.id, correlationKey, idempotency: guarantee && { ...guarantee }, retryDeadline }],
    reservedSends: [...state.reservedSends, send],
  };
}

function transmitReservedCall(state, send, host, instance) {
  if (!validRegistry(state) || !send || !state.permits.some((permit) => isCaller(permit, send.correlationKey, host, instance))) return state;
  const index = state.reservedSends.findIndex((record) =>
    record.id === send.id && isCaller(record, send.correlationKey, host, instance));
  if (index === -1 || state.fencedCallers.includes(send.correlationKey)) return state;
  const dispatch = state.dispatched[send.id - 1];
  const guarantee = currentGuarantee(state);
  if (dispatch.retryDeadline !== null && (dispatch.retryDeadline <= state.now
    || !guarantee?.rejectsExpiredRequests || guarantee.validUntil < dispatch.retryDeadline)) return state;
  if (dispatch.idempotency && state.dispatched.some((record) =>
    record.id <= dispatch.id && record.correlationKey === dispatch.correlationKey
    && !guaranteeStillApplies(state, record.idempotency))) return state;
  return {
    ...state,
    reservedSends: state.reservedSends.toSpliced(index, 1),
    inTransit: [...state.inTransit, { id: send.id, correlationKey: send.correlationKey }],
  };
}

function dispatchProviderCall(state, correlationKey, host, instance) {
  const reserved = reserveProviderCall(state, correlationKey, host, instance);
  return reserved === state ? state : transmitReservedCall(reserved, reserved.reservedSends.at(-1), host, instance);
}

function recordRejectedTransmission(state, evidence) {
  if (!validRegistry(state) || evidence?.status !== "rejected-before-start" || !nonempty(evidence.reference)) return state;
  const index = state.inTransit.findIndex(({ id, correlationKey }) => id === evidence.id && correlationKey === evidence.correlationKey);
  if (index === -1) return state;
  return {
    ...state,
    inTransit: state.inTransit.toSpliced(index, 1),
    rejectedSends: [...state.rejectedSends, { ...state.inTransit[index], reference: evidence.reference }],
  };
}

function acceptProviderCall(state, correlationKey, transmissionId, providerRunId = `provider:${correlationKey}`) {
  if (!validRegistry(state) || !nonempty(providerRunId)) return state;
  const index = state.inTransit.findIndex((item) => item.correlationKey === correlationKey && item.id === transmissionId);
  if (index === -1) return state;
  return {
    ...state,
    inTransit: state.inTransit.toSpliced(index, 1),
    providerAcceptances: [...state.providerAcceptances, { correlationKey, transmissionId, providerRunId }],
  };
}

function deliverProviderCall(state, send, receivedAt) {
  if (!positiveInteger(receivedAt)) return state;
  const dispatch = state.dispatched[send.id - 1];
  if (dispatch?.correlationKey !== send.correlationKey) return state;
  if (dispatch.retryDeadline !== null && receivedAt >= dispatch.retryDeadline) {
    return recordRejectedTransmission(state, { ...send, status: "rejected-before-start", reference: "provider deadline" });
  }
  return acceptProviderCall(state, send.correlationKey, send.id);
}

const acceptDispatchedCall = (state, correlationKey) => {
  const send = state.inTransit.find((item) => item.correlationKey === correlationKey);
  return send ? acceptProviderCall(state, correlationKey, send.id) : state;
};

const providerRuns = (state, key) => new Set(state.providerAcceptances
  .filter(({ correlationKey }) => correlationKey === key).map(({ providerRunId }) => providerRunId));

const providerOutcome = (state, key, runs) => {
  const result = state.externalRuns[key];
  return result && runs.has(result.id) ? result.outcome : undefined;
};

const terminalProviderOutcome = (outcome) => outcome === "success" || outcome === "failed" || outcome === "retryable";

function hasTerminalEvidence(state, { permit, outcome }) {
  const runs = providerRuns(state, permit.correlationKey);
  if (runs.size !== 1) return false;
  const observed = providerOutcome(state, permit.correlationKey, runs);
  return terminalProviderOutcome(observed)
    && (observed === "retryable" && buildPermit(permit) ? "failed" : observed) === outcome;
}

function setProviderResult(state, correlationKey, outcome, providerRunId = `provider:${correlationKey}`) {
  if (!validObservation({ id: providerRunId, outcome }) || !validRegistry(state)
    || !state.permits.some((permit) => permit.correlationKey === correlationKey)
    || !providerRuns(state, correlationKey).has(providerRunId)) return state;
  const observed = state.externalRuns[correlationKey];
  if (terminalProviderOutcome(observed?.outcome)) return state;
  return {
    ...state,
    externalRuns: { ...state.externalRuns, [correlationKey]: { id: providerRunId, outcome } },
  };
}

function hasNonDispatchEvidence(state, correlationKey, proof) {
  return proof?.correlationKey === correlationKey
    && proof.callerFenced === true && proof.earlierCallsExcluded === true && proof.claimRecovered === true
    && state.fencedCallers.includes(correlationKey) && providerRuns(state, correlationKey).size === 0;
}

function verifiedSettlement(state, execution) {
  return execution.outcome === "unsent"
    ? hasNonDispatchEvidence(state, execution.permit.correlationKey, execution.unsentProof)
    : hasTerminalEvidence(state, execution);
}

function settle(state, id, unsentProof) {
  if (!validRegistry(state)) return state;
  const permit = state.permits.find((item) => item.id === id);
  if (!permit) return state;
  const runs = providerRuns(state, permit.correlationKey);
  if (runs.size > 1) return state;
  const observed = providerOutcome(state, permit.correlationKey, runs);
  const forPermit = (send) => send.correlationKey === permit.correlationKey;
  const fenced = state.fencedCallers.includes(permit.correlationKey);
  const reserved = state.reservedSends.filter(forPermit);
  if (state.inTransit.some(forPermit) || (!fenced && reserved.length)) return state;
  const unsent = reserved.map(({ id, correlationKey }) => ({ id, correlationKey }));
  const provenUnsent = observed === undefined && hasNonDispatchEvidence(state, permit.correlationKey, unsentProof);
  const outcome = provenUnsent ? "unsent" : observed;
  if (!provenUnsent && !terminalProviderOutcome(outcome)) return state;
  const settledOutcome = outcome === "retryable" && buildPermit(permit) ? "failed" : outcome;
  return {
    ...state,
    permits: state.permits.filter((item) => item.correlationKey !== permit.correlationKey),
    claims: state.claims.filter((key) => key !== permit.correlationKey),
    reservedSends: state.reservedSends.filter((send) => !forPermit(send)),
    unsentSends: [...state.unsentSends, ...unsent],
    settled: [...state.settled, { permit, outcome: settledOutcome, ...(provenUnsent && { unsentProof }) }],
  };
}

const resultFor = (state, id, outcome) => {
  const permit = state.permits.find((item) => item.id === id);
  assert.ok(permit);
  const { correlationKey, host, instance } = permit;
  const accepted = providerRuns(state, correlationKey).size ? state
    : acceptDispatchedCall(dispatchProviderCall(state, correlationKey, host, instance), correlationKey);
  return setProviderResult(accepted, correlationKey, outcome);
};
const succeed = (state, id) => settle(resultFor(state, id, "success"), id);

test("either ordering of admission and closure accounts for pending work", () => {
  for (const [index, request] of ordinary.entries()) {
    const requestOnHost = { ...request, host: index % 2 };
    const beforeClose = transition(admit(initial(), requestOnHost), "closing");
    assert.equal(settle(beforeClose, request.id), beforeClose, "an absent provider run does not prove the runner cannot start it");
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
  const newAttempt = { ...held, attempt: "rollout-2" };
  assert.equal(admit(newAttempt, approvedBuild), newAttempt);
  assert.equal(transition(newAttempt, "replay"), newAttempt);
  const inProgress = admit(held, { ...approvedBuild, host: 0 });
  assert.equal(settle(inProgress, approvedBuild.id), inProgress, "no provider result leaves admission open");
  const restarted = JSON.parse(JSON.stringify(resultFor(inProgress, approvedBuild.id, "running")));
  assert.equal(restarted.externalRuns[restarted.permits[0].correlationKey].id, `provider:${inProgress.permits[0].correlationKey}`);
  assert.equal(admit(restarted, { ...approvedBuild, host: 1 }), restarted);
  assert.equal(settle(restarted, approvedBuild.id), restarted, "the correlated provider run is still active");
  assert.equal(transition(restarted, "replay"), restarted);
  const completed = succeed(restarted, approvedBuild.id);
  assert.equal(admit(completed, { ...approvedBuild, host: 1 }), completed, "approval is consumed across hosts after success");
  assert.equal(transition(completed, "replay").phase, "replay");
  const staleOutcome = { ...completed, attempt: newAttempt.attempt };
  assert.equal(transition(staleOutcome, "replay"), staleOutcome);
});

test("rebuild failure needs fresh approval and a failure-free result", () => {
  const held = transition(transition(initial(), "closing"), "held");
  const failed = settle(resultFor(admit(held, approvedBuild), approvedBuild.id, "failed"), approvedBuild.id);
  assert.equal(failed.permits.length, 0);
  assert.equal(admit(failed, approvedBuild), failed);
  assert.equal(transition(failed, "replay"), failed);
  assert.equal(reauthorize(failed, approvedBuild.approvalId, approvedBuild.approvalId), failed);
  const next = { ...approvedBuild, approvalId: "approved-retry" };
  assert.equal(admit(failed, next), failed);
  const retry = admit(reauthorize(failed, approvedBuild.approvalId, next.approvalId), next);
  assert.equal(transition(retry, "replay"), retry);
  assert.equal(transition(succeed(retry, next.id), "replay").phase, "replay");
});

test("old success under the same ID does not fulfill the rollout approval", () => {
  const old = { kind: "build", id: approvedBuild.id, repo: approvedBuild.repo, input: "old-input", runner: "old-sha" };
  const prior = admit(initial(), old);
  const oldKey = prior.permits[0].correlationKey;
  const before = succeed(prior, old.id);
  const held = transition(transition(before, "closing"), "held");
  assert.equal(transition(held, "replay"), held);
  const admitted = admit(held, approvedBuild);
  assert.notEqual(admitted.permits[0].correlationKey, oldKey);
  const late = setProviderResult(admitted, oldKey, "success");
  assert.equal(settle(late, approvedBuild.id), admitted);
  assert.equal(transition(late, "replay"), admitted);
  assert.equal(transition(succeed(late, approvedBuild.id), "replay").phase, "replay");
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
  assert.equal(admit(released, { ...approvedBuild, host: 1 }), released, "the rollout approval stays consumed after release");
  assert.equal(admit(released, ordinary[0]).permits[0].id, ordinary[0].id);
});

test("a terminal replay failure needs a recorded deferral before release", () => {
  const held = transition(transition({ ...initial(), mergeHolds: ["owner/repo#1"] }, "closing"), "held");
  const replay = transition(succeed(admit(held, approvedBuild), approvedBuild.id), "replay");
  const queued = admit(replay, deferredReview);
  const deferral = {
    id: deferredReview.id, owner: "operator",
    evidence: { correlationKey: queued.permits[0].correlationKey, reference: "terminal provider outcome" },
    scopes: [{ kind: "merge", target: "owner/repo#1" }],
  };
  assert.equal(deferReplay(queued, deferral), queued);
  const failed = settle(resultFor(queued, deferredReview.id, "failed"), deferredReview.id);
  assert.equal(transition(failed, "normal"), failed);
  assert.equal(deferReplay(failed, { ...deferral, id: "other-review" }), failed);
  assert.equal(deferReplay(failed, { ...deferral, evidence: undefined }), failed);
  assert.equal(deferReplay(failed, { ...deferral, evidence: { ...deferral.evidence, correlationKey: "other-run" } }), failed);
  const { scopes, ...unscoped } = deferral;
  assert.equal(transition(deferReplay(failed, unscoped), "normal"), failed);
  const released = transition(deferReplay(failed, deferral), "normal");
  assert.deepEqual(released.replayDeferrals[0].scopes, scopes);
  assert.equal(released.phase, "normal");
  assert.equal(released.replayDeferrals[0].id, deferredReview.id);
  assert.equal(admit(released, deferredReview), released);
});

test("a retryable failure settles an execution and leaves the original review eligible", () => {
  const before = admit(initial(), { ...deferredReview, runner: "old-sha" });
  const previousKey = before.permits[0].correlationKey;
  const closing = transition(before, "closing");
  const drained = settle(resultFor(closing, deferredReview.id, "retryable"), deferredReview.id);
  const held = transition(drained, "held");
  assert.equal(held.phase, "held");

  const replay = transition(succeed(admit(held, approvedBuild), approvedBuild.id), "replay");
  const queued = admit(replay, deferredReview);
  const replayKey = queued.permits[0].correlationKey;
  assert.notEqual(replayKey, previousKey);
  const late = setProviderResult(queued, previousKey, "success");
  assert.equal(settle(late, deferredReview.id), queued);
  assert.equal(transition(late, "normal"), queued);
  const finished = succeed(late, deferredReview.id);
  assert.equal(transition(finished, "normal").phase, "normal");
});

test("a late running result cannot overwrite an observed terminal outcome", () => {
  const held = transition(transition(initial(), "closing"), "held");
  const active = admit(held, approvedBuild);
  const { correlationKey } = active.permits[0];
  const completed = resultFor(active, approvedBuild.id, "success");
  const late = setProviderResult(completed, correlationKey, "running");
  assert.equal(transition(settle(late, approvedBuild.id), "replay").phase, "replay");
});

test("a finished but retryable rollout build still requires fresh approval", () => {
  const held = transition(transition(initial(), "closing"), "held");
  const active = admit(held, approvedBuild);
  const failed = settle(resultFor(active, approvedBuild.id, "retryable"), approvedBuild.id);
  assert.equal(failed.permits.length, 0);
  assert.equal(transition(failed, "replay"), failed);
  assert.equal(admit(failed, approvedBuild), failed);
  const replacement = { ...approvedBuild, approvalId: "fresh-approval" };
  const retried = admit(reauthorize(failed, approvedBuild.approvalId, replacement.approvalId), replacement);
  assert.equal(transition(succeed(retried, replacement.id), "replay").phase, "replay");
});

test("a review already completed during drain does not run again during replay", () => {
  const closing = transition(admit(initial(), { ...deferredReview, runner: "old-sha" }), "closing");
  const held = transition(succeed(closing, deferredReview.id), "held");
  const replay = transition(succeed(admit(held, approvedBuild), approvedBuild.id), "replay");
  assert.equal(admit(replay, deferredReview), replay);
  assert.equal(transition(replay, "normal").phase, "normal");
});

test("a proven unsent call can be cleared without ever admitting it late", () => {
  const closing = transition(admit(initial(), deferredReview), "closing");
  const { correlationKey } = closing.permits[0];
  const proof = { correlationKey, callerFenced: true, earlierCallsExcluded: true, claimRecovered: true };
  assert.equal(settle(closing, deferredReview.id, { ...proof, callerFenced: false }), closing);
  assert.equal(settle(closing, deferredReview.id, { ...proof, claimRecovered: false }), closing);
  assert.equal(settle(closing, deferredReview.id, { ...proof, earlierCallsExcluded: false }), closing);
  assert.equal(settle(closing, deferredReview.id, { ...proof, correlationKey: "other-execution" }), closing);
  assert.equal(settle(resultFor(closing, deferredReview.id, "running"), deferredReview.id, proof).permits.length, 1);
  const attempted = acceptDispatchedCall(dispatchProviderCall(closing, correlationKey, 0, "default-instance"), correlationKey);
  assert.ok(providerRuns(attempted, correlationKey).size === 1, "an unfenced caller can reach the provider");
  const fenced = fenceCaller(closing, correlationKey);
  assert.equal(settle(fenceCaller(attempted, correlationKey), deferredReview.id, proof).permits.length, 1,
    "an accepted provider call prevents settling as unsent before an outcome arrives");
  const cleared = settle(fenced, deferredReview.id, proof);
  const held = transition(cleared, "held");
  assert.equal(held.phase, "held");
  assert.deepEqual(acceptDispatchedCall(dispatchProviderCall(held, correlationKey, 0, "default-instance"), correlationKey).providerAcceptances, [],
    "the old caller cannot cause an actual provider acceptance after being fenced");
  const build = admit(held, approvedBuild);
  const buildKey = build.permits[0].correlationKey;
  const unsentBuild = settle(fenceCaller(build, buildKey), approvedBuild.id, { ...proof, correlationKey: buildKey });
  assert.equal(admit(unsentBuild, approvedBuild), unsentBuild);
  const next = { ...approvedBuild, approvalId: "recovery-approval" };
  const rebuilt = succeed(admit(reauthorize(unsentBuild, approvedBuild.approvalId, next.approvalId), next), next.id);
  const replay = transition(rebuilt, "replay");
  const retried = admit(replay, deferredReview);
  assert.notEqual(retried.permits[0].correlationKey, correlationKey);
  assert.equal(transition(succeed(retried, deferredReview.id), "normal").phase, "normal");
});

test("queued and unrecognized provider states keep the permit open", () => {
  const closing = transition(admit(initial(), deferredReview), "closing");
  const { correlationKey } = closing.permits[0];
  const queued = resultFor(closing, deferredReview.id, "queued");
  assert.equal(settle(queued, deferredReview.id), queued);
  assert.equal(transition(queued, "held"), queued);
  const unrecognized = setProviderResult(queued, correlationKey, "unrecognized");
  assert.equal(settle(unrecognized, deferredReview.id), unrecognized);
  const finished = setProviderResult(unrecognized, correlationKey, "success");
  assert.equal(transition(settle(finished, deferredReview.id), "held").phase, "held");
});

test("a readable but invalid registry cannot admit ordinary work", () => {
  for (const malformed of [
    { ...initial(), attempt: undefined },
    { ...initial(), target: "" },
    { ...initial(), phase: "bad-phase" },
  ]) assert.equal(admit(malformed, ordinary[0]), malformed);
});

test("the approval pair cannot alias another rollout execution", () => {
  const first = { ...approvedBuild, attempt: "rollout:a", approvalId: "b" };
  const next = { ...approvedBuild, attempt: "rollout", approvalId: "a:b" };
  const original = { ...initial(), phase: "held", attempt: first.attempt, approvals: [first] };
  const done = succeed(admit(original, first), first.id);
  const current = admit({ ...done, attempt: next.attempt, approvals: [next] }, next);
  assert.notEqual(current.permits[0].correlationKey, done.settled[0].permit.correlationKey);
  assert.equal(settle(current, next.id), current);
});

test("a lost response cannot create a second provider run", () => {
  for (const providerIdempotent of [true, false]) {
    const active = admit({ ...initial(), providerIdempotency: providerIdempotent ? defaultIdempotency : null }, deferredReview);
    const { correlationKey } = active.permits[0];
    const delivered = acceptDispatchedCall(dispatchProviderCall(active, correlationKey, 0, "default-instance"), correlationKey);
    const restarted = JSON.parse(JSON.stringify(delivered));
    const repeated = acceptDispatchedCall(dispatchProviderCall(restarted, correlationKey, 0, "default-instance"), correlationKey);
    assert.deepEqual([...providerRuns(repeated, correlationKey)], [`provider:${correlationKey}`]);
    assert.equal(repeated.dispatched.length, providerIdempotent ? 2 : 1);
    assert.equal(settle(repeated, deferredReview.id), repeated);
  }
});

test("every required rebuild must be successful before replay", () => {
  const baseImage = { ...approvedBuild, id: "base-image", approvalId: "base-1", repo: "base", input: "base-input" };
  const plan = initial();
  const held = { ...plan, phase: "held",
    requiredBuilds: [...plan.requiredBuilds, { id: baseImage.id, repo: baseImage.repo, input: baseImage.input }],
    approvals: [approvedBuild, baseImage],
  };
  const repoReady = succeed(admit(held, approvedBuild), approvedBuild.id);
  assert.equal(transition(repoReady, "replay"), repoReady);
  const failed = settle(resultFor(admit(repoReady, baseImage), baseImage.id, "failed"), baseImage.id);
  assert.equal(transition(failed, "replay"), failed);
  const next = { ...baseImage, approvalId: "base-retry" };
  const retry = admit(reauthorize(failed, baseImage.approvalId, next.approvalId), next);
  assert.equal(transition(succeed(retry, next.id), "replay").phase, "replay");
});

test("work rejected by admission cannot reach the provider", () => {
  const held = { ...initial(), phase: "held" };
  const blocked = admit(held, deferredReview);
  assert.equal(blocked, held);
  const key = JSON.stringify(["ordinary", deferredReview.id, 0]);
  const sent = dispatchProviderCall(blocked, key, 0, "default-instance");
  assert.equal(sent, held);
  assert.deepEqual(acceptDispatchedCall(sent, key).providerAcceptances, []);
});

test("fencing a caller does not cancel a request already in transit", () => {
  const closing = transition(admit(initial(), deferredReview), "closing");
  const { correlationKey } = closing.permits[0];
  const sent = dispatchProviderCall(closing, correlationKey, 0, "default-instance");
  const fenced = fenceCaller(sent, correlationKey);
  assert.deepEqual(fenced.providerAcceptances, []);
  const proof = { correlationKey, callerFenced: true, earlierCallsExcluded: true, claimRecovered: true };
  assert.equal(settle(fenced, deferredReview.id, proof), fenced);
  assert.equal(transition(fenced, "held"), fenced);
  const accepted = acceptDispatchedCall(fenced, correlationKey);
  assert.deepEqual([...providerRuns(accepted, correlationKey)], [`provider:${correlationKey}`]);
  assert.equal(transition(accepted, "held"), accepted);
  assert.equal(transition(succeed(accepted, deferredReview.id), "held").phase, "held");
});

test("a required build missing its approval keeps the rollout held", () => {
  const held = { ...initial(), phase: "held", requiredBuilds: [
    { id: approvedBuild.id, repo: approvedBuild.repo, input: approvedBuild.input },
    { id: "base-image", repo: "base", input: "base-input" },
  ] };
  const finished = succeed(admit(held, approvedBuild), approvedBuild.id);
  assert.equal(transition(finished, "replay"), finished);
});

test("only the host holding the permit can dispatch", () => {
  const active = admit(initial(), { ...deferredReview, host: 1 });
  const { correlationKey } = active.permits[0];
  assert.equal(dispatchProviderCall(active, correlationKey, 0, "default-instance"), active);
  const sent = dispatchProviderCall(active, correlationKey, 1, "default-instance");
  assert.deepEqual([...providerRuns(acceptDispatchedCall(sent, correlationKey), correlationKey)], [`provider:${correlationKey}`]);
});

test("the same approval identity cannot authorize two builds", () => {
  const otherBuild = { ...approvedBuild, id: "base-image", repo: "base", input: "base-input" };
  const state = { ...initial(), phase: "held", approvals: [approvedBuild, otherBuild] };
  assert.equal(admit(state, approvedBuild), state);
  assert.equal(admit(state, otherBuild), state);
  const active = admit({ ...initial(), phase: "held" }, approvedBuild);
  const conflict = { ...active, approvals: [otherBuild] };
  assert.equal(admit(conflict, otherBuild), conflict);
});

test("a result cannot certify an approval without a matching provider acceptance", () => {
  const active = admit({ ...initial(), phase: "held" }, approvedBuild);
  const { correlationKey } = active.permits[0];
  const sent = dispatchProviderCall(active, correlationKey, 0, "default-instance");
  assert.equal(setProviderResult(sent, correlationKey, "success"), sent);
  assert.equal(transition(settle(sent, approvedBuild.id), "replay"), sent);
  const accepted = acceptDispatchedCall(sent, correlationKey);
  assert.equal(setProviderResult(accepted, correlationKey, "success", "another-run"), accepted);
  assert.equal(transition(succeed(accepted, approvedBuild.id), "replay").phase, "replay");
});

test("a restarted process on the same host cannot dispatch with the prior permit", () => {
  const active = admit(initial(), { ...deferredReview, host: 0, instance: "original" });
  const { correlationKey } = active.permits[0];
  assert.equal(dispatchProviderCall(active, correlationKey, 0, "replacement"), active);
  const sent = dispatchProviderCall(active, correlationKey, 0, "original");
  assert.deepEqual([...providerRuns(acceptDispatchedCall(sent, correlationKey), correlationKey)], [`provider:${correlationKey}`]);
});

test("a malformed approval list denies admission without throwing", () => {
  for (const approvals of [undefined, null, [null], ["approval"], [{ ...approvedBuild, attempt: 10 }]]) {
    const malformed = { ...initial(), approvals };
    assert.equal(admit(malformed, ordinary[0]), malformed);
  }
});

test("claim writes and unsent settlement cannot leave a late claim", () => {
  const active = admit(initial(), { ...deferredReview, instance: "original" });
  const { correlationKey } = active.permits[0];
  const caller = { host: 0, instance: "original" };
  const closing = transition(active, "closing");
  const claimed = writeClaim(closing, correlationKey, caller);
  assert.deepEqual(claimed.claims, [correlationKey]);
  const proof = { correlationKey, callerFenced: true, earlierCallsExcluded: true, claimRecovered: true };
  for (const before of [closing, claimed]) {
    const fenced = fenceCaller(before, correlationKey);
    assert.equal(writeClaim(fenced, correlationKey, caller), fenced);
    assert.equal(settle(fenced, deferredReview.id, { ...proof, claimRecovered: false }), fenced);
    const settled = settle(fenced, deferredReview.id, proof);
    assert.notEqual(settled, fenced);
    assert.deepEqual(settled.claims, []);
    assert.equal(writeClaim(settled, correlationKey, caller), settled);
    assert.equal(transition(settled, "held").phase, "held");
  }
});

test("verified rejection clears only the matching transmission", () => {
  const active = admit({ ...initial(), providerIdempotency: defaultIdempotency }, deferredReview);
  const { correlationKey } = active.permits[0];
  const closing = transition(active, "closing");
  const sent = dispatchProviderCall(closing, correlationKey, 0, "default-instance");
  const retried = dispatchProviderCall(sent, correlationKey, 0, "default-instance");
  const [first, second] = retried.inTransit;
  const fenced = fenceCaller(retried, correlationKey);
  const proof = { correlationKey, callerFenced: true, earlierCallsExcluded: true, claimRecovered: true };
  const evidence = { correlationKey, id: first.id, status: "rejected-before-start", reference: "provider refusal for first request" };
  assert.equal(recordRejectedTransmission(fenced, { ...evidence, correlationKey: "different-permit" }), fenced);
  assert.equal(recordRejectedTransmission(fenced, { ...evidence, status: "unknown" }), fenced);
  const oneLeft = recordRejectedTransmission(fenced, evidence);
  assert.deepEqual(oneLeft.inTransit, [second]);
  assert.equal(settle(recordRejectedTransmission(oneLeft, evidence), deferredReview.id, proof), oneLeft);
  const refused = recordRejectedTransmission(oneLeft, { ...evidence, id: second.id, reference: "provider refusal for second request" });
  assert.deepEqual(refused.providerAcceptances, []);
  assert.equal(transition(settle(refused, deferredReview.id, proof), "held").phase, "held");
});

test("missing replay selection cannot act as an implicit deferral", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  for (const invalid of [undefined, null, "", ["  "], [deferredReview.id, deferredReview.id]]) {
    const broken = { ...replay, replay: invalid };
    assert.equal(transition(broken, "normal"), broken);
  }
  assert.equal(transition(selectReplay(replay, []), "normal").phase, "normal");
});

test("a success on the previous runner revision cannot complete the current target", () => {
  const held = { ...initial(), phase: "held" };
  const done = succeed(admit(held, approvedBuild), approvedBuild.id);
  const changed = { ...done, target: "replacement-sha" };
  assert.equal(transition(changed, "replay"), changed);
  const next = { ...approvedBuild, approvalId: "revision-approval", runner: changed.target };
  const current = admit(selectReplay({ ...changed, approvals: [next] }), next);
  assert.equal(transition(succeed(current, next.id), "replay").phase, "replay");
});

test("a rebuild permit for the old target cannot dispatch after the target changes", () => {
  const active = admit({ ...initial(), phase: "held" }, approvedBuild);
  const { correlationKey, host, instance } = active.permits[0];
  const changed = { ...active, target: "new-target" };
  assert.equal(dispatchProviderCall(changed, correlationKey, host, instance), changed);
  const moved = { ...active, attempt: "new-attempt" };
  assert.equal(dispatchProviderCall(moved, correlationKey, host, instance), moved);
});

test("a saved deferral must still match its failed execution at release", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [], mergeHolds: ["owner/repo#1"] };
  const incomplete = { ...replay, replayDeferrals: [{ id: deferredReview.id }] };
  assert.equal(transition(incomplete, "normal"), incomplete);
  const active = admit(replay, deferredReview);
  const { correlationKey } = active.permits[0];
  const failed = settle(resultFor(active, deferredReview.id, "failed"), deferredReview.id);
  const deferral = { id: deferredReview.id, owner: "operator", evidence: { correlationKey, reference: "verified failure" }, scopes: [{ kind: "merge", target: "owner/repo#1" }] };
  const wrongKey = { ...deferral, evidence: { ...deferral.evidence, correlationKey: "stale-run" } };
  const invalid = { ...failed, replayDeferrals: [wrongKey] };
  assert.equal(transition(invalid, "normal"), invalid);
  assert.equal(transition(deferReplay(failed, deferral), "normal").phase, "normal");
});

test("all selected original intents must succeed or have verified deferrals", () => {
  const second = { ...deferredReview, id: "second-review" };
  const replay = selectReplay({ ...initial(), phase: "replay", requiredBuilds: [], mergeHolds: ["owner/repo#2"] }, [deferredReview.id, second.id]);
  const firstDone = succeed(admit(replay, deferredReview), deferredReview.id);
  assert.equal(transition(firstDone, "normal"), firstDone);
  const next = admit(firstDone, second);
  const finished = succeed(next, second.id);
  assert.equal(transition(finished, "normal").phase, "normal");

  const failed = settle(resultFor(next, second.id, "failed"), second.id);
  assert.equal(transition(failed, "normal"), failed);
  const deferred = deferReplay(failed, {
    id: second.id, owner: "operator", scopes: [{ kind: "merge", target: "owner/repo#2" }],
    evidence: { correlationKey: next.permits[0].correlationKey, reference: "verified second failure" },
  });
  assert.equal(transition(deferred, "normal").phase, "normal");
});

test("release rechecks required builds after the target changes during replay", () => {
  const held = selectReplay({ ...initial(), phase: "held" }, []);
  const replay = transition(succeed(admit(held, approvedBuild), approvedBuild.id), "replay");
  assert.equal(transition(replay, "normal").phase, "normal");
  const changed = { ...replay, target: "new-target", attempt: "new-attempt" };
  assert.equal(transition(changed, "normal"), changed);
});

test("only a verified degraded approval for the failed current build permits release", () => {
  const held = selectReplay({ ...initial(), phase: "held" }, []);
  const active = admit(held, approvedBuild);
  const failed = settle(resultFor(active, approvedBuild.id, "failed"), approvedBuild.id);
  assert.equal(transition(failed, "replay"), failed);
  const exception = { ...approvedBuild, owner: "operator", reference: "verified failure", heldWork: "owner/repo intake", correlationKey: active.permits[0].correlationKey };
  for (const mismatch of [{ runner: "old-sha" }, { attempt: "old-attempt" }, { id: "other-build" },
    { correlationKey: "other-run" }, { approvalId: "other-approval" }, { input: "other-input" }, { heldWork: "" }, { owner: "" }]) {
    const blocked = { ...failed, degradedBuilds: [{ ...exception, ...mismatch }] };
    assert.equal(transition(blocked, "replay"), blocked);
  }
  const recorded = { ...failed, degradedBuilds: [exception] };
  const protectedRepo = { ...recorded, repoHolds: [approvedBuild.repo] };
  const replay = transition(protectedRepo, "replay");
  assert.equal(replay.phase, "replay");
  const released = transition(replay, "normal");
  assert.equal(released.phase, "normal");
  assert.equal(admit(released, { ...ordinary[0], repo: approvedBuild.repo }), released);
  const unrelated = { ...released, intents: { ...released.intents, [ordinary[0].id]: { ...released.intents[ordinary[0].id], repo: "owner/unaffected" } } };
  assert.equal(admit(unrelated, ordinary[0]).permits.length, 1);
  assert.equal(transition({ ...replay, repoHolds: [] }, "normal").phase, "replay");
  assert.equal(transition(recorded, "replay"), recorded);
  const revoked = { ...replay, degradedBuilds: [] };
  assert.equal(transition(revoked, "normal"), revoked);
});

test("a selected resume intent can settle under limited replay", () => {
  const resume = { kind: "resume", id: "prior-resume", runner: "target-sha" };
  const held = selectReplay({ ...initial(), phase: "held" }, [resume.id]);
  const replay = transition(succeed(admit(held, approvedBuild), approvedBuild.id), "replay");
  assert.equal(admit(replay, { ...resume, id: "unselected-resume" }), replay);
  const resumed = admit(replay, resume);
  assert.equal(resumed.permits[0].kind, "resume");
  const { correlationKey, host, instance } = resumed.permits[0];
  for (const change of [{ target: "new-target" }, { attempt: "new-attempt" }]) {
    const stale = { ...resumed, ...change };
    assert.equal(dispatchProviderCall(stale, correlationKey, host, instance), stale);
  }
  assert.equal(transition(succeed(resumed, resume.id), "normal").phase, "normal");
});

test("an invalidated replay settles outstanding permits before held rebuild recovery", () => {
  const plan = initial();
  const held = { ...plan, phase: "held", intents: { ...plan.intents, [deferredReview.id]: { ...plan.intents[deferredReview.id], repo: "owner/unaffected" } } };
  const active = admit(held, approvedBuild);
  const failed = settle(resultFor(active, approvedBuild.id, "failed"), approvedBuild.id);
  const degraded = { ...approvedBuild, owner: "operator", reference: "verified failure", heldWork: "repository admission", correlationKey: active.permits[0].correlationKey };
  const replay = transition({ ...failed, degradedBuilds: [degraded], repoHolds: [approvedBuild.repo] }, "replay");
  const running = resultFor(admit(replay, deferredReview), deferredReview.id, "running");
  const revoked = { ...running, degradedBuilds: [] };
  assert.equal(transition(revoked, "held"), revoked);
  const completed = succeed(revoked, deferredReview.id);
  const recover = transition(completed, "held");
  assert.equal(recover.phase, "held");
  const next = { ...approvedBuild, approvalId: "recovery" };
  const retried = admit(reauthorize(recover, approvedBuild.approvalId, next.approvalId), next);
  const rechecked = transition(succeed(retried, next.id), "replay");
  assert.equal(transition(rechecked, "normal").phase, "normal");
});

test("repository holds use the authoritative intent target for admission and dispatch", () => {
  const id = "prior-resume";
  const resume = { kind: "resume", id, runner: "target-sha" };
  const allowed = initial();
  const admitted = admit(allowed, resume);
  const { correlationKey, host, instance } = admitted.permits[0];
  const held = { ...allowed, repoHolds: [approvedBuild.repo] };
  assert.equal(admit(held, resume), held);
  assert.equal(admit(held, { ...resume, repo: "owner/other" }), held);
  const newlyHeld = { ...admitted, repoHolds: held.repoHolds };
  assert.equal(dispatchProviderCall(newlyHeld, correlationKey, host, instance), newlyHeld);
  const unresolved = { ...allowed, intents: {} };
  assert.equal(admit(unresolved, resume), unresolved);
  const lostTarget = { ...admitted, intents: {} };
  assert.equal(dispatchProviderCall(lostTarget, correlationKey, host, instance), lostTarget);
});

test("a corrupt replay record denies dispatch and claim without throwing", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  const active = admit(replay, deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const broken = { ...active, replay: undefined };
  assert.equal(dispatchProviderCall(broken, correlationKey, host, instance), broken);
  assert.equal(writeClaim(broken, correlationKey, { host, instance }), broken);
});

test("an explicit empty replay plan still needs current attempt and target approval", () => {
  const held = selectReplay({ ...initial(), phase: "held", requiredBuilds: [] }, []);
  const replay = transition(held, "replay");
  assert.equal(transition(replay, "normal").phase, "normal");
  for (const change of [{ target: "new-target" }, { attempt: "new-attempt" }]) {
    const stale = { ...replay, ...change };
    assert.equal(transition(stale, "normal"), stale);
    const paused = transition(stale, "held");
    assert.equal(paused.phase, "held");
    assert.equal(transition(paused, "replay"), paused);
    const reapproved = selectReplay(paused);
    assert.equal(transition(transition(reapproved, "replay"), "normal").phase, "normal");
  }
});

test("a verified deferral cannot release work without independent protection", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  const active = admit(replay, deferredReview);
  const failed = settle(resultFor(active, deferredReview.id, "failed"), deferredReview.id);
  const deferral = {
    id: deferredReview.id, owner: "operator", evidence: { correlationKey: active.permits[0].correlationKey, reference: "terminal failure" },
    scopes: [{ kind: "repo-intake", target: approvedBuild.repo }],
  };
  const unprotected = { ...failed, replayDeferrals: [deferral] };
  assert.equal(transition(unprotected, "normal"), unprotected);
  assert.equal(deferReplay(failed, deferral), failed);
  const protectedRepo = { ...failed, repoHolds: [approvedBuild.repo] };
  const recorded = deferReplay(protectedRepo, deferral);
  const released = transition(recorded, "normal");
  assert.equal(released.phase, "normal");
  assert.equal(admit(released, ordinary[0]), released);
  const lostHold = { ...recorded, repoHolds: [] };
  assert.equal(transition(lostHold, "normal"), lostHold);
});

test("mutating the replay selection requires new approval even at the same SHA", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  assert.equal(transition(replay, "normal"), replay);
  const rewritten = { ...replay, replay: [] };
  assert.equal(transition(rewritten, "normal"), rewritten);
  assert.equal(transition(rewritten, "held").phase, "held");
});

test("a selected intent ID cannot authorize or complete a different operation", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  const impostor = { ...deferredReview, kind: "launch" };
  assert.equal(admit(replay, impostor), replay);
  const prior = { ...initial(), intents: { ...replay.intents, [impostor.id]: { repo: approvedBuild.repo, kind: "launch" } } };
  const previousLaunch = succeed(admit(prior, impostor), impostor.id).settled[0];
  const stale = { ...replay, settled: [previousLaunch] };
  assert.equal(transition(stale, "normal"), stale);
  const permitted = admit(stale, deferredReview);
  assert.equal(permitted.permits[0].kind, "review");
  assert.equal(transition(succeed(permitted, deferredReview.id), "normal").phase, "normal");
});

test("reservation and revocation account for either dispatch ordering", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  const active = admit(replay, deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const changes = { target: "replacement-target" };
  const invalidated = { ...active, ...changes };
  assert.equal(reserveProviderCall(invalidated, correlationKey, host, instance), invalidated);
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const [send] = reserved.reservedSends;
  const afterReservation = { ...reserved, ...changes };
  assert.equal(transition(afterReservation, "held"), afterReservation);
  const sent = transmitReservedCall(afterReservation, send, host, instance);
  assert.deepEqual(sent.inTransit, [{ id: send.id, correlationKey }]);
  assert.equal(transition(sent, "held"), sent);
  const finished = succeed(acceptDispatchedCall(sent, correlationKey), deferredReview.id);
  assert.equal(transition(finished, "held").phase, "held");
});

test("deferral protections must cover the originally selected repository or PR", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [], repoHolds: [], mergeHolds: ["owner/repo#2"] };
  const active = admit(replay, deferredReview);
  const failed = settle(resultFor(active, deferredReview.id, "failed"), deferredReview.id);
  const evidence = { correlationKey: active.permits[0].correlationKey, reference: "terminal failure" };
  const protectedElsewhere = { ...failed, repoHolds: ["owner/other"] };
  for (const scope of [{ kind: "repo-intake", target: "owner/other" }, { kind: "merge", target: "owner/repo#2" }]) {
    assert.equal(deferReplay(protectedElsewhere, { id: deferredReview.id, owner: "operator", evidence, scopes: [scope] }), protectedElsewhere);
  }
  const protectedPr = { ...failed, mergeHolds: ["owner/repo#1"] };
  const deferred = deferReplay(protectedPr, { id: deferredReview.id, owner: "operator", evidence, scopes: [{ kind: "merge", target: "owner/repo#1" }] });
  assert.equal(transition(deferred, "normal").phase, "normal");
});

test("approval metadata cannot turn an original review into a rollout build permit", () => {
  const current = initial();
  const malformed = { ...deferredReview, attempt: current.attempt, approvalId: approvedBuild.approvalId };
  assert.equal(admit(current, malformed), current);
  const allowed = admit(current, deferredReview);
  const { correlationKey, host, instance } = allowed.permits[0];
  assert.equal(allowed.permits[0].type, "ordinary");
  const held = { ...allowed, repoHolds: [approvedBuild.repo] };
  assert.equal(reserveProviderCall(held, correlationKey, host, instance), held);
});

test("a terminal run cannot close a permit with an unreconciled resend", () => {
  const active = transition(admit({ ...initial(), providerIdempotency: defaultIdempotency }, deferredReview), "closing");
  const { correlationKey, host, instance } = active.permits[0];
  const sent = dispatchProviderCall(active, correlationKey, host, instance);
  const sentAgain = dispatchProviderCall(sent, correlationKey, host, instance);
  const first = acceptDispatchedCall(sentAgain, correlationKey);
  const observed = setProviderResult(first, correlationKey, "success");
  assert.equal(settle(observed, deferredReview.id), observed);
  assert.equal(transition(observed, "held"), observed);
  const accepted = acceptDispatchedCall(observed, correlationKey);
  assert.deepEqual([...providerRuns(accepted, correlationKey)], [`provider:${correlationKey}`], "the resend returned the same provider run");
  assert.equal(transition(settle(accepted, deferredReview.id), "held").phase, "held");
  const [retry] = observed.inTransit;
  const rejected = recordRejectedTransmission(observed, { ...retry, status: "rejected-before-start", reference: "retry was rejected" });
  assert.equal(transition(settle(rejected, deferredReview.id), "held").phase, "held");
});

test("a revoked or replaced build approval cannot reserve a new send", () => {
  const active = admit({ ...initial(), phase: "held" }, approvedBuild);
  const { correlationKey, host, instance } = active.permits[0];
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  for (const approvals of [[], [{ ...approvedBuild, input: "replacement-input" }], [{ ...approvedBuild, repo: "owner/other" }]]) {
    const invalidated = { ...active, approvals };
    assert.equal(reserveProviderCall(invalidated, correlationKey, host, instance), invalidated);
  }
  const revoked = { ...reserved, approvals: [] };
  const sent = transmitReservedCall(revoked, reserved.reservedSends[0], host, instance);
  assert.equal(sent.inTransit.length, 1, "a reservation already recorded must be reconciled");
});

test("normal intake permits only separately approved repair for a held repository", () => {
  const repair = { ...approvedBuild, repair: true, approvalId: "repair-approval" };
  const normal = { ...initial(), repoHolds: [approvedBuild.repo], repairApprovals: [repair] };
  assert.equal(admit(normal, approvedBuild), normal);
  assert.equal(admit(normal, { ...repair, approvalId: "unknown-approval" }), normal);
  assert.equal(admit(normal, ordinary[0]), normal);
  const active = admit(normal, repair);
  assert.equal(active.permits[0].type, "repair-build");
  const repaired = succeed(active, repair.id);
  assert.equal(admit(repaired, repair), repaired);
  assert.equal(admit(repaired, ordinary[0]), repaired, "repair success does not itself lift the repository hold");
});

test("missing or malformed permit and settlement ledgers fail closed", () => {
  for (const field of ["permits", "settled"]) {
    for (const value of [undefined, null, {}, [null], [{}]]) {
      const broken = { ...initial(), [field]: value };
      assert.equal(admit(broken, ordinary[0]), broken);
    }
  }
});

test("duplicate acceptance of an earlier send cannot clear a later resend", () => {
  const active = transition(admit({ ...initial(), providerIdempotency: defaultIdempotency }, deferredReview), "closing");
  const { correlationKey, host, instance } = active.permits[0];
  const sent = dispatchProviderCall(active, correlationKey, host, instance);
  const repeated = dispatchProviderCall(sent, correlationKey, host, instance);
  const [first, retry] = repeated.inTransit;
  const accepted = acceptProviderCall(repeated, first.correlationKey, first.id);
  const observed = setProviderResult(accepted, correlationKey, "success");
  assert.equal(acceptProviderCall(observed, first.correlationKey, first.id), observed);
  assert.equal(settle(observed, deferredReview.id), observed);
  const reconciled = acceptProviderCall(observed, retry.correlationKey, retry.id);
  assert.equal(transition(settle(reconciled, deferredReview.id), "held").phase, "held");
});

test("returning to the old attempt or target does not restore a superseded replay plan", () => {
  const held = selectReplay({ ...initial(), phase: "held", requiredBuilds: [] }, []);
  const replay = transition(held, "replay");
  for (const field of ["attempt", "target"]) {
    const changed = changeRollout(replay, { [field]: "intermediate" });
    assert.equal(transition(changed, "normal"), changed);
    const restored = changeRollout(changed, { [field]: held[field] });
    assert.equal(transition(restored, "normal"), restored);
    const paused = transition(restored, "held");
    assert.equal(transition(paused, "replay"), paused);
    assert.equal(transition(transition(selectReplay(paused, []), "replay"), "normal").phase, "normal");
  }
});

test("a resend accepted as a different provider run keeps the permit open", () => {
  const active = transition(admit({ ...initial(), providerIdempotency: defaultIdempotency }, deferredReview), "closing");
  const { correlationKey, host, instance } = active.permits[0];
  const sent = dispatchProviderCall(dispatchProviderCall(active, correlationKey, host, instance), correlationKey, host, instance);
  const [first, resend] = sent.inTransit;
  const accepted = acceptProviderCall(sent, correlationKey, first.id, `provider:${correlationKey}`);
  const terminal = setProviderResult(accepted, correlationKey, "success");
  const conflicting = acceptProviderCall(terminal, correlationKey, resend.id, "different-provider-run");
  assert.equal(conflicting.inTransit.length, 0);
  assert.equal(settle(conflicting, deferredReview.id), conflicting);
  assert.equal(transition(conflicting, "held"), conflicting);
});

test("replay permits are bound to the selected plan version", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  const active = admit(replay, deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const newPlan = selectReplay(active, [deferredReview.id, "second-review"]);
  assert.equal(reserveProviderCall(newPlan, correlationKey, host, instance), newPlan);
  assert.equal(writeClaim(newPlan, correlationKey, { host, instance }), newPlan);
});

test("a reservation cannot transmit without its valid open permit", () => {
  const active = admit(initial(), deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const [send] = reserved.reservedSends;
  for (const change of [{ phase: "unknown" }, { permits: [] }, { permits: [{ ...active.permits[0], instance: "replacement" }] }]) {
    const broken = { ...reserved, ...change };
    assert.equal(transmitReservedCall(broken, send, host, instance), broken);
  }
  const closing = transition(reserved, "closing");
  assert.equal(transmitReservedCall(closing, send, host, instance).inTransit.length, 1);
});

test("held rejects ordinary permits while closing drains permits from normal", () => {
  const active = admit(initial(), deferredReview);
  const permit = active.permits[0];
  const { correlationKey, host, instance } = permit;
  for (const forged of [permit, { ...permit, phase: "held" }]) {
    const held = { ...active, phase: "held", permits: [forged] };
    assert.equal(writeClaim(held, correlationKey, { host, instance }), held);
    assert.equal(dispatchProviderCall(held, correlationKey, host, instance), held);
  }
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const held = { ...reserved, phase: "held" };
  assert.equal(transmitReservedCall(held, reserved.reservedSends[0], host, instance), held);
  const closing = transition(active, "closing");
  assert.equal(dispatchProviderCall(closing, correlationKey, host, instance).inTransit.length, 1);
});

test("invalid replacement approval IDs leave the current failed approval intact", () => {
  const held = { ...initial(), phase: "held" };
  const failed = settle(resultFor(admit(held, approvedBuild), approvedBuild.id, "failed"), approvedBuild.id);
  for (const id of ["", "  ", undefined, null, 4]) {
    assert.equal(reauthorize(failed, approvedBuild.approvalId, id), failed);
  }
  const next = { ...approvedBuild, approvalId: "replacement-approved" };
  const retried = admit(reauthorize(failed, approvedBuild.approvalId, next.approvalId), next);
  assert.equal(retried.permits[0].approvalId, next.approvalId);
});

test("malformed send ledgers refuse reservations, transmissions, and settlement", () => {
  const active = admit(initial(), deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const [send] = reserved.reservedSends;
  const sent = transmitReservedCall(reserved, send, host, instance);
  const finished = resultFor(acceptDispatchedCall(sent, correlationKey), deferredReview.id, "success");
  for (const field of ["reservedSends", "inTransit"]) {
    for (const value of [undefined, null, {}, [null], [{}], [{ ...send, id: 0 }], [{ ...send, correlationKey: " " }]]) {
      const malformed = { ...reserved, [field]: value };
      assert.equal(reserveProviderCall(malformed, correlationKey, host, instance), malformed);
      assert.equal(transmitReservedCall(malformed, send, host, instance), malformed);
      const malformedFinished = { ...finished, [field]: value };
      assert.equal(settle(malformedFinished, deferredReview.id), malformedFinished);
    }
  }
});

test("changing the target retires build approvals without losing prior reservations", () => {
  const active = admit({ ...initial(), phase: "held" }, approvedBuild);
  const { correlationKey, host, instance } = active.permits[0];
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const changed = changeRollout(reserved, { target: "intermediate-target" });
  const restored = changeRollout(changed, { target: active.target });
  const copiedApproval = { ...restored, approvals: [approvedBuild], providerIdempotency: defaultIdempotency };
  assert.equal(reserveProviderCall(copiedApproval, correlationKey, host, instance), copiedApproval);
  const sent = transmitReservedCall(restored, reserved.reservedSends[0], host, instance);
  assert.equal(sent.inTransit.length, 1);
  const settled = succeed(acceptDispatchedCall(sent, correlationKey), approvedBuild.id);
  assert.equal(settled.permits.length, 0);
  const stale = selectReplay({ ...settled, approvals: [approvedBuild] });
  assert.equal(transition(stale, "replay"), stale);
  const replacement = { ...approvedBuild, approvalId: "revised-approval" };
  const newlyApproved = { ...stale, approvals: [replacement] };
  assert.equal(transition(succeed(admit(newlyApproved, replacement), replacement.id), "replay").phase, "replay");
});

test("invalid ordinary requests cannot store a malformed permit", () => {
  const normal = initial();
  for (const changes of [{ runner: undefined }, { runner: " " }, { instance: "" }, { host: "other" }]) {
    assert.equal(admit(normal, { ...ordinary[0], ...changes }), normal);
  }
  const active = admit(normal, ordinary[0]);
  assert.equal(transition(active, "closing").phase, "closing");
});

test("losing an in-flight resend row does not certify its outcome", () => {
  const active = transition(admit({ ...initial(), providerIdempotency: defaultIdempotency }, deferredReview), "closing");
  const { correlationKey, host, instance } = active.permits[0];
  const dispatched = dispatchProviderCall(dispatchProviderCall(active, correlationKey, host, instance), correlationKey, host, instance);
  const [first, retry] = dispatched.inTransit;
  const known = setProviderResult(acceptProviderCall(dispatched, correlationKey, first.id), correlationKey, "success");
  const missing = { ...known, inTransit: [] };
  assert.equal(settle(missing, deferredReview.id), missing);
  const reconciled = recordRejectedTransmission(known, { ...retry, status: "rejected-before-start", reference: "refused" });
  assert.equal(transition(settle(reconciled, deferredReview.id), "held").phase, "held");
});

test("orphaned transport records refuse another send", () => {
  const active = admit(initial(), deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const sent = transmitReservedCall(reserved, reserved.reservedSends[0], host, instance);
  const accepted = acceptDispatchedCall(sent, correlationKey);
  for (const current of [reserved, sent, accepted]) {
    for (const dispatched of [[], [{ ...current.dispatched[0], correlationKey: "other-request" }]]) {
      const broken = { ...current, dispatched };
      assert.equal(reserveProviderCall(broken, correlationKey, host, instance), broken);
    }
  }
});

test("a missing provider outcome does not poison the registry", () => {
  const active = transition(admit(initial(), deferredReview), "closing");
  const known = resultFor(active, deferredReview.id, "queued");
  const { correlationKey } = known.permits[0];
  for (const outcome of [undefined, null, "", " ", 42]) {
    assert.equal(setProviderResult(known, correlationKey, outcome), known);
  }
  const finished = setProviderResult(known, correlationKey, "success");
  assert.equal(transition(settle(finished, deferredReview.id), "held").phase, "held");
});

test("closing drains an existing repair without admitting another", () => {
  const repair = { ...approvedBuild, repair: true, approvalId: "repair-approval" };
  const normal = { ...initial(), repoHolds: [repair.repo], repairApprovals: [repair] };
  const closing = transition(admit(normal, repair), "closing");
  const { correlationKey, host, instance } = closing.permits[0];
  const reserved = reserveProviderCall(closing, correlationKey, host, instance);
  assert.equal(reserved.reservedSends.length, 1);
  for (const changes of [{ repairApprovals: [] }, { repoHolds: [] }]) {
    const revoked = { ...closing, ...changes };
    assert.equal(reserveProviderCall(revoked, correlationKey, host, instance), revoked);
  }
  const sent = transmitReservedCall(reserved, reserved.reservedSends[0], host, instance);
  const settled = succeed(acceptDispatchedCall(sent, correlationKey), repair.id);
  const freshRepair = { ...repair, approvalId: "other-repair", id: "other-image" };
  const withApproval = { ...settled, repairApprovals: [repair, freshRepair] };
  assert.equal(admit(withApproval, freshRepair), withApproval);
  assert.equal(transition(withApproval, "held").phase, "held");
});

test("build success needs its matching provider receipt and terminal result at each release gate", () => {
  const held = selectReplay({ ...initial(), phase: "held" }, []);
  const built = succeed(admit(held, approvedBuild), approvedBuild.id);
  const [acceptance] = built.providerAcceptances;
  const { correlationKey, providerRunId } = acceptance;
  const replay = transition(built, "replay");
  for (const fields of [
    { providerAcceptances: [] },
    { providerAcceptances: [{ ...acceptance, providerRunId: "different-run" }] },
    { externalRuns: {} },
    { externalRuns: { [correlationKey]: { id: providerRunId, outcome: "running" } } },
  ]) {
    const brokenBuild = { ...built, ...fields };
    const brokenReplay = { ...replay, ...fields };
    assert.equal(transition(brokenBuild, "replay").phase, "held");
    assert.notEqual(transition(brokenReplay, "normal").phase, "normal");
  }
  assert.equal(transition(replay, "normal").phase, "normal");
});

test("losing a permit cannot hide reserved or in-flight sends from the drain", () => {
  const closing = transition(admit(initial(), deferredReview), "closing");
  const { correlationKey, host, instance } = closing.permits[0];
  const reserved = reserveProviderCall(closing, correlationKey, host, instance);
  const sent = transmitReservedCall(reserved, reserved.reservedSends[0], host, instance);
  for (const current of [reserved, sent]) {
    const orphan = { ...current, permits: [] };
    assert.equal(transition(orphan, "held").phase, "closing");
  }
  const settled = succeed(acceptDispatchedCall(sent, correlationKey), deferredReview.id);
  assert.equal(transition(settled, "held").phase, "held");
});

test("a duplicate or already transmitted reservation cannot be sent", () => {
  const active = admit(initial(), deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const [send] = reserved.reservedSends;
  const sent = transmitReservedCall(reserved, send, host, instance);
  const accepted = acceptDispatchedCall(sent, correlationKey);
  for (const duplicate of [
    { ...reserved, reservedSends: [send, send] },
    { ...sent, reservedSends: [send] },
    { ...accepted, reservedSends: [send] },
  ]) {
    assert.equal(transmitReservedCall(duplicate, send, host, instance), duplicate);
  }
  assert.equal(sent.inTransit.length, 1);
});

test("restoring a revoked degradation cannot revive a replay permit", () => {
  const plan = initial();
  const held = { ...plan, phase: "held", intents: {
    ...plan.intents, [deferredReview.id]: { ...plan.intents[deferredReview.id], repo: "owner/unaffected" },
  } };
  const build = admit(held, approvedBuild);
  const failed = settle(resultFor(build, approvedBuild.id, "failed"), approvedBuild.id);
  const key = build.permits[0].correlationKey;
  const exception = { ...approvedBuild, owner: "operator", reference: "failed build", heldWork: "repository intake", correlationKey: key };
  const replay = transition({ ...failed, degradedBuilds: [exception], repoHolds: [approvedBuild.repo] }, "replay");
  const active = admit(replay, deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const reserved = reserveProviderCall(active, correlationKey, host, instance);
  const restored = { ...revokeDegradation(reserved, key), degradedBuilds: [exception], providerIdempotency: defaultIdempotency };
  assert.equal(reserveProviderCall(restored, correlationKey, host, instance), restored);
  assert.equal(transition(restored, "held"), restored);

  const sent = transmitReservedCall(restored, reserved.reservedSends[0], host, instance);
  const settled = succeed(acceptDispatchedCall(sent, correlationKey), deferredReview.id);
  assert.equal(transition(settled, "normal"), settled);
  const paused = transition(settled, "held");
  assert.equal(transition(paused, "replay"), paused);
  const replacement = { ...approvedBuild, approvalId: "fresh-build" };
  const fresh = admit(reauthorize(paused, approvedBuild.approvalId, replacement.approvalId), replacement);
  const rechecked = transition(succeed(fresh, replacement.id), "replay");
  assert.equal(transition(rechecked, "normal").phase, "normal");
});

test("drain cannot advance after an outstanding claim loses its permit", () => {
  const active = admit(initial(), deferredReview);
  const permit = active.permits[0];
  const claimed = writeClaim(active, permit.correlationKey, permit);
  const closing = transition(claimed, "closing");
  const orphan = { ...closing, permits: [] };
  assert.equal(transition(orphan, "held"), orphan);
  assert.equal(admit({ ...orphan, phase: "normal" }, ordinary[0]).permits.length, 0);
  assert.equal(transition(succeed(closing, deferredReview.id), "held").phase, "held");
});

test("release requires provider evidence for completed or deferred replay", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [], mergeHolds: ["owner/repo#1"] };
  const active = admit(replay, deferredReview);
  const { correlationKey } = active.permits[0];
  const deferral = { id: deferredReview.id, owner: "operator", scopes: [{ kind: "merge", target: "owner/repo#1" }],
    evidence: { correlationKey, reference: "verified failure" } };
  const completed = succeed(active, deferredReview.id);
  const failed = settle(resultFor(active, deferredReview.id, "failed"), deferredReview.id);
  const deferred = deferReplay(failed, deferral);
  for (const current of [completed, deferred]) {
    assert.equal(transition(current, "normal").phase, "normal");
    const missingResult = { ...current, externalRuns: {} };
    assert.equal(transition(missingResult, "normal"), missingResult);
  }
  const unverified = { ...failed, externalRuns: {} };
  assert.equal(deferReplay(unverified, deferral), unverified);
});

test("enabling idempotency cannot authorize a resend of an earlier unprotected call", () => {
  const active = admit(initial(), deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const sent = dispatchProviderCall(active, correlationKey, host, instance);
  const enabled = { ...sent, providerIdempotency: defaultIdempotency };
  assert.equal(reserveProviderCall(enabled, correlationKey, host, instance), enabled);
  const protectedCall = dispatchProviderCall({ ...active, providerIdempotency: defaultIdempotency }, correlationKey, host, instance);
  assert.equal(reserveProviderCall(protectedCall, correlationKey, host, instance).dispatched.length, 2);
  const disabled = { ...protectedCall, providerIdempotency: null };
  assert.equal(reserveProviderCall(disabled, correlationKey, host, instance), disabled);
  const retry = reserveProviderCall(protectedCall, correlationKey, host, instance);
  const revoked = { ...retry, providerIdempotency: null };
  assert.equal(transmitReservedCall(revoked, retry.reservedSends[0], host, instance), revoked);
});

test("closing needs evidence for each settled provider outcome", () => {
  const closing = transition(admit(initial(), deferredReview), "closing");
  for (const outcome of ["success", "failed", "retryable"]) {
    const finished = settle(resultFor(closing, deferredReview.id, outcome), deferredReview.id);
    const unknown = { ...finished, externalRuns: {} };
    assert.equal(transition(unknown, "held"), unknown);
    assert.equal(transition(finished, "held").phase, "held");
  }
});

test("returning to a rollout target cannot revive a completed approval removed from the active list", () => {
  const held = selectReplay({ ...initial(), phase: "held" }, []);
  const completed = succeed(admit(held, approvedBuild), approvedBuild.id);
  const removed = { ...completed, approvals: [] };
  const changed = changeRollout(removed, { target: "replacement" });
  const restored = changeRollout(changed, { target: held.target });
  const reselected = selectReplay({ ...restored, approvals: [approvedBuild] }, []);
  assert.equal(transition(reselected, "replay"), reselected);
  const fresh = { ...approvedBuild, approvalId: "fresh-approval" };
  const active = admit({ ...reselected, approvals: [fresh] }, fresh);
  assert.equal(transition(succeed(active, fresh.id), "replay").phase, "replay");
});

test("a correlation key cannot identify two distinct permits", () => {
  const active = admit(admit(initial(), ordinary[0]), deferredReview);
  const [claim, review] = active.permits;
  const known = resultFor(active, claim.id, "success");
  const duplicate = { ...review, correlationKey: claim.correlationKey };
  const doubleOpen = { ...known, permits: [claim, duplicate] };
  const previouslySettled = settle(known, claim.id);
  const reused = { ...previouslySettled, permits: [duplicate] };
  assert.equal(settle(doubleOpen, review.id), doubleOpen);
  assert.equal(settle(reused, review.id), reused);
  assert.equal(settle(previouslySettled, review.id), previouslySettled);
});

test("a changed rollout must drain and return to held before another replay plan", () => {
  const held = { ...initial(), phase: "held", requiredBuilds: [] };
  const active = admit(transition(held, "replay"), deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const sent = dispatchProviderCall(active, correlationKey, host, instance);
  const changed = changeRollout(sent, { target: "replacement" });
  const second = { id: "second-review", kind: "review", runner: changed.target };
  const selectedEarly = selectReplay(changed, [second.id]);
  assert.equal(admit(selectedEarly, second), selectedEarly);
  assert.equal(transition(changed, "held"), changed);
  const settled = succeed(acceptDispatchedCall(changed, correlationKey), deferredReview.id);
  const paused = transition(settled, "held");
  assert.equal(paused.phase, "held");
  const replay = transition(selectReplay(paused, [second.id]), "replay");
  assert.equal(admit(replay, second).permits.length, 1);
});

test("a replacement build approval requires evidence that the previous execution stopped or never sent", () => {
  const active = admit({ ...initial(), phase: "held" }, approvedBuild);
  const { correlationKey } = active.permits[0];
  const failed = settle(resultFor(active, approvedBuild.id, "failed"), approvedBuild.id);
  const running = { ...failed, externalRuns: { [correlationKey]: { ...failed.externalRuns[correlationKey], outcome: "running" } } };
  const proof = { correlationKey, callerFenced: true, earlierCallsExcluded: true, claimRecovered: true };
  const unsent = settle(fenceCaller(active, correlationKey), approvedBuild.id, proof);
  const unfenced = { ...unsent, fencedCallers: [] };
  for (const unsupported of [running, unfenced]) {
    assert.equal(reauthorize(unsupported, approvedBuild.approvalId, "fresh"), unsupported);
  }
  for (const verified of [failed, unsent]) {
    assert.equal(reauthorize(verified, approvedBuild.approvalId, "fresh").approvals[0].approvalId, "fresh");
  }
});

test("a resend cannot outlive or change the first provider guarantee", () => {
  const guarantee = { ...defaultIdempotency, validUntil: 20 };
  const active = admit({ ...initial(), providerIdempotency: guarantee, now: 10 }, deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const first = dispatchProviderCall(active, correlationKey, host, instance);
  const extended = { ...guarantee, validUntil: 30 };
  const ready = { ...first, now: 19, providerIdempotency: extended };
  const reserved = reserveProviderCall(ready, correlationKey, host, instance);
  assert.equal(reserved.reservedSends.length, 1);
  const [retry] = reserved.reservedSends;
  assert.equal(transmitReservedCall(reserved, retry, host, instance).inTransit.length, 2);
  for (const fields of [
    { now: 20, providerIdempotency: extended },
    { providerIdempotency: { ...guarantee, scope: "provider-b" } },
    { now: 15, providerIdempotency: { ...guarantee, validUntil: 15 } },
  ]) {
    const stale = { ...first, ...fields };
    assert.equal(reserveProviderCall(stale, correlationKey, host, instance), stale);
    const staleReservation = { ...reserved, ...fields };
    assert.equal(transmitReservedCall(staleReservation, retry, host, instance), staleReservation);
  }
});

test("settling one permit cannot erase another with the same work ID", () => {
  const closing = transition(admit(initial(), deferredReview), "closing");
  const known = resultFor(closing, deferredReview.id, "success");
  const [permit] = known.permits;
  const duplicate = { ...permit, correlationKey: "different-execution" };
  const corrupt = { ...known, permits: [permit, duplicate] };
  assert.equal(settle(corrupt, permit.id), corrupt);
  assert.equal(transition(settle(known, permit.id), "held").phase, "held");
});

test("invalid replay selections leave the approved original intents unchanged", () => {
  const held = { ...initial(), phase: "held", requiredBuilds: [] };
  for (const ids of [[deferredReview.id, deferredReview.id], ["unknown-intent"], [" "], [null], {}, null]) {
    assert.equal(selectReplay(held, ids), held);
  }
  const approved = selectReplay(held, [deferredReview.id, "second-review"]);
  assert.deepEqual(approved.replayScope.ids, [deferredReview.id, "second-review"]);
  assert.equal(transition(approved, "replay").phase, "replay");
});

test("draining after a changed replay still requires previously settled evidence", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  const finished = succeed(admit(replay, deferredReview), deferredReview.id);
  const changed = changeRollout(finished, { target: "replacement" });
  const missing = { ...changed, externalRuns: {} };
  assert.equal(transition(missing, "held"), missing);
  assert.equal(transition(changed, "held").phase, "held");
});

test("local key expiry checks cannot authorize a retry without provider deadline enforcement", () => {
  const guarantee = { ...defaultIdempotency, rejectsExpiredRequests: false };
  const active = admit({ ...initial(), providerIdempotency: guarantee }, deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const sent = dispatchProviderCall(active, correlationKey, host, instance);
  assert.equal(sent.inTransit.length, 1);
  assert.equal(reserveProviderCall(sent, correlationKey, host, instance), sent);
});

test("a retry arriving at the original deadline cannot start a second run", () => {
  const guarantee = { ...defaultIdempotency, validUntil: 20 };
  const active = admit({ ...initial(), providerIdempotency: guarantee, now: 10 }, deferredReview);
  const { correlationKey, host, instance } = active.permits[0];
  const first = dispatchProviderCall(active, correlationKey, host, instance);
  const accepted = deliverProviderCall(first, first.inTransit[0], 11);
  const extended = { ...accepted, now: 19, providerIdempotency: { ...guarantee, validUntil: 30 } };
  const retry = reserveProviderCall(extended, correlationKey, host, instance);
  const [reservation] = retry.reservedSends;
  const incapable = { ...retry, providerIdempotency: { ...guarantee, rejectsExpiredRequests: false } };
  assert.equal(transmitReservedCall(incapable, reservation, host, instance), incapable);
  const shortened = { ...retry, now: 14, providerIdempotency: { ...guarantee, validUntil: 15 } };
  assert.equal(transmitReservedCall(shortened, reservation, host, instance), shortened);
  const sent = transmitReservedCall(retry, reservation, host, instance);
  const [delivery] = sent.inTransit;
  assert.equal(deliverProviderCall(sent, delivery, 19).providerAcceptances.length, 2);
  const late = deliverProviderCall(sent, delivery, 20);
  assert.equal(late.providerAcceptances.length, 1);
  assert.equal(late.inTransit.length, 0);
  assert.equal(late.rejectedSends[0].id, delivery.id);
  assert.equal(succeed(late, deferredReview.id).permits.length, 0);
});

test("the selected intent cannot change operation without another approval", () => {
  const replay = { ...initial(), phase: "replay", requiredBuilds: [] };
  const launch = { ...deferredReview, kind: "launch" };
  const changed = { ...replay, intents: { ...replay.intents, [launch.id]: { ...replay.intents[launch.id], kind: launch.kind } } };
  assert.equal(admit(changed, launch), changed);
  const selected = selectReplay(changed, [launch.id]);
  assert.equal(admit(selected, launch).permits[0].kind, "launch");
});
