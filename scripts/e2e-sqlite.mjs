// End-to-end test for the DBX Data Sync sidecar over the JSON-Lines protocol.
//
// It builds two temporary SQLite databases, starts the compiled sidecar and
// drives the full workflow: connect → inspect → compare → page → select →
// preview SQL → execute (rollback and continue-on-error) → discard.
//
// Usage:
//   node scripts/e2e-sqlite.mjs [path-to-sidecar-binary]

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const projectRoot = resolve(import.meta.dirname, "..");
const candidates = [
  process.argv[2],
  process.env.DBX_SYNC_BIN,
  join(projectRoot, "dist", ".build-rust-windows-x64", "release", "dbx-plugin-dbx-data-sync.exe"),
  join(projectRoot, "backend", "target", "debug", "dbx-plugin-dbx-data-sync.exe"),
  join(process.env.CARGO_TARGET_DIR || "", "debug", "dbx-plugin-dbx-data-sync.exe"),
  join(process.env.CARGO_TARGET_DIR || "", "release", "dbx-plugin-dbx-data-sync.exe"),
].filter(Boolean);
const binary = candidates.find((path) => existsSync(path));
if (!binary) {
  console.error("Sidecar binary not found. Build it with `cargo build` and pass its path.");
  process.exit(2);
}

