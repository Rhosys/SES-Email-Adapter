import { describe, it, expect } from "vitest";
import { readFile } from "node:fs/promises";

// A migration runs against live tables. A statement that takes a lock blocking reads or writes
// stalls every search and every inbound email until it finishes, so a migration may only contain
// statements that never block other sessions.
//
// A new index on an EXISTING table cannot be built that way (a plain CREATE INDEX blocks writes for
// the whole build, and Drizzle's migrator runs every migration in one transaction, where CREATE
// INDEX CONCURRENTLY is not allowed). The requirement instead: create a NEW table whose indexes are
// declared with it, write to it alongside the existing table, and backfill it from a background
// job in small batches, outside the migration.

/**
 * Escape hatch. Every migration whose journal idx is at or below this number may take blocking
 * locks: the ones already applied before this rule existed, plus any a developer explicitly accepts.
 * To accept a blocking migration, raise this to its idx and say in the commit why the lock is
 * acceptable for that table.
 */
const LOCKING_ALLOWED_THROUGH_MIGRATION_IDX = 4;

/**
 * Statements that never block reads or writes of an existing table:
 * - CREATE TABLE: a new table, which no other session can be using yet.
 * - CREATE [UNIQUE] INDEX CONCURRENTLY: SHARE UPDATE EXCLUSIVE, which conflicts with neither reads nor writes.
 * - CREATE EXTENSION IF NOT EXISTS: touches no table.
 * Everything else (ALTER TABLE, plain CREATE INDEX, UPDATE, DELETE, DROP, ...) takes a lock that does.
 */
const NON_BLOCKING_STATEMENTS = [
  /^CREATE TABLE\b/i,
  /^CREATE (UNIQUE )?INDEX CONCURRENTLY\b/i,
  /^CREATE EXTENSION IF NOT EXISTS\b/i,
];

const journal = JSON.parse(await readFile("src/migrations/meta/_journal.json", "utf-8")) as { entries: Array<{ idx: number; tag: string }> };
const checkedMigrations = journal.entries.filter(entry => entry.idx > LOCKING_ALLOWED_THROUGH_MIGRATION_IDX).map(entry => entry.tag);

async function statementsOf(tag: string): Promise<string[]> {
  const sql = await readFile(`src/migrations/${tag}.sql`, "utf-8");
  return sql.split("--> statement-breakpoint")
    .map(statement => statement.replace(/--.*$/gm, "").trim())
    .filter(statement => statement.length > 0);
}

describe("migrations never take a lock that blocks reads or writes", () => {
  it.each(checkedMigrations.length > 0 ? checkedMigrations : ["(none after the escape hatch)"])("%s contains only non-blocking statements", async (tag) => {
    if (!checkedMigrations.includes(tag)) return;
    const blocking = (await statementsOf(tag)).filter(statement => !NON_BLOCKING_STATEMENTS.some(allowed => allowed.test(statement)));
    expect(blocking, "A new index on an existing table belongs on a new table with a batched backfill; see the header of this file.").toEqual([]);
  });
});
