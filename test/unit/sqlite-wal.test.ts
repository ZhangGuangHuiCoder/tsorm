// SQLite WAL + PRAGMA configuration unit tests: covers configureSQLiteConnection itself,
// PRAGMA verification on runtime connections, and cross-process concurrent write/read-write conflict scenarios.
import { describe, expect, test } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configureSQLiteConnection } from "../../src/adapters/sqlite/driver.js";
import { sqlite } from "../../src/adapters/sqlite/index.js";

/**
 * synchronous PRAGMA value: 0=OFF, 1=NORMAL, 2=FULL.
 * NORMAL (1) is recommended in WAL mode, balancing safety and write performance.
 */
const SYNCHRONOUS_NORMAL = 1;
const JOURNAL_MODE_MEMORY_DB = "memory"; // the actual journal_mode name for :memory: databases

/** Read PRAGMA results using prepare().all(). */
function pragma(db: DatabaseSync, name: string): any {
  const rows = db.prepare(`PRAGMA ${name}`).all();
  // Single-row single-column PRAGMA returns [{ key: value }] format
  return rows[0]?.[name] ?? rows[0]?.[Object.keys(rows[0] ?? {})[0]];
}

/**
 * Asynchronously spawn a child process and wait for completion, returning stdout / stderr / exitCode.
 * Uses Bun.spawn + Response.text() to read streams, supporting true parallelism (multiple runChild calls can Promise.all together).
 */
async function runChild(script: string): Promise<{ exit: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exit, stdout: stdout.trim(), stderr: stderr.trim() };
}

