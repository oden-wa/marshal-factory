import "./test-guard";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { pullsClient } from "../lib/github/pulls";
import { recipeGitFixture, type FixtureEntry, type FixtureSnapshot } from "./onboarding-git-fixture";
import { serve } from "./serve";

const repo = "o/r";
const commit = "a".repeat(40);
const path = ".factory/setup.json";
const alias = "config/setup-\ufffd.json";
const nestedPath = "aliases/setup.json";
const outerTarget = `../${nestedPath}`;
const rawBlobs = new Map<string, Buffer>();

function blobSha(bytes: Buffer) {
  const sha = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
  rawBlobs.set(sha, bytes);
  return sha;
}

const broken = { kind: "symlink", target: "", sha: blobSha(Buffer.concat([
  Buffer.from("../config/setup-"), Buffer.from([0xff]), Buffer.from(".json"),
])) } satisfies FixtureEntry;
const outer = { kind: "symlink", target: outerTarget, sha: blobSha(Buffer.from(outerTarget)) } satisfies FixtureEntry;
const text = '{"name":"\ufffd"}';
const recipe = { kind: "file", text: "", sha: blobSha(Buffer.concat([
  Buffer.from('{"name":"'), Buffer.from([0xff]), Buffer.from('"}'),
])) } satisfies FixtureEntry;
let entries: FixtureSnapshot["entries"] = { [path]: broken, [alias]: recipe };
const git = recipeGitFixture({ repo, head: () => commit, at: () => ({ entries }) });
const blobReads = new Set<string>();
let includeTreeSizes = false;
const stub = await serve(0, async (request) => {
  const blobPath = `/repos/${repo}/git/blobs/`;
  const { pathname } = new URL(request.url);
  if (pathname.startsWith(blobPath)) {
    const sha = pathname.slice(blobPath.length);
    blobReads.add(sha);
    const bytes = rawBlobs.get(sha);
    if (bytes) return Response.json({ sha, size: bytes.length, encoding: "base64", content: bytes.toString("base64") });
  }
  const response = await git(request);
  if (!includeTreeSizes || !pathname.includes("/git/trees/")) return response;
  const tree = await response.json();
  return Response.json({ ...tree, tree: tree.tree.map((item: { sha: string }) => ({ ...item, size: rawBlobs.get(item.sha)?.length })) });
});

try {
  const client = pullsClient({
    api: `http://localhost:${stub.port}`,
    tokens: { get: async () => "stub-token", evict: () => undefined },
  });
  const read = () => client.defaultBranchFile(repo, path);

  assert.deepEqual(await read(), { kind: "symlink", sha: broken.sha, target: null, paths: [], nestedLinkShas: [], commit },
    "invalid target bytes must not resolve to the replacement-character filename");
  entries = { [path]: outer, [nestedPath]: broken, [alias]: recipe };
  assert.deepEqual(await read(), { ...outer, paths: [nestedPath], nestedLinkShas: [broken.sha], commit },
    "an invalid nested link stays unresolved and is still watched");

  const target = `../${alias}`;
  const valid = { kind: "symlink", target, sha: blobSha(Buffer.from(target)) } satisfies FixtureEntry;
  entries = { [path]: valid, [alias]: recipe };
  assert.deepEqual(await read(), { ...valid, paths: [alias], nestedLinkShas: [], resolvedSha: recipe.sha, text, commit },
    "a real U+FFFD in a valid target and replacement decoding of recipe text are preserved");

  const bomTarget = "\ufeffrecipe.json";
  const bomPath = `.factory/${bomTarget}`;
  const bom = { kind: "symlink", target: bomTarget, sha: blobSha(Buffer.from(bomTarget)) } satisfies FixtureEntry;
  entries = { [path]: bom, [bomPath]: recipe };
  assert.deepEqual(await read(), { ...bom, paths: [bomPath], nestedLinkShas: [], resolvedSha: recipe.sha, text, commit },
    "a leading UTF-8 BOM is a filename character, not a marker to strip");

  const nulTarget = `${target}\0ignored`;
  const nul = { kind: "symlink", target: nulTarget, sha: blobSha(Buffer.from(nulTarget)) } satisfies FixtureEntry;
  entries = { [path]: nul, [alias]: recipe };
  assert.deepEqual(await read(), { kind: "symlink", sha: nul.sha, target: null, paths: [], nestedLinkShas: [], commit }, "NUL still prevents resolution");

  entries = { [path]: recipe };
  assert.deepEqual(await read(), { kind: "file", sha: recipe.sha, text, commit }, "regular recipe blobs keep their existing UTF-8 decoding");

  const targetAtLimit = `${"./".repeat(2045)}ééa`;
  for (const [target, usable] of [[targetAtLimit, true], [`${targetAtLimit}a`, false], [`${targetAtLimit}abc`, false]] as const) {
    const sha = blobSha(Buffer.from(target));
    entries = { [path]: { kind: "symlink", target, sha }, ".factory/ééa": recipe };
    const result = await read();
    if (result.kind !== "symlink") assert.fail("expected a symlink observation");
    assert.deepEqual([result.target, result.resolvedSha], usable ? [target, recipe.sha] : [null, undefined],
      "a 4 KiB Linux target buffer includes its terminating NUL");
  }
  const oversized = `${targetAtLimit}a`;
  const oversizedSha = blobSha(Buffer.from(oversized));
  entries = { [path]: outer, [nestedPath]: { kind: "symlink", target: oversized, sha: oversizedSha } };
  includeTreeSizes = true;
  blobReads.clear();
  assert.deepEqual(await read(), { ...outer, paths: [nestedPath], nestedLinkShas: [oversizedSha], commit });
  assert.equal(blobReads.has(oversizedSha), false, "known oversized targets need no blob download");
  includeTreeSizes = false;
  const largeRecipe = " ".repeat(5000) + text;
  entries = { [path]: { kind: "file", text: largeRecipe } };
  const largeResult = await read();
  assert.equal(largeResult.kind === "file" && largeResult.text, largeRecipe, "the limit does not apply to recipes");

  const lastLink = "config/current.json";
  const chain = { [path]: outer, [nestedPath]: { kind: "symlink", target: `../${lastLink}` } } satisfies FixtureSnapshot["entries"];
  entries = { ...chain, [lastLink]: { kind: "symlink", target: "/old/setup.json" } };
  const before = await client.fileEntryAt(repo, path, commit);
  entries = { ...chain, [lastLink]: { kind: "symlink", target: "/new/setup.json" } };
  const after = await client.fileEntryAt(repo, path, "b".repeat(40));
  assert.notDeepEqual(after, before, "changing the innermost link changes the observation even when it is still unresolved");
} finally {
  await stub.close();
}

console.log("recipe symlink UTF-8 regressions passed");
