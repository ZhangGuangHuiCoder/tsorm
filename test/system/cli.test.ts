// CLI: behavior and exit codes for all commands (validate / generate / migrate / deploy / resolve / diff / push).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

const cli = new URL("../../src/cli.ts", import.meta.url).pathname;

/** Initial model. */
const V1 = "model Note {\n  id: int @id @auto\n  text: string\n}\n";
/** Adds a column on top of V1. */
const V2 = "model Note {\n  id: int @id @auto\n  text: string\n  done: boolean = false\n}\n";
let dir: string;
const workdirs: string[] = [];

/** Creates an isolated temp directory for migration flows; schema is fixed to V1. */
function workdir() {
  const d = mkdtempSync(join(tmpdir(), "tsorm-cli-mig-"));
  workdirs.push(d);
  writeFileSync(join(d, "schema.orm"), V1);
  return d;
}

/** Runs the CLI in `cwd` (default `dir`): first clears env vars that might interfere and pins an English locale (avoids macOS system-language fallback), then merges in `env`. */
function run(args: string[], env: Record<string, string> = {}, cwd = dir) {
  const base = { ...process.env };
  for (const key of ["DATABASE_URL", "CI", "LC_ALL", "LC_MESSAGES", "LANG"]) {
    delete base[key];
  }
  const result = Bun.spawnSync(["bun", cli, ...args], {
    cwd,
    env: { ...base, LANG: "en_US.UTF-8", ...env },
  });
  return {
    code: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "tsorm-cli-"));
  writeFileSync(join(dir, "schema.orm"), V1);
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  for (const d of workdirs) {
    rmSync(d, { recursive: true, force: true });
  }
});

describe("cli", () => {
  // validate accepts a valid schema and reports errors with positions
  test("validate accepts a valid schema and reports errors with positions", () => {
    expect(run(["validate"]).code).toBe(0);
    writeFileSync(join(dir, "bad.orm"), "model Bad {\n  id int @id\n}\n");
    const bad = run(["validate", "--schema", "bad.orm"]);
    expect(bad.code).not.toBe(0);
    expect(bad.stderr + bad.stdout).toMatch(/2:\d+/);
  });

  // generate produces a client file
  test("generate writes a client", () => {
    expect(run(["generate", "--out", "client.ts"]).code).toBe(0);
    expect(readFileSync(join(dir, "client.ts"), "utf8")).toContain("export type NoteRow");
  });

  test("README quickstart generates client, creates tables, and executes relation writes on an empty DB", () => {
    const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
    const snippets = [...readme.matchAll(/```ts\n([\s\S]*?)```/g)];
    expect(snippets).toHaveLength(2);
    const commands = [...readme.matchAll(/^(?:DATABASE_URL=(\S+) )?tsorm (.+)$/gm)];
    expect(commands).toHaveLength(2);
    const d = workdir();
    writeFileSync(join(d, "schema.orm"), snippets[0][1]);
    expect(existsSync(join(d, "app.sqlite"))).toBeFalse();
    for (const [index, command] of commands.entries()) {
      const result = run(command[2].split(/\s+/), command[1] ? { DATABASE_URL: command[1] } : {}, d);
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);
      expect(existsSync(join(d, "app.sqlite"))).toBe(index === 1);
    }
    // The temp project is wired to the current source to avoid depending on a published package or stale dist; does not alter example code or generation logic.
    const clientPath = join(d, "generated/client.ts");
    const generated = readFileSync(clientPath, "utf8");
    expect(generated).toContain('from "@ofis/tsorm"');
    const runtime = new URL("../../src/index.ts", import.meta.url).href;
    writeFileSync(clientPath, generated.replaceAll('"@ofis/tsorm"', JSON.stringify(runtime)));
    writeFileSync(join(d, "example.ts"), snippets[1][1]);
    const result = Bun.spawnSync(["bun", "example.ts"], { cwd: d, env: process.env });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString()).toContain("alice@example.com");
    expect(result.stdout.toString()).toContain("posts:");
    // Note: not using readOnly because Bun's node:sqlite has a WAL checkpoint + readOnly bug
    // ("unable to open database file" on prepare after WAL checkpoint), while Node.js handles it correctly.
    const db = new DatabaseSync(join(d, "app.sqlite"));
    try {
      expect(db.prepare('SELECT u.email, p.title FROM "User" u JOIN "Post" p ON p."authorId" = u.id').all()).toEqual([{ email: "alice@example.com", title: "Hello" }]);
    } finally {
      db.close();
    }
  });

  // diff --from empty prints table DDL
  test("diff --from empty prints DDL", () => {
    const result = run(["diff", "--from", "empty"]);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('CREATE TABLE "Note"');
  });

  // Unknown commands and unknown options are rejected
  test("unknown commands and options are rejected", () => {
    expect(run(["explode"]).code).not.toBe(0);
    expect(run(["deploy", "--nope"]).code).not.toBe(0);
  });

  // Boolean flags do not accept explicit assignment
  test.each(["--force=false", "--reset=false"])("rejects assigned boolean flags: %s", (flag) => {
    const result = Bun.spawnSync(["bun", cli, "push", flag], {
      env: { ...process.env, CI: "1", DATABASE_URL: "file::memory:" },
    });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr.toString()).toContain("does not accept a value");
  });
});