describe("configureSQLiteConnection — PRAGMA configuration", () => {
  test("File database: enables WAL, synchronous=NORMAL, foreign_keys=ON, busy_timeout=30000", () => {
    const dir = mkdtempSync(join(tmpdir(), "tsorm-wal-"));
    const file = join(dir, "test.db");
    const db = new DatabaseSync(file);
    try {
      configureSQLiteConnection(db, file);
      expect(pragma(db, "journal_mode")).toBe("wal");
      expect(pragma(db, "synchronous")).toBe(SYNCHRONOUS_NORMAL); // NORMAL = 1
      expect(pragma(db, "foreign_keys")).toBe(1); // ON
      expect(pragma(db, "busy_timeout")).toBe(30000);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(":memory: database: skips WAL (no persistent file), keeps foreign_keys=ON and busy_timeout=30000", () => {
    const db = new DatabaseSync(":memory:");
    try {
      configureSQLiteConnection(db, ":memory:");
      // :memory: does not support WAL, keep SQLite's built-in "memory" journal_mode
      expect(pragma(db, "journal_mode")).toBe(JOURNAL_MODE_MEMORY_DB);
      expect(pragma(db, "foreign_keys")).toBe(1);
      expect(pragma(db, "busy_timeout")).toBe(30000);
    } finally {
      db.close();
    }
  });
});

describe("sqlite() runtime connection — PRAGMA applied", () => {
  test("Runtime connection (connectSQLite) defaults to WAL + standard PRAGMA", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsorm-wal-rt-"));
    const file = join(dir, "test.db");
    const adapter = sqlite({ connection: "file:" + file });
    const runtime = await adapter.connect();
    const session = await runtime.acquire();
    try {
      const { rows } = await session.execute({ text: "PRAGMA journal_mode", values: [] });
      expect((rows[0] as any)?.journal_mode).toBe("wal");
    } finally {
      await session.release();
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test(":memory: runtime connection skips WAL", async () => {
    const adapter = sqlite({ connection: "file::memory:" });
    const runtime = await adapter.connect();
    const session = await runtime.acquire();
    try {
      const { rows } = await session.execute({ text: "PRAGMA journal_mode", values: [] });
      // :memory: database journal_mode is SQLite's built-in "memory"
      expect((rows[0] as any)?.journal_mode).toBe(JOURNAL_MODE_MEMORY_DB);
    } finally {
      await session.release();
      await runtime.close();
    }
  });
});

describe("Cross-process concurrent access — WAL + busy_timeout eliminates lock conflicts", () => {
  const CHILD_COUNT = 4;
  const INSERTS_PER_CHILD = 50;

  /**
   * Create an isolated sandbox directory under /tmp (Bun child processes cannot access macOS /var/folders temp dir).
   * Also ensures child processes can see this path under sandbox redirect environments.
   */
  function childSandboxDir(prefix: string): string {
    const parent = mkdtempSync(join(tmpdir(), prefix));
    // Create another directory with the same name under /tmp so child processes can open it
    const childDir = mkdtempSync(`/tmp/tsorm-wal-${prefix}-`);
    // Child processes only use childDir; the parent could use parent too but for simplicity both use childDir
    rmSync(parent, { recursive: true, force: true });
    return childDir;
  }

  /**
   * Trigger file-level SQLite locks using real child processes (not Bun.Worker, which shares the process and V8).
   * Each child process opens an independent DatabaseSync connection and batch-writes the same file.
   * Under WAL + busy_timeout=30s, all writes should complete successfully.
   */
  test("Multi-process concurrent writes: WAL + busy_timeout makes all writes succeed with no database is locked", async () => {
    const dir = childSandboxDir("conc");
    const file = join(dir, "test.db");
    try {
      // Parent process creates the table
      const setup = new DatabaseSync(file);
      setup.exec("PRAGMA journal_mode=WAL;");
      setup.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, writer TEXT, v TEXT);");
      setup.close();

      const childScript = (filePath: string, writer: string, count: number) => `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(filePath)});
db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=30000; PRAGMA foreign_keys=ON;");
const stmt = db.prepare("INSERT INTO items (writer, v) VALUES (?, ?)");
for (let i = 0; i < ${count}; i++) {
  stmt.run(${JSON.stringify(writer)}, "val-" + i);
}
db.close();
console.log("ok:" + ${count});
`;

      // Launch all child processes in parallel — this triggers real file lock contention
      const results = await Promise.all(
        Array.from({ length: CHILD_COUNT }, (_, i) => runChild(childScript(file, `w${i}`, INSERTS_PER_CHILD))),
      );

      // Assert: all child processes exit successfully, no lock errors
      const failed = results.filter((r) => r.exit !== 0);
      expect(failed.length).toBe(0);
      for (const r of results) {
        expect(r.stdout).toContain("ok:" + INSERTS_PER_CHILD);
        expect(r.stderr).not.toMatch(/database is locked|SQLITE_BUSY/);
      }

      // Final row count = CHILD_COUNT × INSERTS_PER_CHILD
      const verify = new DatabaseSync(file);
      const count = verify.prepare("SELECT COUNT(*) as c FROM items").all()[0].c;
      expect(count).toBe(CHILD_COUNT * INSERTS_PER_CHILD);
      verify.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  /**
   * Multi-process simultaneous read and write — readers should not be blocked by writers in WAL mode.
   * While child processes write, readers can still SELECT successfully.
   */
  test("Multi-process read-write concurrency: WAL lets reads and writes not block each other", async () => {
    const dir = childSandboxDir("rw");
    const file = join(dir, "test.db");
    try {
      // Parent process creates table + inserts initial data
      const setup = new DatabaseSync(file);
      setup.exec("PRAGMA journal_mode=WAL;");
      setup.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, v TEXT);");
      setup.prepare("INSERT INTO items (v) VALUES (?)").run("seed");
      setup.close();

      // writer: keeps writing
      const writerScript = (filePath: string) => `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(filePath)});
db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=30000;");
const stmt = db.prepare("INSERT INTO items (v) VALUES (?)");
for (let i = 0; i < 30; i++) {
  stmt.run("w-" + i);
  // Brief sleep to give reader a window
  await new Promise(r => setTimeout(r, 10));
}
db.close();
console.log("writer-done");
`;

      // reader: keeps querying while writer is running
      const readerScript = (filePath: string) => `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(${JSON.stringify(filePath)});
db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=30000;");
let ok = 0;
for (let i = 0; i < 30; i++) {
  const rows = db.prepare("SELECT COUNT(*) as c FROM items").all();
  ok++;
  await new Promise(r => setTimeout(r, 10));
}
db.close();
console.log("reader-done:" + ok);
`;

      // Launch 1 writer + 2 readers in parallel
      const [w1, r1, r2] = await Promise.all([
        runChild(writerScript(file)),
        runChild(readerScript(file)),
        runChild(readerScript(file)),
      ]);

      expect(w1.exit).toBe(0);
      expect(r1.exit).toBe(0);
      expect(r2.exit).toBe(0);
      expect(r1.stdout).toContain("reader-done:30");
      expect(r2.stdout).toContain("reader-done:30");
      // No lock errors
      for (const r of [w1, r1, r2]) {
        expect(r.stderr).not.toMatch(/database is locked|SQLITE_BUSY/);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
