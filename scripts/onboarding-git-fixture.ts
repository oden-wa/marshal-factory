import assert from "node:assert/strict";
import { createHash } from "node:crypto";

export type FixtureEntry =
  | { kind: "file"; text: string; sha?: string }
  | { kind: "symlink"; target: string; sha?: string }
  | { kind: "submodule"; sha: string }
  | { kind: "malformed"; sha: string }
  | { kind: "directory" };

export type FixtureSnapshot = {
  entries: Readonly<Record<string, FixtureEntry>>;
  contents?: () => Response;
};
type TreeEntry = { path: string; mode: string; type: string; sha: string };

export function recipeGitFixture({ repo, branch = "main", head, at }: {
  repo: string;
  branch?: string;
  head?: () => string | Response;
  at: (commit: string) => FixtureSnapshot | Response | Promise<FixtureSnapshot | Response>;
}): typeof fetch {
  const base = `/repos/${repo}`;
  const objects = new Map<string, unknown>();
  const store = (type: "blobs" | "trees", sha: string, json: unknown) => {
    objects.set(`${base}/git/${type}/${sha}`, json);
    return sha;
  };
  const treeFor = (entries: FixtureSnapshot["entries"], prefix = ""): string => {
    const names = new Map<string, FixtureEntry>();
    for (const [path, entry] of Object.entries(entries)) {
      if (!path.startsWith(prefix)) continue;
      const [name, ...children] = path.slice(prefix.length).split("/");
      assert.ok(name);
      names.set(name, children.length ? { kind: "directory" } : entry);
    }
    const tree = [...names].sort(([a], [b]) => a.localeCompare(b)).map(([path, entry]): TreeEntry => {
      if (entry.kind === "directory") {
        return { path, mode: "040000", type: "tree", sha: treeFor(entries, `${prefix}${path}/`) };
      }
      if (entry.kind === "submodule") return { path, mode: "160000", type: "commit", sha: entry.sha };
      if (entry.kind === "malformed") return { path, mode: "unknown", type: "unknown", sha: entry.sha };
      const bytes = Buffer.from(entry.kind === "symlink" ? entry.target : entry.text);
      const sha = entry.sha ?? createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      store("blobs", sha, { sha, encoding: "base64", content: bytes.toString("base64"), size: bytes.length });
      return { path, mode: entry.kind === "symlink" ? "120000" : "100644", type: "blob", sha };
    });
    const sha = createHash("sha1").update(JSON.stringify(tree)).digest("hex");
    return store("trees", sha, { sha, tree, truncated: false });
  };
  return async (input) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const path = url.pathname;
    if (head && path === base) return Response.json({ default_branch: branch });
    if (head && path === `${base}/branches/${encodeURIComponent(branch)}`) {
      const revision = head();
      return revision instanceof Response ? revision : Response.json({ commit: { sha: revision } });
    }
    if (objects.has(path)) return Response.json(objects.get(path));
    const commits = `${base}/git/commits/`;
    if (path.startsWith(commits)) {
      const sha = decodeURIComponent(path.slice(commits.length));
      const snapshot = await at(sha);
      if (snapshot instanceof Response) return snapshot;
      return Response.json({ sha, tree: { sha: treeFor(snapshot.entries) } });
    }
    if (path === `${base}/contents/.factory/setup.json`) {
      const ref = url.searchParams.get("ref");
      assert.ok(ref);
      const snapshot = await at(ref);
      if (snapshot instanceof Response) return snapshot;
      assert.ok(snapshot.contents, `unexpected legacy Contents request at ${ref}`);
      return snapshot.contents();
    }
    return assert.fail(`unexpected GitHub request: ${path}${url.search}`);
  };
}
