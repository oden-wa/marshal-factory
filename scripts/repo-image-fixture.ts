import assert from "node:assert/strict";
import { installationTokens } from "../lib/github/app";
import { RECIPE_PATH } from "../lib/recipe";
import { sandboxRuntime } from "../runner/sandbox";
import { recipeGitFixture, type FixtureSnapshot } from "./onboarding-git-fixture";

const [, , repo] = process.argv;
assert.ok(repo);
const commit = "e".repeat(40);
const text = JSON.stringify({ setup: ["echo fixture"], checks: {} });
const directoryLink = { ".factory": { kind: "symlink", target: "config" } } satisfies FixtureSnapshot["entries"];
const snapshots = new Map<string, FixtureSnapshot["entries"]>([
  ["fixture/large", { [RECIPE_PATH]: { kind: "file", text: text + " ".repeat(2 ** 20) } }],
  ["fixture/linked", {
    [RECIPE_PATH]: { kind: "symlink", target: "../config/setup.json" },
    "config/setup.json": { kind: "file", text },
  }],
  ["fixture/missing", { ...directoryLink, "config/keep.txt": { kind: "file", text: "keep" } }],
  ["fixture/broken", directoryLink],
  ["fixture/invalid", { [RECIPE_PATH]: { kind: "file", text: "{" } }],
]);
const entries = snapshots.get(repo);
globalThis.fetch = entries ? recipeGitFixture({ repo, head: () => commit, at: (ref) => {
  assert.equal(ref, commit);
  return { entries };
} }) : async () => assert.fail("a local recipe must not call GitHub");
installationTokens.get = async () => {
  assert.ok(entries, "a local recipe must not request a GitHub token");
  return "repo-image-fixture-token";
};
sandboxRuntime.image = () => null;
process.loadEnvFile = () => {};