class Sidecar {
  constructor(bin) {
    this.proc = spawn(bin, [], { stdio: ["pipe", "pipe", "pipe"] });
    this.nextId = 1;
    this.pending = new Map();
    this.events = [];
    this.buffer = "";
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk) => this.onData(chunk));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (chunk) => {
      if (process.env.DEBUG) process.stderr.write(chunk);
    });
    this.proc.on("exit", (code) => {
      for (const { reject } of this.pending.values()) {
        reject(new Error(`sidecar exited with code ${code}`));
      }
      this.pending.clear();
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let index;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const { resolve: ok, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        if (message.error) {
          const error = new Error(message.error.message);
          error.code = message.error.code;
          reject(error);
        } else {
          ok(message.result);
        }
      } else if (message.method) {
        this.events.push({ method: message.method, params: message.params });
      }
    }
  }

  call(method, params = {}) {
    const id = this.nextId++;
    return new Promise((ok, reject) => {
      this.pending.set(id, { resolve: ok, reject });
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  async callError(method, params = {}) {
    try {
      await this.call(method, params);
    } catch (error) {
      return error;
    }
    throw new Error(`Expected ${method} to fail`);
  }

  close() {
    this.proc.stdin.end();
  }
}

const workDir = mkdtempSync(join(tmpdir(), "dbx-datasync-e2e-"));
const sourcePath = join(workDir, "source.sqlite");
const targetPath = join(workDir, "target.sqlite");

function seed(path, statements) {
  const db = new DatabaseSync(path);
  db.exec(statements);
  db.close();
}

seed(
  sourcePath,
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY, name TEXT, email TEXT, age INTEGER,
    score REAL, note TEXT, active INTEGER, created_at TEXT
  );
  INSERT INTO users VALUES
    (1, 'Alice', 'a@x.com', 30, 88.5, 'hi', 1, '2024-01-01'),
    (2, 'Bob', 'b@x.com', 25, 90.0, NULL, 1, '2024-02-01'),
    (3, 'Carol', 'c@x.com', 35, 77.25, 'keep', 0, '2024-03-01'),
    (4, 'Dave', 'd@x.com', 40, 60.5, 'new', 1, '2024-04-01');
  CREATE TABLE renamed (id INTEGER PRIMARY KEY, full_name TEXT, amount NUMERIC, payload BLOB);
  INSERT INTO renamed VALUES (1, 'One', 10.5, X'01FF'), (2, 'Two', 3, NULL);
  CREATE TABLE ruleset (id INTEGER PRIMARY KEY, val TEXT);
  INSERT INTO ruleset VALUES (1, 'ABC'), (2, 'x '), (3, NULL), (4, 'same');
  CREATE TABLE conflicts (id INTEGER PRIMARY KEY, email TEXT);
  INSERT INTO conflicts VALUES (1, 'dup@x.com'), (2, 'ok@x.com');
  CREATE TABLE empty_target (id INTEGER PRIMARY KEY, v TEXT);
  CREATE TABLE batch_items (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER);
  INSERT INTO batch_items VALUES (1, 'pen', 5), (2, 'book', 2), (3, 'cup', 4);
  CREATE TABLE batch_orders (id INTEGER PRIMARY KEY, item TEXT, amount NUMERIC);
  INSERT INTO batch_orders VALUES (1, 'pen', 10), (2, 'book', 20);
  CREATE TABLE batch_good (id INTEGER PRIMARY KEY, v TEXT);
  INSERT INTO batch_good VALUES (1, 'new');
  CREATE TABLE batch_fail (id INTEGER PRIMARY KEY, email TEXT);
  INSERT INTO batch_fail VALUES (1, 'dup@x.com'), (3, 'new3@x.com');
  `,
);

seed(
  targetPath,
  `
  CREATE TABLE users (
    id INTEGER PRIMARY KEY, name TEXT, email TEXT, age INTEGER,
    score REAL, note TEXT, active INTEGER, created_at TEXT
  );
  INSERT INTO users VALUES
    (2, 'Bob', 'b@old.com', 25, 90.0, NULL, 1, '2024-02-01'),
    (3, 'Carol', 'c@x.com', 35, 77.25, 'keep', 0, '2024-03-01'),
    (5, 'Eve', 'e@x.com', 22, 99.0, 'extra', 1, '2024-05-01'),
    (6, 'Frank', 'f@x.com', 50, 10.0, 'gone', 0, '2024-06-01');
  CREATE TABLE user_archive (user_id INTEGER PRIMARY KEY, full_name TEXT, amount NUMERIC, payload BLOB);
  CREATE TABLE ruleset (id INTEGER PRIMARY KEY, val TEXT);
  INSERT INTO ruleset VALUES (1, 'abc'), (2, 'x'), (3, ''), (4, 'same');
  CREATE TABLE conflicts (id INTEGER PRIMARY KEY, email TEXT UNIQUE);
  INSERT INTO conflicts VALUES (1, 'taken@x.com');
  CREATE TABLE empty_target (id INTEGER PRIMARY KEY, v TEXT);
  CREATE TABLE batch_items (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER);
  INSERT INTO batch_items VALUES (2, 'book', 9), (3, 'cup', 4), (4, 'lamp', 1);
  CREATE TABLE batch_orders (id INTEGER PRIMARY KEY, item TEXT, amount NUMERIC);
  INSERT INTO batch_orders VALUES (1, 'pen', 10), (2, 'book', 15);
  CREATE TABLE batch_good (id INTEGER PRIMARY KEY, v TEXT);
  INSERT INTO batch_good VALUES (1, 'old');
  CREATE TABLE batch_fail (id INTEGER PRIMARY KEY, email TEXT UNIQUE);
  INSERT INTO batch_fail VALUES (1, 'old@x.com'), (2, 'dup@x.com'), (3, 'old3@x.com');
  `,
);

const provider = (id, type) => ({ id, databaseType: type });
const sqliteProvider = provider("com.dbxsync.datasync.connection.sqlite", "datasync-sqlite");
const connection = (id, name, path) => ({ id, name, database: path });

function pass(message) {
  console.log(`  ok  ${message}`);
}

const sidecar = new Sidecar(binary);
try {
  // ---- protocol handshake ----
  const init = await sidecar.call("plugin/initialize", {
    host: { protocolVersions: [1], hostApiVersion: "1.0" },
  });
  assert.equal(init.protocolVersion, 1);
  assert.deepEqual(init.plugin, { id: "com.dbxsync.datasync", version: "0.2.0" });
  assert.ok(init.capabilities.includes("connections"));
  pass("plugin/initialize handshake");

  // ---- connection lifecycle ----
  const params = (conn, p = sqliteProvider) => ({ provider: p, connection: conn });

  const goodTest = await sidecar.call("connection/test", params(connection("src", "Source", sourcePath)));
  assert.equal(goodTest.success, true);
  assert.match(goodTest.message, /SQLite/);
  const failedTest = await sidecar.call(
    "connection/test",
    params(connection("bad", "Missing", join(workDir, "missing.sqlite"))),
  );
  assert.equal(failedTest.success, false);
  assert.match(failedTest.message, /not found/i);
  pass("connection/test reports success and failure");

  const badProvider = await sidecar.callError("connection/test", {
    provider: provider("com.example.other", "oracle"),
    connection: { id: "o", name: "Oracle" },
  });
  assert.equal(badProvider.code, -32602);
  pass("unsupported provider is rejected with -32602");

  await sidecar.call("connection/connect", params(connection("src", "Source DB", sourcePath)));
  await sidecar.call("connection/connect", params(connection("dst", "Target DB", targetPath)));
  assert.equal(sidecar.events.filter((event) => event.method === "datasync/connections-changed").length, 2);
  pass("connection/connect emits datasync/connections-changed");

  const list = await sidecar.call("sync/connections");
  assert.equal(list.connections.length, 2);
  for (const item of list.connections) {
    assert.equal(item.dialect, "sqlite");
    assert.equal(typeof item.name, "string");
  }
  pass("sync/connections lists open connections");

  // ---- metadata ----
  const namespaces = await sidecar.call("sync/namespaces", { connectionId: "src" });
  assert.equal(namespaces.kind, "database");
  assert.deepEqual(namespaces.items, ["main"]);
  assert.equal(namespaces.default, "main");
  pass("sync/namespaces");

  const tables = await sidecar.call("sync/tables", { connectionId: "src", namespace: "main" });
  const tableNames = tables.tables.map((table) => table.name);
  for (const name of ["users", "renamed", "ruleset", "conflicts", "empty_target"]) {
    assert.ok(tableNames.includes(name), `missing table ${name}`);
  }
  pass("sync/tables");

  const meta = await sidecar.call("sync/table_meta", { connectionId: "src", namespace: "main", table: "users" });
  assert.equal(meta.columns.length, 8);
  const idColumn = meta.columns.find((column) => column.name === "id");
  assert.equal(idColumn.primaryKey, true);
  assert.equal(idColumn.dataType, "integer");
  assert.deepEqual(meta.primaryKey, ["id"]);
  pass("sync/table_meta");

  // ---- compare (auto column mapping + source primary key) ----
  const compareBase = {
    source: { connectionId: "src", namespace: "main", table: "users" },
    target: { connectionId: "dst", namespace: "main", table: "users" },
  };
  const summary = await sidecar.call("sync/compare", compareBase);
  assert.deepEqual(summary.counts, { insert: 2, update: 1, delete: 2, same: 1, total: 6, changed: 5 });
  assert.equal(summary.selectedCount, 3);
  assert.equal(summary.sourceRows, 4);
  assert.equal(summary.targetRows, 4);
  assert.deepEqual(summary.keyIndexes, [0]);
  assert.equal(summary.columns.length, 8);
  assert.equal(summary.columns[0].key, true);
  assert.equal(summary.columns[0].sourceType, "integer");
  assert.deepEqual(summary.warnings, []);
  assert.deepEqual(summary.sourceTable, { namespace: "main", table: "users" });
  assert.deepEqual(summary.targetTable, { namespace: "main", table: "users" });
  const diffId = summary.diffId;
  pass("sync/compare auto maps columns and classifies rows");

  // ---- paging and filters ----
  const pageAll = await sidecar.call("sync/page", { diffId, filter: "all", offset: 0, limit: 2 });
  assert.equal(pageAll.total, 6);
  assert.equal(pageAll.rows.length, 2);
  assert.equal(pageAll.diffId, diffId);
  assert.equal(pageAll.selectedCount, 3);
  assert.deepEqual(pageAll.selectedByAction, { insert: 2, update: 1, delete: 0, total: 3 });

  const pageDiff = await sidecar.call("sync/page", { diffId, filter: "diff", offset: 0, limit: 50 });
  assert.equal(pageDiff.total, 5);
  assert.equal(pageDiff.rows.length, 5);
  const bob = pageDiff.rows.find((row) => row.action === "update");
  assert.ok(bob, "missing update row");
  assert.equal(bob.selected, true);
  assert.equal(bob.cells.length, 8);
  assert.equal(bob.cells[0].changed, false);
  assert.equal(bob.cells[0].s.v, "2");
  assert.equal(bob.cells[0].t.v, "2");
  assert.equal(bob.cells[2].changed, true);
  assert.equal(bob.cells[2].s.v, "b@x.com");
  assert.equal(bob.cells[2].t.v, "b@old.com");
  assert.equal(bob.cells[5].changed, false);
  assert.equal(bob.cells[5].s.t, "null");
  assert.equal(bob.cells[5].t.t, "null");
  const deleted = pageDiff.rows.filter((row) => row.action === "delete");
  assert.equal(deleted.length, 2);
  for (const row of deleted) {
    assert.equal(row.selected, false);
    assert.equal(row.cells[0].s, null);
    assert.ok(["5", "6"].includes(row.cells[0].t.v));
  }
  const inserted = pageDiff.rows.filter((row) => row.action === "insert");
  assert.equal(inserted.length, 2);
  for (const row of inserted) {
    assert.equal(row.selected, true);
    assert.equal(row.cells[0].t, null);
  }
  assert.equal((await sidecar.call("sync/page", { diffId, filter: "selected", limit: 50 })).total, 3);
  assert.equal((await sidecar.call("sync/page", { diffId, filter: "update", limit: 50 })).total, 1);
  assert.equal((await sidecar.call("sync/page", { diffId, filter: "same", limit: 50 })).total, 1);
  assert.equal((await sidecar.call("sync/page", { diffId, filter: "insert", limit: 50 })).total, 2);
  assert.equal((await sidecar.call("sync/page", { diffId, filter: "delete", limit: 50 })).total, 2);
  pass("sync/page filters and cell payloads");

  // ---- selection ----
  let selection = await sidecar.call("sync/select", { diffId, value: true, actions: ["delete"] });
  assert.deepEqual(selection.selectedByAction, { insert: 2, update: 1, delete: 2, total: 5 });
  assert.equal(selection.selectedCount, 5);
  selection = await sidecar.call("sync/select", { diffId, value: false, ids: [0, 3] });
  assert.equal(selection.selectedCount, 3);
  selection = await sidecar.call("sync/select", { diffId, value: true, actions: ["update"] });
  assert.equal(selection.selectedCount, 3);
  selection = await sidecar.call("sync/select", { diffId, value: true, actions: ["delete"] });
  // Re-selecting deletes leaves the deselected inserts untouched: update + 2 deletes.
  assert.equal(selection.selectedCount, 3);
  selection = await sidecar.call("sync/select", { diffId, value: false });
  assert.equal(selection.selectedCount, 0);
  selection = await sidecar.call("sync/select", { diffId, value: true, actions: ["insert", "update"] });
  assert.equal(selection.selectedCount, 3);
  pass("sync/select toggles rows");

  // ---- preview SQL (inserts + update selected, deletes opt-in) ----
  let preview = await sidecar.call("sync/preview_sql", { diffId });
  assert.equal(preview.totalStatements, 3);
  assert.equal(preview.returned, 3);
  assert.equal(preview.truncated, false);
  assert.equal(preview.dialect, "sqlite");
  assert.equal(preview.table, '"main"."users"');
  assert.deepEqual(preview.selectedByAction, { insert: 2, update: 1, delete: 0, total: 3 });
  assert.ok(preview.statements[0].startsWith('UPDATE "main"."users" SET "email" = \'b@x.com\' WHERE "id" = 2;'));
  assert.equal(preview.statements[1], 'INSERT INTO "main"."users" ("id", "name", "email", "age", "score", "note", "active", "created_at") VALUES (1, \'Alice\', \'a@x.com\', 30, 88.5, \'hi\', 1, \'2024-01-01\');');
  assert.equal(preview.statements[2], 'INSERT INTO "main"."users" ("id", "name", "email", "age", "score", "note", "active", "created_at") VALUES (4, \'Dave\', \'d@x.com\', 40, 60.5, \'new\', 1, \'2024-04-01\');');
  assert.equal(preview.sql, preview.statements.join("\n"));

  await sidecar.call("sync/select", { diffId, value: true, actions: ["delete"] });
  preview = await sidecar.call("sync/preview_sql", { diffId, maxStatements: 2 });
  assert.equal(preview.totalStatements, 5);
  assert.equal(preview.returned, 2);
  assert.equal(preview.truncated, true);
  assert.equal(preview.statements[0], 'DELETE FROM "main"."users" WHERE "id" = 5;');
  assert.equal(preview.statements[1], 'DELETE FROM "main"."users" WHERE "id" = 6;');
  const fullPreview = await sidecar.call("sync/preview_sql", { diffId });
  assert.equal(fullPreview.returned, 5);
  assert.ok(fullPreview.statements[2].startsWith("UPDATE "));
  assert.ok(fullPreview.statements[3].startsWith("INSERT "));
  pass("sync/preview_sql renders ordered statements and truncates");

  // ---- execute inside a transaction ----
  const result = await sidecar.call("sync/execute", { diffId });
  assert.equal(result.success, true);
  assert.equal(result.total, 5);
  assert.equal(result.executed, 5);
  assert.equal(result.failed, 0);
  assert.equal(result.rolledBack, false);
  assert.equal(result.errors.length, 0);
  assert.equal(result.errorsTruncated, false);
  const progress = sidecar.events.filter((event) => event.method === "datasync/progress");
  assert.ok(progress.length >= 1);
  assert.deepEqual(progress.at(-1).params, { kind: "execute", diffId, done: 5, total: 5 });

  let db = new DatabaseSync(targetPath);
  let rows = db.prepare("SELECT id, name, email FROM users ORDER BY id").all();
  db.close();
  assert.deepEqual(
    rows.map((row) => ({ ...row })),
    [
      { id: 1, name: "Alice", email: "a@x.com" },
      { id: 2, name: "Bob", email: "b@x.com" },
      { id: 3, name: "Carol", email: "c@x.com" },
      { id: 4, name: "Dave", email: "d@x.com" },
    ],
  );
  pass("sync/execute applies delete → update → insert in one transaction");

  // Re-comparing the same tables now yields no differences.
  const afterSummary = await sidecar.call("sync/compare", compareBase);
  assert.deepEqual(afterSummary.counts, { insert: 0, update: 0, delete: 0, same: 4, total: 4, changed: 0 });
  await sidecar.call("sync/discard", { diffId: afterSummary.diffId });
  pass("re-compare after execute shows no differences");

  // ---- manual mapping, renamed columns and cross-type literals ----
  const renamed = await sidecar.call("sync/compare", {
    source: { connectionId: "src", table: "renamed" },
    target: { connectionId: "dst", table: "user_archive" },
    pairs: [
      { source: "id", target: "user_id" },
      { source: "full_name", target: "full_name" },
      { source: "amount", target: "amount" },
      { source: "payload", target: "payload" },
    ],
    keyPairs: [{ source: "id", target: "user_id" }],
  });
  assert.deepEqual(renamed.counts, { insert: 2, update: 0, delete: 0, same: 0, total: 2, changed: 2 });
  assert.deepEqual(renamed.columns.map((column) => `${column.source}→${column.target}`), [
    "id→user_id",
    "full_name→full_name",
    "amount→amount",
    "payload→payload",
  ]);
  const renamedPreview = await sidecar.call("sync/preview_sql", { diffId: renamed.diffId });
  assert.equal(
    renamedPreview.statements[0],
    'INSERT INTO "main"."user_archive" ("user_id", "full_name", "amount", "payload") VALUES (1, \'One\', 10.5, X\'01FF\');',
  );
  assert.equal(
    renamedPreview.statements[1],
    'INSERT INTO "main"."user_archive" ("user_id", "full_name", "amount", "payload") VALUES (2, \'Two\', 3, NULL);',
  );
  const renamedRun = await sidecar.call("sync/execute", { diffId: renamed.diffId });
  assert.equal(renamedRun.success, true);
  db = new DatabaseSync(targetPath);
  const archive = db.prepare("SELECT user_id, full_name, amount, payload FROM user_archive ORDER BY user_id").all();
  db.close();
  assert.equal(archive.length, 2);
  assert.equal(archive[0].full_name, "One");
  assert.equal(Number(archive[0].amount), 10.5);
  assert.deepEqual([...archive[0].payload], [1, 255]);
  pass("manual column mapping, key pairs and binary literals");

  // ---- invalid mapping requests ----
  const duplicateTarget = await sidecar.callError("sync/compare", {
    ...compareBase,
    pairs: [
      { source: "id", target: "id" },
      { source: "name", target: "id" },
    ],
  });
  assert.equal(duplicateTarget.code, -32602);
  const unknownColumn = await sidecar.callError("sync/compare", {
    ...compareBase,
    pairs: [{ source: "nope", target: "id" }],
  });
  assert.equal(unknownColumn.code, -32602);
  const keyNotMapped = await sidecar.callError("sync/compare", {
    ...compareBase,
    pairs: [
      { source: "name", target: "name" },
      { source: "email", target: "email" },
    ],
    keyPairs: [{ source: "id", target: "id" }],
  });
  assert.equal(keyNotMapped.code, -32602);
  const tooManyRows = await sidecar.callError("sync/compare", {
    ...compareBase,
    options: { maxRows: 2 },
  });
  assert.equal(tooManyRows.code, -32000);
  assert.match(tooManyRows.message, /more than 2 rows/);
  pass("invalid mapping and row limits are rejected");

  // ---- filter pushes down to the source query ----
  const filtered = await sidecar.call("sync/compare", {
    source: { connectionId: "src", table: "users", filter: "id <= 2" },
    target: { connectionId: "dst", table: "users", filter: "id <= 2" },
  });
  assert.equal(filtered.sourceRows, 2);
  assert.equal(filtered.targetRows, 2);
  assert.deepEqual(filtered.counts, { insert: 0, update: 0, delete: 0, same: 2, total: 2, changed: 0 });
  pass("table filters are applied to both sides");

  // ---- comparison rules ----
  const strict = await sidecar.call("sync/compare", {
    source: { connectionId: "src", table: "ruleset" },
    target: { connectionId: "dst", table: "ruleset" },
  });
  assert.deepEqual(strict.counts, { insert: 0, update: 3, delete: 0, same: 1, total: 4, changed: 3 });
  const loose = await sidecar.call("sync/compare", {
    source: { connectionId: "src", table: "ruleset" },
    target: { connectionId: "dst", table: "ruleset" },
    options: { trimSpaces: true, ignoreCase: true, nullEqualsEmpty: true },
  });
  assert.deepEqual(loose.counts, { insert: 0, update: 0, delete: 0, same: 4, total: 4, changed: 0 });
  pass("comparison rules change equality");

  // ---- rollback on first error ----
  const conflict = await sidecar.call("sync/compare", {
    source: { connectionId: "src", table: "conflicts" },
    target: { connectionId: "dst", table: "conflicts" },
  });
  // insert id=1 (dup@x.com) & id=2 (ok@x.com), update id=1? src id1 email dup@x.com vs target id1 taken@x.com => update; id2 insert
  assert.deepEqual(conflict.counts, { insert: 1, update: 1, delete: 0, same: 0, total: 2, changed: 2 });
  const conflictPreview = await sidecar.call("sync/preview_sql", { diffId: conflict.diffId });
  assert.equal(conflictPreview.statements[0], 'UPDATE "main"."conflicts" SET "email" = \'dup@x.com\' WHERE "id" = 1;');
  assert.equal(conflictPreview.statements[1], 'INSERT INTO "main"."conflicts" ("id", "email") VALUES (2, \'ok@x.com\');');
  // Make the first statement fail by pre-inserting the conflicting email on a new row.
  db = new DatabaseSync(targetPath);
  db.prepare("INSERT INTO conflicts VALUES (9, 'dup@x.com')").run();
  db.close();

  const rolledBack = await sidecar.call("sync/execute", { diffId: conflict.diffId, continueOnError: false });
  assert.equal(rolledBack.success, false);
  assert.equal(rolledBack.failed, 1);
  assert.equal(rolledBack.executed, 0);
  assert.equal(rolledBack.rolledBack, true);
  assert.equal(rolledBack.errors.length, 1);
  assert.equal(rolledBack.errors[0].index, 0);
  assert.equal(rolledBack.errors[0].action, "update");
  assert.equal(rolledBack.errors[0].key, "id=1");
  assert.match(rolledBack.errors[0].message, /UNIQUE constraint failed/i);
  assert.ok(rolledBack.errors[0].sql.startsWith("UPDATE "));
  db = new DatabaseSync(targetPath);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM conflicts WHERE id = 2").get().n, 0, "insert must be rolled back");
  assert.equal(db.prepare("SELECT email FROM conflicts WHERE id = 1").get().email, "taken@x.com");
  db.close();
  pass("sync/execute rolls back the whole transaction on error");

  // ---- continue on error keeps successful statements ----
  const continued = await sidecar.call("sync/execute", { diffId: conflict.diffId, continueOnError: true });
  assert.equal(continued.success, false);
  assert.equal(continued.failed, 1);
  assert.equal(continued.executed, 1);
  assert.equal(continued.rolledBack, false);
  assert.equal(continued.errors.length, 1);
  assert.equal(continued.errors[0].index, 0);
  db = new DatabaseSync(targetPath);
  assert.equal(db.prepare("SELECT email FROM conflicts WHERE id = 1").get().email, "taken@x.com");
  assert.equal(db.prepare("SELECT email FROM conflicts WHERE id = 2").get().email, "ok@x.com");
  db.close();
  pass("continueOnError commits the statements that succeeded");

  // ---- empty selection ----
  const empty = await sidecar.call("sync/compare", {
    source: { connectionId: "src", table: "empty_target" },
    target: { connectionId: "dst", table: "empty_target" },
  });
  assert.equal(empty.counts.total, 0);
  const emptyRun = await sidecar.call("sync/execute", { diffId: empty.diffId });
  assert.equal(emptyRun.success, true);
  assert.equal(emptyRun.total, 0);
  assert.equal(emptyRun.rolledBack, false);
  pass("empty diff executes as a no-op");

  // ---- multi-table batch: compare, preview, execute ----
  const batchCompare = await sidecar.call("sync/compare_tables", {
    tables: [
      {
        source: { connectionId: "src", namespace: "main", table: "batch_items" },
        target: { connectionId: "dst", namespace: "main", table: "batch_items" },
      },
      {
        source: { connectionId: "src", namespace: "main", table: "batch_orders" },
        target: { connectionId: "dst", namespace: "main", table: "batch_orders" },
      },
      {
        source: { connectionId: "src", namespace: "main", table: "batch_items" },
        target: { connectionId: "dst", namespace: "main", table: "batch_items" },
        pairs: [{ source: "name", target: "nope" }],
      },
    ],
  });
  assert.match(batchCompare.batchId, /^batch-\d+$/);
  assert.equal(batchCompare.results.length, 3);
  assert.equal(batchCompare.results[0].status, "ok");
  assert.deepEqual(batchCompare.results[0].counts, { insert: 1, update: 1, delete: 1, same: 1, total: 4, changed: 3 });
  assert.deepEqual(batchCompare.results[0].selectedByAction, { insert: 1, update: 1, delete: 0, total: 2 });
  assert.equal(batchCompare.results[0].sourceConnectionId, "src");
  assert.equal(batchCompare.results[0].targetConnectionId, "dst");
  assert.equal(batchCompare.results[1].status, "ok");
  assert.deepEqual(batchCompare.results[1].counts, { insert: 0, update: 1, delete: 0, same: 1, total: 2, changed: 1 });
  assert.equal(batchCompare.results[2].status, "error");
  assert.match(batchCompare.results[2].error, /Target column not found: nope/);
  assert.deepEqual(batchCompare.results[2].sourceTable, { namespace: "main", table: "batch_items" });
  assert.deepEqual(batchCompare.summary, {
    tables: 3,
    compared: 2,
    failed: 1,
    counts: { insert: 1, update: 2, delete: 1, same: 2, total: 6, changed: 4 },
    selectedCount: 3,
    elapsedMs: batchCompare.summary.elapsedMs,
  });
  const batchId = batchCompare.batchId;
  const itemsDiffId = batchCompare.results[0].diffId;
  pass("sync/compare_tables compares many tables and reports per-table errors");

  const batchPreview = await sidecar.call("sync/preview_batch", { batchId, maxStatements: 2 });
  assert.equal(batchPreview.totalStatements, 3);
  assert.equal(batchPreview.returned, 2);
  assert.equal(batchPreview.truncated, true);
  assert.equal(batchPreview.dialect, "sqlite");
  assert.equal(batchPreview.tables.length, 2);
  assert.equal(batchPreview.tables[0].diffId, itemsDiffId);
  assert.equal(batchPreview.tables[0].table, '"main"."batch_items"');
  assert.equal(batchPreview.tables[0].totalStatements, 2);
  assert.equal(batchPreview.tables[0].returned, 2);
  assert.equal(batchPreview.tables[0].truncated, false);
  assert.deepEqual(batchPreview.tables[0].statements, [
    'UPDATE "main"."batch_items" SET "qty" = 2 WHERE "id" = 2;',
    'INSERT INTO "main"."batch_items" ("id", "name", "qty") VALUES (1, \'pen\', 5);',
  ]);
  assert.equal(batchPreview.tables[1].table, '"main"."batch_orders"');
  assert.equal(batchPreview.tables[1].totalStatements, 1);
  assert.equal(batchPreview.tables[1].returned, 0);
  assert.equal(batchPreview.tables[1].truncated, true);
  assert.equal(batchPreview.tables[1].sql, "");
  assert.match(batchPreview.sql, /^-- "main"\."batch_items" -> "main"\."batch_items" \(2 statement\(s\)\)\nUPDATE /);
  assert.ok(batchPreview.sql.includes('INSERT INTO "main"."batch_items"'));
  assert.ok(!batchPreview.sql.includes('"batch_orders"'));
  const fullBatchPreview = await sidecar.call("sync/preview_batch", { batchId });
  assert.equal(fullBatchPreview.totalStatements, 3);
  assert.equal(fullBatchPreview.returned, 3);
  assert.equal(fullBatchPreview.truncated, false);
  assert.match(fullBatchPreview.sql, /-- "main"\."batch_orders" -> "main"\."batch_orders" \(1 statement\(s\)\)\nUPDATE "main"\."batch_orders" SET "amount" = 20 WHERE "id" = 2;$/);
  pass("sync/preview_batch lists per-table SQL and truncates across tables");

  let batchSelection = await sidecar.call("sync/select", { diffId: itemsDiffId, value: true, actions: ["delete"] });
  assert.deepEqual(batchSelection.selectedByAction, { insert: 1, update: 1, delete: 1, total: 3 });
  assert.equal((await sidecar.call("sync/preview_batch", { batchId })).totalStatements, 4);
  await sidecar.call("sync/select", { diffId: itemsDiffId, value: false, actions: ["delete"] });
  assert.equal((await sidecar.call("sync/preview_batch", { batchId })).totalStatements, 3);
  pass("batch selection aggregates across tables");

  const batchRun = await sidecar.call("sync/execute_batch", { batchId, continueOnError: false });
  assert.equal(batchRun.success, true);
  assert.equal(batchRun.total, 3);
  assert.equal(batchRun.executed, 3);
  assert.equal(batchRun.failed, 0);
  assert.equal(batchRun.rolledBack, false);
  assert.equal(batchRun.tables.length, 2);
  assert.equal(batchRun.tables[0].success, true);
  assert.equal(batchRun.tables[0].total, 2);
  assert.equal(batchRun.tables[1].success, true);
  assert.equal(batchRun.tables[1].total, 1);
  const batchProgress = sidecar.events.filter(
    (event) => event.method === "datasync/progress" && event.params.kind === "execute" && event.params.batchId === batchId,
  );
  assert.ok(batchProgress.length >= 2);
  assert.equal(batchProgress.at(-1).params.overallDone, 3);
  assert.equal(batchProgress.at(-1).params.overallTotal, 3);
  db = new DatabaseSync(targetPath);
  assert.deepEqual(
    db.prepare("SELECT id, name, qty FROM batch_items ORDER BY id").all().map((row) => ({ ...row })),
    [
      { id: 1, name: "pen", qty: 5 },
      { id: 2, name: "book", qty: 2 },
      { id: 3, name: "cup", qty: 4 },
      { id: 4, name: "lamp", qty: 1 },
    ],
  );
  assert.equal(db.prepare("SELECT amount FROM batch_orders WHERE id = 2").get().amount, 20);
  db.close();
  pass("sync/execute_batch runs each table in its own transaction");

  // Re-compare: only the opt-in delete remains in batch_items.
  const batchAgain = await sidecar.call("sync/compare_tables", {
    tables: [
      {
        source: { connectionId: "src", namespace: "main", table: "batch_items" },
        target: { connectionId: "dst", namespace: "main", table: "batch_items" },
      },
      {
        source: { connectionId: "src", namespace: "main", table: "batch_orders" },
        target: { connectionId: "dst", namespace: "main", table: "batch_orders" },
      },
    ],
  });
  assert.equal(batchAgain.summary.selectedCount, 0);
  assert.deepEqual(batchAgain.results[0].counts, { insert: 0, update: 0, delete: 1, same: 3, total: 4, changed: 1 });
  assert.deepEqual(batchAgain.results[1].counts, { insert: 0, update: 0, delete: 0, same: 2, total: 2, changed: 0 });
  const noSelectionRun = await sidecar.call("sync/execute_batch", { batchId: batchAgain.batchId });
  assert.equal(noSelectionRun.success, true);
  assert.equal(noSelectionRun.total, 0);
  assert.equal(noSelectionRun.tables.length, 0);
  assert.equal((await sidecar.call("sync/preview_batch", { batchId: batchAgain.batchId })).totalStatements, 0);
  await sidecar.call("sync/select", { diffId: batchAgain.results[0].diffId, value: true, actions: ["delete"] });
  const deleteRun = await sidecar.call("sync/execute_batch", { batchId: batchAgain.batchId });
  assert.equal(deleteRun.success, true);
  assert.equal(deleteRun.total, 1);
  assert.equal(deleteRun.tables.length, 1);
  db = new DatabaseSync(targetPath);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM batch_items WHERE id = 4").get().n, 0);
  db.close();
  const batchClean = await sidecar.call("sync/compare_tables", {
    tables: [
      {
        source: { connectionId: "src", table: "batch_items" },
        target: { connectionId: "dst", table: "batch_items" },
      },
      {
        source: { connectionId: "src", table: "batch_orders" },
        target: { connectionId: "dst", table: "batch_orders" },
      },
    ],
  });
  assert.equal(batchClean.summary.counts.changed, 0);
  assert.equal(batchClean.summary.selectedCount, 0);
  pass("batch compare again, opt-in delete and empty batch execute");

  // ---- batch failures: per-table rollback, then continueOnError ----
  const batchFail = await sidecar.call("sync/compare_tables", {
    tables: [
      {
        source: { connectionId: "src", table: "batch_good" },
        target: { connectionId: "dst", table: "batch_good" },
      },
      {
        source: { connectionId: "src", table: "batch_fail" },
        target: { connectionId: "dst", table: "batch_fail" },
      },
    ],
  });
  assert.equal(batchFail.summary.tables, 2);
  assert.equal(batchFail.summary.failed, 0);
  assert.equal(batchFail.results[0].selectedCount, 1);
  assert.equal(batchFail.results[1].selectedCount, 2);
  const firstFail = await sidecar.call("sync/execute_batch", { batchId: batchFail.batchId, continueOnError: false });
  assert.equal(firstFail.success, false);
  assert.equal(firstFail.total, 3);
  assert.equal(firstFail.executed, 1);
  assert.equal(firstFail.failed, 1);
  assert.equal(firstFail.rolledBack, true);
  assert.equal(firstFail.tables.length, 2);
  assert.equal(firstFail.tables[0].success, true);
  assert.equal(firstFail.tables[0].executed, 1);
  assert.equal(firstFail.tables[1].success, false);
  assert.equal(firstFail.tables[1].executed, 0);
  assert.equal(firstFail.tables[1].failed, 1);
  assert.equal(firstFail.tables[1].rolledBack, true);
  assert.equal(firstFail.tables[1].errors.length, 1);
  assert.equal(firstFail.tables[1].errors[0].index, 0);
  assert.equal(firstFail.tables[1].errors[0].action, "update");
  assert.match(firstFail.tables[1].errors[0].message, /UNIQUE constraint failed/i);
  db = new DatabaseSync(targetPath);
  assert.equal(db.prepare("SELECT v FROM batch_good WHERE id = 1").get().v, "new");
  assert.equal(db.prepare("SELECT email FROM batch_fail WHERE id = 1").get().email, "old@x.com");
  assert.equal(db.prepare("SELECT email FROM batch_fail WHERE id = 3").get().email, "old3@x.com");
  db.close();
  pass("batch execute commits successful tables and rolls back only the failed table");

  const secondFail = await sidecar.call("sync/execute_batch", { batchId: batchFail.batchId, continueOnError: true });
  assert.equal(secondFail.success, false);
  assert.equal(secondFail.total, 3);
  assert.equal(secondFail.executed, 2);
  assert.equal(secondFail.failed, 1);
  assert.equal(secondFail.rolledBack, false);
  assert.equal(secondFail.continueOnError, true);
  assert.equal(secondFail.tables[1].rolledBack, false);
  assert.equal(secondFail.tables[1].executed, 1);
  assert.equal(secondFail.tables[1].failed, 1);
  db = new DatabaseSync(targetPath);
  assert.equal(db.prepare("SELECT email FROM batch_fail WHERE id = 1").get().email, "old@x.com");
  assert.equal(db.prepare("SELECT email FROM batch_fail WHERE id = 3").get().email, "new3@x.com");
  db.close();
  pass("batch continueOnError keeps successful statements of a table");

  // ---- batch validation, discard and expiry ----
  const emptyBatch = await sidecar.callError("sync/compare_tables", { tables: [] });
  assert.equal(emptyBatch.code, -32602);
  const malformedBatch = await sidecar.callError("sync/compare_tables", {});
  assert.equal(malformedBatch.code, -32602);
  const tooManyTables = await sidecar.callError("sync/compare_tables", {
    tables: Array.from({ length: 21 }, () => ({
      source: { connectionId: "src", table: "batch_items" },
      target: { connectionId: "dst", table: "batch_items" },
    })),
  });
  assert.equal(tooManyTables.code, -32602);
  assert.match(tooManyTables.message, /At most 20 tables/);
  await sidecar.call("sync/discard_batch", { batchId });
  const expiredDiff = await sidecar.callError("sync/page", { diffId: itemsDiffId });
  assert.equal(expiredDiff.code, -32000);
  assert.match(expiredDiff.message, /expired/i);
  const expiredBatch = await sidecar.callError("sync/preview_batch", { batchId });
  assert.equal(expiredBatch.code, -32000);
  assert.match(expiredBatch.message, /expired/i);
  pass("batch validation, discard and expiry");

  // ---- discard and expiry ----
  await sidecar.call("sync/discard", { diffId });
  const missing = await sidecar.callError("sync/page", { diffId });
  assert.equal(missing.code, -32000);
  assert.match(missing.message, /expired/i);
  pass("sync/discard removes the comparison");

  // ---- disconnect ----
  await sidecar.call("connection/disconnect", { provider: sqliteProvider, connection: { id: "dst" } });
  const remaining = await sidecar.call("sync/connections");
  assert.deepEqual(remaining.connections.map((item) => item.id), ["src"]);
  const closedError = await sidecar.callError("sync/tables", { connectionId: "dst" });
  assert.equal(closedError.code, -32000);
  assert.match(closedError.message, /not open/i);
  pass("connection/disconnect closes the session");

  const unknown = await sidecar.callError("sync/unknown");
  assert.equal(unknown.code, -32601);
  pass("unknown methods return -32601");

  console.log("\nAll E2E checks passed.");
} finally {
  sidecar.close();
  await new Promise((done) => {
    if (sidecar.proc.exitCode !== null) return done();
    sidecar.proc.once("exit", done);
    setTimeout(done, 1000);
  });
  try {
    rmSync(workDir, { recursive: true, force: true });
  } catch {
    // Windows may keep the SQLite files locked for a moment; temp files are harmless.
  }
}
