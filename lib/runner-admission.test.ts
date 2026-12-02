import { expect, test } from "bun:test";
import { decide, parseAdmission, type Request } from "./runner-admission";

const target = "a".repeat(40);
const other = "b".repeat(40);
const commit = "c".repeat(40);
const inputs = "d".repeat(64);
const row = { id: "factory", phase: "held", attempt: "r1", target_sha: target, replay: { planId: "p1", intents: [{ id: "github:review:1", kind: "request_changes" }] }, builds: [{ id: "b1", kind: "base", inputs }, { id: "b2", kind: "repo", repo: "Org/Repo", commit }] };
const intent = (id: string, kind: "request_changes" | "answer" = "request_changes"): Request => ({ grant: "intent", step: "intent", intent: { id, kind } });
const ordinary: Request = { grant: "ordinary", step: "tick" };

test("a missing, malformed or unknown-phase row denies everything", () => {
  for (const bad of [undefined, null, { ...row, phase: "paused" }, { ...row, target_sha: "short" }, { ...row, attempt: "" }, { ...row, id: "other" }, { ...row, builds: [{ id: "x", kind: "base", inputs: "nothex" }] }]) {
    const admission = parseAdmission(bad);
    expect(admission.phase).toBe("denied");
    for (const request of [ordinary, intent("github:review:1"), { grant: "build", step: "b", build: { kind: "base", inputs } } as Request]) {
      expect(decide(admission, request, target).admitted).toBe(false);
    }
  }
});

test("duplicate replay intents or build ids are malformed", () => {
  expect(parseAdmission({ ...row, replay: { planId: "p", intents: [{ id: "x", kind: "request_changes" }, { id: "x", kind: "request_changes" }] } }).phase).toBe("denied");
  expect(parseAdmission({ ...row, builds: [row.builds[0], row.builds[0]] }).phase).toBe("denied");
  expect(parseAdmission({ ...row, builds: [...row.builds, { id: "b3", kind: "repo", repo: "org/repo", commit: other }] }).phase).toBe("denied");
  expect(parseAdmission({ ...row, replay: { planId: "p", intents: [{ id: "x", kind: "answer" }] } }).phase).toBe("denied");
});

test("normal admits every step", () => {
  const admission = parseAdmission({ id: "factory", phase: "normal", attempt: "initial", target_sha: null, replay: null, builds: [] });
  expect(decide(admission, ordinary, null)).toEqual({ admitted: true, grant: "ordinary" });
  expect(decide(admission, intent("anything", "answer"), null)).toEqual({ admitted: true, grant: "ordinary", subject: "anything" });
});

test("held refuses ordinary work and anything not approved, even at the target", () => {
  const admission = parseAdmission(row);
  expect(decide(admission, ordinary, target).admitted).toBe(false);
  expect(decide(admission, intent("github:review:2"), target).admitted).toBe(false);
  expect(decide(admission, intent("github:review:1", "answer"), target).admitted).toBe(false);
  expect(decide(admission, { grant: "build", step: "b", build: { kind: "base", inputs: "e".repeat(64) } }, target).admitted).toBe(false);
  expect(decide(admission, { grant: "build", step: "b", build: { kind: "repo", repo: "org/repo", commit: other } }, target).admitted).toBe(false);
});

test("held admits the approved replay and builds only on a runner at the target", () => {
  const admission = parseAdmission(row);
  expect(decide(admission, intent("github:review:1"), target)).toEqual({ admitted: true, grant: "replay", subject: "github:review:1" });
  expect(decide(admission, { grant: "build", step: "b", build: { kind: "base", inputs } }, target)).toEqual({ admitted: true, grant: "build", subject: "b1" });
  expect(decide(admission, { grant: "build", step: "b", build: { kind: "repo", repo: "org/repo", commit } }, target)).toEqual({ admitted: true, grant: "build", subject: "b2" });
  for (const sha of [other, null]) {
    expect(decide(admission, intent("github:review:1"), sha).admitted).toBe(false);
    expect(decide(admission, { grant: "build", step: "b", build: { kind: "base", inputs } }, sha).admitted).toBe(false);
  }
});

test("held with no replay decision admits no intent", () => {
  const admission = parseAdmission({ ...row, replay: null });
  expect(decide(admission, intent("github:review:1"), target).admitted).toBe(false);
});
