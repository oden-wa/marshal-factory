import "./test-guard";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql } from "drizzle-orm";

const { db } = await import("../db/client");

// The data move in drizzle/0041_required_reviewers.sql, run on a TEMP table shaped like repo_settings before it.
// A temp table shadows the real one for this transaction, which is rolled back, so nothing real is touched.
const statements = readFileSync(join(import.meta.dirname, "../drizzle/0041_required_reviewers.sql"), "utf8").split("--> statement-breakpoint");
assert.equal(statements.length, 3, "add the column, move the data, drop the old column");

const ROLLBACK = new Error("rollback");
const rows = await db
  .transaction(async (tx) => {
    await tx.execute(sql`CREATE TEMP TABLE repo_settings (repo text PRIMARY KEY, require_bugbot boolean NOT NULL DEFAULT true)`);
    await tx.execute(sql`INSERT INTO repo_settings (repo, require_bugbot) VALUES ('o/on', true), ('o/off', false), ('o/default', DEFAULT)`);
    for (const statement of statements) await tx.execute(sql.raw(statement));
    const moved = await tx.execute(sql`SELECT repo, required_reviewers, (SELECT count(*) FROM information_schema.columns WHERE table_name = 'repo_settings' AND column_name = 'require_bugbot' AND table_schema LIKE 'pg_temp%') AS old_columns FROM repo_settings ORDER BY repo`);
    await tx.execute(sql`INSERT INTO repo_settings (repo) VALUES ('o/new')`);
    const fresh = await tx.execute(sql`SELECT required_reviewers FROM repo_settings WHERE repo = 'o/new'`);
    throw Object.assign(ROLLBACK, { result: { moved: moved.rows, fresh: fresh.rows } });
  })
  .catch((error) => {
    if (error === ROLLBACK) return (error as unknown as { result: { moved: Record<string, unknown>[]; fresh: Record<string, unknown>[] } }).result;
    throw error;
  });

assert.deepEqual(
  rows.moved.map((r) => [r.repo, r.required_reviewers]),
  [["o/default", ["bugbot"]], ["o/off", []], ["o/on", ["bugbot"]]],
  "require_bugbot true becomes {bugbot}, false becomes {}",
);
assert.ok(rows.moved.every((r) => Number(r.old_columns) === 0), "the old column is gone");
assert.deepEqual(rows.fresh[0]!.required_reviewers, ["bugbot"], "a repo registered afterwards requires Bugbot by default");
console.log("required-reviewers-migration-regressions: ok");
process.exit(0);