describe("cli migrations", () => {
  // --help / -h prints usage; no command prints usage with exit code 1; --help after a command prints subcommand help
  test("--help prints usage", () => {
    const help = run(["--help"]);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain("Usage: tsorm");
    expect(run(["-h"]).code).toBe(0);
    expect(run(["migrate", "--help"]).stdout).toContain("Usage: tsorm migrate");
    expect(run(["migrate", "--help"]).code).toBe(0);
    expect(run([]).code).toBe(1);
  });

  // Help follows system locale: zh-prefixed locales print Chinese usage, everything else stays English; C/POSIX falls back to system language on macOS, so results are environment-dependent — only assert successful exit
  test("--help follows the system locale", () => {
    const zh = run(["--help"], { LANG: "zh_CN.UTF-8" });
    expect(zh.code).toBe(0);
    expect(zh.stdout).toContain("用法: tsorm");
    expect(run(["--help"], { LANG: "en_US.UTF-8" }).stdout).toContain("Usage: tsorm");
    expect(run(["--help"], { LC_ALL: "zh" }).stdout).toContain("用法: tsorm");
    expect(run(["migrate", "--help"], { LANG: "zh_CN.UTF-8" }).stdout).toContain("用法: tsorm migrate");
    expect(run(["--help"], { LANG: "C.UTF-8" }).code).toBe(0);
  });

  // migrate reads DATABASE_URL to create the DB and apply migrations; --create-only only generates, deploy applies them
  test("migrate reads DATABASE_URL and deploy applies pending migrations", async () => {
    const d = workdir();
    const env = { DATABASE_URL: "file:./app.db" };
    expect(run(["migrate", "--name", "init"], env, d).code).toBe(0);
    expect(existsSync(join(d, "app.db"))).toBeTrue();
    expect(
      readdirSync(join(d, "migrations")).filter((f) => {
        return f.endsWith(".sql");
      }),
    ).toHaveLength(1);
    writeFileSync(join(d, "schema.orm"), V2);
    // Migration filenames are second-level timestamps; wait one second before generating consecutive migrations
    await Bun.sleep(1100);
    expect(run(["migrate", "--create-only"], env, d).code).toBe(0);
    const pending = run(["deploy", "--check"], env, d);
    expect(pending.code).toBe(1);
    expect(pending.stdout).toContain("not yet been applied");
    expect(run(["deploy"], env, d).code).toBe(0);
    expect(run(["deploy", "--check"], env, d).code).toBe(0);
    expect(run(["diff", "--check"], env, d).code).toBe(0);
  });

  // diff --check exits 2 when the schema is ahead of migrations, exits 0 when they match
  test("diff --check exits 2 when the schema is ahead of the migrations", () => {
    const d = workdir();
    const env = { DATABASE_URL: "file:./drift.db" };
    expect(run(["migrate"], env, d).code).toBe(0);
    expect(run(["diff", "--check"], env, d).code).toBe(0);
    writeFileSync(join(d, "schema.orm"), V2);
    expect(run(["diff", "--check"], env, d).code).toBe(2);
  });

  // In non-interactive environments, migrate --reset reports NON_INTERACTIVE; --force skips confirmation
  test("migrate --reset needs --force outside a terminal", () => {
    const d = workdir();
    const env = { DATABASE_URL: "file:./reset.db", CI: "1" };
    expect(run(["migrate"], env, d).code).toBe(0);
    const denied = run(["migrate", "--reset"], env, d);
    expect(denied.code).toBe(1);
    expect(denied.stderr).toContain("Error: NON_INTERACTIVE");
    expect(run(["migrate", "--reset", "--force"], env, d).code).toBe(0);
  });

  // resolve --applied baselines an existing database; missing arguments report VALIDATION
  test("resolve --applied baselines an existing database", () => {
    const d = workdir();
    const env = { DATABASE_URL: "file:./baseline.db" };
    expect(run(["push"], env, d).code).toBe(0);
    const ddl = run(["diff", "--from", "empty"], env, d);
    expect(ddl.code).toBe(0);
    mkdirSync(join(d, "migrations"));
    writeFileSync(join(d, "migrations", "00000000000000_init.sql"), ddl.stdout);
    const marked = run(["resolve", "--applied", "00000000000000_init"], env, d);
    expect(marked.code).toBe(0);
    expect(marked.stdout).toContain("marked as applied");
    expect(run(["deploy", "--check"], env, d).code).toBe(0);
    expect(run(["resolve"], env, d).code).toBe(1);
  });

  // push syncs the schema directly; repeated runs report that it is already in sync
  test("push syncs the database directly", () => {
    const d = workdir();
    const env = { DATABASE_URL: "file:./push.db" };
    const first = run(["push"], env, d);
    expect(first.code).toBe(0);
    expect(first.stdout).toContain("now in sync with your schema");
    const second = run(["push"], env, d);
    expect(second.code).toBe(0);
    expect(second.stdout).toContain("already in sync with the schema");
  });

  // --schema specifies the schema file; migrations directory is placed next to it
  test("--schema places migrations next to the schema file", () => {
    const d = workdir();
    mkdirSync(join(d, "sub"));
    writeFileSync(join(d, "sub", "schema.orm"), V1);
    const env = { DATABASE_URL: "file:./app.db" };
    expect(run(["migrate", "--schema", "sub/schema.orm"], env, d).code).toBe(0);
    expect(existsSync(join(d, "sub", "migrations"))).toBeTrue();
  });

  // Missing values and invalid --from sources error immediately
  test("missing values and invalid sources are rejected", () => {
    const missing = run(["migrate", "--name"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("Missing value for --name");
    const from = run(["diff", "--from", "bogus"]);
    expect(from.code).toBe(1);
    expect(from.stderr).toContain("--from must be");
  });
});
