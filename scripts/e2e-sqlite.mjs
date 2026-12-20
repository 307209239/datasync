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

  call(method, params = {}, timeoutMs = 30000) {
    const id = this.nextId++;
    return new Promise((ok, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`Timed out waiting for ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          ok(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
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
  CREATE TABLE struct_same (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE INDEX idx_struct_same_name ON struct_same (name);
  CREATE TABLE struct_add (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER DEFAULT 5);
  CREATE INDEX idx_struct_add_name ON struct_add (name);
  CREATE INDEX idx_struct_add_qty ON struct_add (qty);
  CREATE TABLE struct_create (id INTEGER PRIMARY KEY, title TEXT NOT NULL, score REAL DEFAULT 0);
  CREATE INDEX idx_struct_create_title ON struct_create (title);
  CREATE TABLE struct_rebuild (id INTEGER PRIMARY KEY, code TEXT NOT NULL DEFAULT 'x', extra TEXT);
  CREATE INDEX idx_struct_rebuild_code ON struct_rebuild (code);
  CREATE TABLE struct_bad (id INTEGER PRIMARY KEY, req TEXT NOT NULL);
  CREATE TABLE struct_bad2 (id INTEGER PRIMARY KEY);
  CREATE VIEW struct_view AS SELECT id FROM users;
  CREATE TABLE xfer_new (id INTEGER PRIMARY KEY, name TEXT, qty INTEGER);
  INSERT INTO xfer_new VALUES (1, 'alpha', 10), (2, 'b''eta', 20);
  CREATE INDEX idx_xfer_new_name ON xfer_new (name);
  CREATE TABLE xfer_exist (id INTEGER PRIMARY KEY, name TEXT);
  INSERT INTO xfer_exist VALUES (1, 'src1'), (2, 'src2');
  CREATE TABLE gen_items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INTEGER, price REAL);
  CREATE TABLE mask_users (id INTEGER PRIMARY KEY, name TEXT, email TEXT, age INTEGER, note TEXT, code TEXT);
  INSERT INTO mask_users VALUES (1, 'Alice', 'alice@example.com', 30, 'secret', 'ABC123'), (2, 'Bob', 'bob@test.org', 40, 'hidden', 'XYZ789');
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
  CREATE TABLE struct_same (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
  CREATE INDEX idx_struct_same_name ON struct_same (name);
  CREATE TABLE struct_add (id INTEGER PRIMARY KEY, name TEXT, legacy TEXT);
  CREATE INDEX idx_struct_add_legacy ON struct_add (legacy);
  CREATE TABLE struct_drop (id INTEGER PRIMARY KEY, legacy TEXT);
  CREATE TABLE struct_rebuild (id INTEGER PRIMARY KEY, code INTEGER, extra TEXT);
  INSERT INTO struct_rebuild VALUES (1, 7, 'keep');
  CREATE INDEX idx_struct_rebuild_code ON struct_rebuild (code);
  CREATE TABLE struct_bad (id INTEGER PRIMARY KEY);
  INSERT INTO struct_bad VALUES (1);
  CREATE VIEW struct_view AS SELECT id FROM users;
  CREATE TABLE xfer_exist (id INTEGER PRIMARY KEY, name TEXT, extra TEXT);
  INSERT INTO xfer_exist VALUES (9, 'old', 'keep');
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
  assert.deepEqual(init.plugin, { id: "com.dbxsync.datasync", version: "0.4.0" });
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

  // ---- connection info ----
  const srcInfo = await sidecar.call("sync/connection_info", { connectionId: "src" });
  assert.equal(srcInfo.id, "src");
  assert.equal(srcInfo.dialect, "sqlite");
  assert.equal(srcInfo.database, sourcePath);
  assert.match(srcInfo.serverVersion, /SQLite/);
  pass("sync/connection_info returns server details");

  // ---- structure sync (SQLite) ----
  const structScope = {
    source: { connectionId: "src", namespace: "main" },
    target: { connectionId: "dst", namespace: "main" },
  };
  const structNames = [
    "struct_same",
    "struct_add",
    "struct_drop",
    "struct_create",
    "struct_rebuild",
    "struct_bad",
    "struct_bad2",
    "struct_view",
  ];
  const structure = await sidecar.call("structure/compare", { ...structScope, tables: structNames });
  assert.equal(structure.summary.tables, 8);
  assert.equal(structure.summary.compared, 7);
  assert.equal(structure.summary.failed, 1);
  assert.equal(structure.summary.changedTables, 6);
  const structByName = (name) => structure.entries.find((entry) => entry.name === name);

  const sameEntry = structByName("struct_same");
  assert.equal(sameEntry.status, "ok");
  assert.equal(sameEntry.hasChanges, false);
  assert.equal(sameEntry.selected, false);
  assert.equal(sameEntry.statements.length, 0);
  assert.equal(sameEntry.counts.same, 4);

  const addEntry = structByName("struct_add");
  assert.deepEqual(addEntry.counts, { create: 3, drop: 2, modify: 0, same: 3 });
  assert.equal(addEntry.selected, true);
  const addSqls = addEntry.statements.map((statement) => statement.sql);
  assert.ok(addSqls.some((sql) => sql.includes('ADD COLUMN "qty" INTEGER DEFAULT 5')));
  assert.ok(addSqls.some((sql) => sql === 'ALTER TABLE "main"."struct_add" DROP COLUMN "legacy";'));
  assert.ok(addSqls.indexOf('DROP INDEX "main"."idx_struct_add_legacy";') < addSqls.indexOf('ALTER TABLE "main"."struct_add" DROP COLUMN "legacy";'));
  assert.ok(addSqls.some((sql) => sql === 'CREATE INDEX "main"."idx_struct_add_name" ON "struct_add" ("name");'));
  assert.ok(addSqls.some((sql) => sql === 'CREATE INDEX "main"."idx_struct_add_qty" ON "struct_add" ("qty");'));

  const dropEntry = structByName("struct_drop");
  assert.equal(dropEntry.sourceTable, null);
  assert.equal(dropEntry.targetTable.table, "struct_drop");
  assert.equal(dropEntry.counts.drop, 1);
  assert.deepEqual(dropEntry.statements.map((statement) => statement.sql), ['DROP TABLE "main"."struct_drop";']);

  const createEntry = structByName("struct_create");
  assert.equal(createEntry.targetTable, null);
  assert.equal(createEntry.sourceTable.table, "struct_create");
  assert.equal(createEntry.counts.create, 1);
  assert.equal(createEntry.selected, true);
  assert.match(createEntry.statements[0].sql, /^CREATE TABLE "main"\."struct_create" \(/);
  assert.ok(createEntry.statements[0].sql.includes('"title" TEXT NOT NULL'));
  assert.ok(createEntry.statements[0].sql.includes('"score" REAL DEFAULT 0'));
  assert.ok(createEntry.statements.some((statement) => statement.sql === 'CREATE INDEX "main"."idx_struct_create_title" ON "struct_create" ("title");'));

  const rebuildEntry = structByName("struct_rebuild");
  assert.equal(rebuildEntry.counts.modify, 1);
  assert.equal(rebuildEntry.selected, true);
  const rebuildSqls = rebuildEntry.statements.map((statement) => statement.sql);
  assert.ok(rebuildSqls[0].includes('DROP TABLE IF EXISTS "main"."struct_rebuild__dbxsync_new";'));
  assert.ok(rebuildSqls.some((sql) => /^CREATE TABLE "main"\."struct_rebuild__dbxsync_new"/.test(sql)));
  assert.ok(rebuildSqls.some((sql) => sql.startsWith('INSERT INTO "main"."struct_rebuild__dbxsync_new"')));
  assert.ok(rebuildSqls.includes('DROP TABLE "main"."struct_rebuild";'));
  assert.ok(rebuildSqls.some((sql) => sql.includes('RENAME TO "struct_rebuild";')));
  assert.ok(rebuildSqls.some((sql) => sql.includes('CREATE INDEX "main"."idx_struct_rebuild_code"')));
  assert.ok(rebuildEntry.warnings.some((warning) => warning.includes("重建表")));

  const badEntry = structByName("struct_bad");
  assert.equal(badEntry.counts.create, 1);
  assert.ok(badEntry.statements[0].sql.includes('ADD COLUMN "req" TEXT NOT NULL'));

  const bad2Entry = structByName("struct_bad2");
  assert.equal(bad2Entry.counts.create, 1);
  assert.equal(bad2Entry.targetTable, null);

  const viewEntry = structByName("struct_view");
  assert.equal(viewEntry.status, "error");
  assert.match(viewEntry.error, /视图|view/i);
  assert.equal(viewEntry.selected, false);
  assert.equal(structure.entries.filter((entry) => entry.selected).length, 6);
  pass("structure/compare explains table, column, primary key and index differences");

  const fullStructPreview = await sidecar.call("structure/preview", { batchId: structure.batchId });
  assert.equal(fullStructPreview.sections.length, 6);
  assert.equal(fullStructPreview.totalStatements, 16);
  assert.match(fullStructPreview.sql, /-- main\.struct_add \(5 statement\(s\)\)/);
  assert.match(fullStructPreview.sql, /-- main\.struct_create \(2 statement\(s\)\)/);
  assert.match(fullStructPreview.sql, /DROP TABLE "main"\."struct_drop";/);
  assert.equal(fullStructPreview.dialect, "sqlite");

  const toggled = await sidecar.call("structure/select", { batchId: structure.batchId, index: 1, selected: false });
  assert.equal(toggled.selected, false);
  const partialStructPreview = await sidecar.call("structure/preview", { batchId: structure.batchId });
  assert.equal(partialStructPreview.sections.length, 5);
  assert.equal(partialStructPreview.totalStatements, 11);
  const sameSelect = await sidecar.call("structure/select", { batchId: structure.batchId, index: 0, selected: true });
  assert.equal(sameSelect.selected, false);
  const badSelect = await sidecar.callError("structure/select", { batchId: structure.batchId, index: 99, selected: true });
  assert.equal(badSelect.code, -32602);
  await sidecar.call("structure/select", { batchId: structure.batchId, index: 1, selected: true });
  pass("structure/select toggles tables in the deployment script");

  const deploy = await sidecar.call("structure/execute", { batchId: structure.batchId });
  assert.equal(deploy.success, false);
  assert.equal(deploy.total, 16);
  assert.equal(deploy.executed, 15);
  assert.equal(deploy.failed, 1);
  assert.equal(deploy.rolledBack, true);
  assert.equal(deploy.tables.length, 6);
  const failedReport = deploy.tables.find((table) => table.table === "main.struct_bad");
  assert.equal(failedReport.success, false);
  assert.equal(failedReport.rolledBack, true);
  assert.equal(failedReport.errors.length, 1);
  assert.match(failedReport.errors[0].message, /NOT NULL/i);
  const okReport = deploy.tables.find((table) => table.table === "main.struct_bad2");
  assert.equal(okReport.success, true);
  assert.equal(okReport.executed, 1);
  const rebuildReport = deploy.tables.find((table) => table.table === "main.struct_rebuild");
  assert.equal(rebuildReport.success, true);
  assert.equal(rebuildReport.executed, 6);

  let structDb = new DatabaseSync(targetPath);
  const tableExists = (name) =>
    structDb.prepare("SELECT count(*) AS c FROM sqlite_master WHERE type = 'table' AND name = ?").get(name).c;
  assert.equal(tableExists("struct_drop"), 0);
  assert.equal(tableExists("struct_create"), 1);
  assert.equal(tableExists("struct_bad2"), 1);
  assert.deepEqual(
    structDb.prepare("PRAGMA table_info(struct_create)").all().map((row) => row.name),
    ["id", "title", "score"],
  );
  const createdTitle = structDb.prepare("PRAGMA table_info(struct_create)").all().find((row) => row.name === "title");
  assert.equal(createdTitle.notnull, 1);
  assert.deepEqual(
    structDb.prepare("PRAGMA index_list(struct_create)").all().map((row) => row.name),
    ["idx_struct_create_title"],
  );
  assert.deepEqual(
    structDb.prepare("PRAGMA table_info(struct_add)").all().map((row) => row.name),
    ["id", "name", "qty"],
  );
  assert.deepEqual(
    structDb.prepare("PRAGMA index_list(struct_add)").all().map((row) => row.name).sort(),
    ["idx_struct_add_name", "idx_struct_add_qty"],
  );
  const rebuilt = structDb.prepare("SELECT id, code, typeof(code) AS kind, extra FROM struct_rebuild").get();
  assert.deepEqual({ ...rebuilt }, { id: 1, code: "7", kind: "text", extra: "keep" });
  const rebuiltSql = structDb.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'struct_rebuild'").get().sql;
  assert.match(rebuiltSql, /"code" TEXT NOT NULL DEFAULT 'x'/i);
  assert.deepEqual(
    structDb.prepare("PRAGMA index_list(struct_rebuild)").all().map((row) => row.name),
    ["idx_struct_rebuild_code"],
  );
  assert.deepEqual(
    structDb.prepare("PRAGMA table_info(struct_bad)").all().map((row) => row.name),
    ["id"],
  );
  structDb.close();
  pass("structure/execute deploys DDL per table and isolates failures");

  const emptyDeploy = await sidecar.call("structure/execute", { batchId: structure.batchId });
  assert.equal(emptyDeploy.total, 0);
  assert.deepEqual(emptyDeploy.tables, []);
  assert.equal(emptyDeploy.success, true);
  pass("structure/execute skips already executed batches");

  const emptyStruct = await sidecar.callError("structure/compare", { ...structScope, tables: [] });
  assert.equal(emptyStruct.code, -32602);
  const dupStruct = await sidecar.callError("structure/compare", {
    ...structScope,
    tables: ["struct_same", "STRUCT_SAME"],
  });
  assert.equal(dupStruct.code, -32602);
  const missingScope = await sidecar.callError("structure/compare", { tables: ["struct_same"] });
  assert.equal(missingScope.code, -32602);
  await sidecar.call("structure/discard", { batchId: structure.batchId });
  const expiredStruct = await sidecar.callError("structure/preview", { batchId: structure.batchId });
  assert.equal(expiredStruct.code, -32000);
  assert.match(expiredStruct.message, /expired/i);
  pass("structure validation, discard and expiry");

  // ---- tools: SQL console, transfer, generate, mask, dictionary, monitor, search ----
  const cellText = (cell) => (cell && cell.v !== null && cell.v !== undefined ? cell.v : null);

  const consoleSelect = await sidecar.call("query/execute", { connectionId: "src", sql: "SELECT id, name FROM users WHERE id = 1" });
  assert.deepEqual(consoleSelect.columns, ["id", "name"]);
  assert.equal(consoleSelect.rows.length, 1);
  assert.equal(cellText(consoleSelect.rows[0][0]), "1");
  assert.equal(cellText(consoleSelect.rows[0][1]), "Alice");
  const consoleInsert = await sidecar.call("query/execute", { connectionId: "src", sql: "INSERT INTO gen_items (name, qty, price) VALUES ('manual', 5, 1.5)" });
  assert.equal(consoleInsert.affectedRows, 1);
  assert.deepEqual(consoleInsert.columns, []);
  const consoleDelete = await sidecar.call("query/execute", { connectionId: "src", sql: "DELETE FROM gen_items WHERE name = 'manual'" });
  assert.equal(consoleDelete.affectedRows, 1);
  const consoleError = await sidecar.callError("query/execute", { connectionId: "src", sql: "SELECT * FROM missing_table_xyz" });
  assert.equal(consoleError.code, -32000);
  const consoleMissing = await sidecar.callError("query/execute", { connectionId: "src" });
  assert.equal(consoleMissing.code, -32602);
  pass("query/execute runs SQL and reports affected rows");

  const transferScope = {
    source: { connectionId: "src", namespace: "main" },
    target: { connectionId: "dst", namespace: "main" },
  };
  const transferPlan = await sidecar.call("transfer/compare", { ...transferScope, tables: ["xfer_new", "xfer_exist", "struct_view", "no_such_table"] });
  assert.equal(transferPlan.summary.tables, 4);
  assert.equal(transferPlan.summary.compared, 2);
  assert.equal(transferPlan.summary.failed, 2);
  assert.equal(transferPlan.summary.willCreate, 1);
  assert.equal(transferPlan.summary.totalRows, 4);
  const [tNew, tExist, tView, tMissing] = transferPlan.entries;
  assert.equal(tNew.status, "ok");
  assert.equal(tNew.create, true);
  assert.deepEqual(tNew.columns, ["id", "name", "qty"]);
  assert.equal(tNew.rowCount, 2);
  assert.ok(tNew.ddl.some((sql) => sql.startsWith("CREATE TABLE")));
  assert.ok(tNew.ddl.some((sql) => sql.includes("idx_xfer_new_name")));
  assert.equal(tExist.status, "ok");
  assert.equal(tExist.create, false);
  assert.deepEqual(tExist.columns, ["id", "name"]);
  assert.deepEqual(tExist.skippedColumns, []);
  assert.ok(tExist.warnings.some((text) => text.includes("extra")));
  assert.equal(tView.status, "error");
  assert.match(tView.error, /视图/);
  assert.equal(tMissing.status, "error");
  const transferDup = await sidecar.callError("transfer/compare", { ...transferScope, tables: ["xfer_new", "XFER_NEW"] });
  assert.equal(transferDup.code, -32602);
  const transferEmpty = await sidecar.callError("transfer/compare", { ...transferScope, tables: [] });
  assert.equal(transferEmpty.code, -32602);
  pass("transfer/compare plans tables, creates missing ones and flags views");

  const transferRun = await sidecar.call("transfer/execute", { batchId: transferPlan.batchId, continueOnError: true });
  assert.equal(transferRun.success, false);
  assert.equal(transferRun.total, 4);
  assert.equal(transferRun.executed, 2);
  assert.equal(transferRun.failed, 2);
  assert.equal(transferRun.rowsCopied, 4);
  const copied = await sidecar.call("query/execute", { connectionId: "dst", sql: "SELECT id, name, qty FROM xfer_new ORDER BY id" });
  assert.equal(copied.rows.length, 2);
  assert.deepEqual(copied.rows[0].map(cellText), ["1", "alpha", "10"]);
  assert.deepEqual(copied.rows[1].map(cellText), ["2", "b'eta", "20"]);
  const copiedIndex = await sidecar.call("query/execute", { connectionId: "dst", sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_xfer_new_name'" });
  assert.equal(copiedIndex.rows.length, 1);
  const appended = await sidecar.call("query/execute", { connectionId: "dst", sql: "SELECT id, name, extra FROM xfer_exist ORDER BY id" });
  assert.equal(appended.rows.length, 3);
  assert.deepEqual(appended.rows.map((row) => row.map(cellText)), [["1", "src1", null], ["2", "src2", null], ["9", "old", "keep"]]);
  const transferAgain = await sidecar.call("transfer/execute", { batchId: transferPlan.batchId });
  assert.equal(transferAgain.executed, 0);
  assert.equal(transferAgain.rowsCopied, 0);
  pass("transfer/execute creates tables, copies rows and appends to existing tables");

  const replacePlan = await sidecar.call("transfer/compare", { ...transferScope, tables: ["xfer_exist"], mode: "replace" });
  assert.equal(replacePlan.mode, "replace");
  const replaceRun = await sidecar.call("transfer/execute", { batchId: replacePlan.batchId });
  assert.equal(replaceRun.success, true);
  assert.equal(replaceRun.executed, 1);
  assert.equal(replaceRun.rowsCopied, 2);
  const replaced = await sidecar.call("query/execute", { connectionId: "dst", sql: "SELECT id, name FROM xfer_exist ORDER BY id" });
  assert.deepEqual(replaced.rows.map((row) => row.map(cellText)), [["1", "src1"], ["2", "src2"]]);
  await sidecar.call("transfer/discard", { batchId: replacePlan.batchId });
  const expiredTransfer = await sidecar.callError("transfer/execute", { batchId: replacePlan.batchId });
  assert.equal(expiredTransfer.code, -32000);
  pass("transfer replace mode truncates the target table first and discard expires the plan");

  const generated = await sidecar.call("generate/run", {
    scope: { connectionId: "src", namespace: "main" },
    tables: [{ table: "gen_items", rows: 3 }, { table: "no_such_table", rows: 2 }],
    prefix: "seed_",
  });
  assert.equal(generated.success, false);
  assert.equal(generated.total, 2);
  assert.equal(generated.succeeded, 1);
  assert.equal(generated.failed, 1);
  assert.equal(generated.inserted, 3);
  assert.equal(generated.tables[0].success, true);
  assert.equal(generated.tables[0].insertedRows, 3);
  assert.equal(generated.tables[1].success, false);
  const genRows = await sidecar.call("query/execute", { connectionId: "src", sql: "SELECT id, name, qty, price FROM gen_items ORDER BY id" });
  assert.equal(genRows.rows.length, 3);
  assert.deepEqual(genRows.rows.map((row) => cellText(row[0])), ["1", "2", "3"]);
  assert.ok(genRows.rows.every((row) => cellText(row[1]).startsWith("seed_")));
  const generatedAgain = await sidecar.call("generate/run", {
    scope: { connectionId: "src", namespace: "main" },
    tables: [{ table: "gen_items", rows: 2 }],
    prefix: "more_",
  });
  assert.equal(generatedAgain.inserted, 2);
  const genIds = await sidecar.call("query/execute", { connectionId: "src", sql: "SELECT id FROM gen_items ORDER BY id" });
  assert.deepEqual(genIds.rows.map((row) => cellText(row[0])), ["1", "2", "3", "4", "5"]);
  const badGenerate = await sidecar.callError("generate/run", {
    scope: { connectionId: "src", namespace: "main" },
    tables: [],
  });
  assert.equal(badGenerate.code, -32602);
  pass("generate/run inserts typed test rows and continues past failing tables");

  const maskRun = await sidecar.call("mask/run", {
    scope: { connectionId: "src", namespace: "main" },
    tables: [{
      table: "mask_users",
      rules: [
        { column: "name", rule: "fixed", value: "hidden" },
        { column: "email", rule: "email" },
        { column: "age", rule: "random" },
        { column: "note", rule: "null" },
        { column: "code", rule: "mask" },
      ],
    }],
  });
  assert.equal(maskRun.success, true);
  assert.equal(maskRun.updated, 2);
  const masked = await sidecar.call("query/execute", { connectionId: "src", sql: "SELECT id, name, email, age, note, code FROM mask_users ORDER BY id" });
  assert.deepEqual(masked.rows.map((row) => cellText(row[1])), ["hidden", "hidden"]);
  assert.equal(cellText(masked.rows[0][2]), "a***@example.com");
  assert.equal(cellText(masked.rows[1][2]), "b***@test.org");
  assert.notEqual(cellText(masked.rows[0][3]), "30");
  assert.equal(cellText(masked.rows[0][4]), null);
  assert.deepEqual(masked.rows.map((row) => cellText(row[5])), ["A***3", "X***9"]);
  const maskBadCol = await sidecar.call("mask/run", {
    scope: { connectionId: "src", namespace: "main" },
    tables: [{ table: "mask_users", rules: [{ column: "missing_col", rule: "null" }] }],
  });
  assert.equal(maskBadCol.success, false);
  assert.equal(maskBadCol.failed, 1);
  const maskNoPk = await sidecar.call("mask/run", {
    scope: { connectionId: "src", namespace: "main" },
    tables: [{ table: "struct_view", rules: [{ column: "id", rule: "null" }] }],
  });
  assert.equal(maskNoPk.success, false);
  pass("mask/run applies fixed, email, random, null and mask rules via primary keys");

  const dict = await sidecar.call("dictionary/data", { scope: { connectionId: "src", namespace: "main" } });
  assert.equal(dict.connection.dialect, "sqlite");
  assert.equal(dict.namespace, "main");
  assert.match(dict.connection.serverVersion, /SQLite/);
  const dictXfer = dict.tables.find((table) => table.name === "xfer_new");
  assert.ok(dictXfer);
  assert.equal(dictXfer.rowCount, 2);
  assert.deepEqual(dictXfer.columns.map((column) => column.name), ["id", "name", "qty"]);
  assert.deepEqual(dictXfer.primaryKey, ["id"]);
  assert.ok(dictXfer.indexes.some((index) => index.name === "idx_xfer_new_name"));
  const dictFiltered = await sidecar.call("dictionary/data", {
    scope: { connectionId: "src", namespace: "main" },
    tables: ["mask_users", "gen_items"],
  });
  assert.deepEqual(dictFiltered.tables.map((table) => table.name).sort(), ["gen_items", "mask_users"]);
  pass("dictionary/data returns tables, columns, keys and indexes");

  const monitor = await sidecar.call("monitor/stats", { connectionId: "src" });
  assert.equal(monitor.dialect, "sqlite");
  assert.match(monitor.serverVersion, /SQLite/);
  const metricKeys = monitor.metrics.map((metric) => metric.key);
  for (const key of ["db_size", "table_count", "page_count", "page_size"]) {
    assert.ok(metricKeys.includes(key), `missing metric ${key}`);
  }
  pass("monitor/stats reports server metrics");

  const findEmail = await sidecar.call("search/objects", {
    scope: { connectionId: "src", namespace: "main" },
    keyword: "email",
    scopes: ["table", "view", "column"],
  });
  assert.ok(findEmail.results.some((item) => item.objectType === "column" && item.table === "mask_users" && item.column === "email"));
  const findTables = await sidecar.call("search/objects", {
    scope: { connectionId: "src", namespace: "main" },
    keyword: "xfer_",
    scopes: ["table"],
  });
  assert.deepEqual(findTables.results.map((item) => item.table).sort(), ["xfer_exist", "xfer_new"]);
  assert.ok(findTables.results.every((item) => item.objectType === "table"));
  const findMissing = await sidecar.callError("search/objects", {
    scope: { connectionId: "src", namespace: "main" },
  });
  assert.equal(findMissing.code, -32602);
  pass("search/objects finds tables, views and columns by keyword");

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
