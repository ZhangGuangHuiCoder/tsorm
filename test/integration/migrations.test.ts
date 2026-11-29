// Versioned migrations: the full flow of migrate / deploy / status / resolve / diff / push.
// Each test uses an isolated sandbox database and a temporary directory.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deploy, diff, migrate, MigrationError, push, resolve, status } from "../../src/migrations/index.js";
import type { CommandOptions } from "../../src/migrations/index.js";
import { sandbox, targets, type Sandbox } from "../helpers/databases.js";
import { providerFor } from "../../src/adapters/registry.js";
import { postgresProvider } from "../../src/adapters/postgres/index.js";
import { createClient } from "../../src/core/client.js";
import { parseSchema } from "../../src/schema/index.js";

/** Initial schema. */
const V1 = `
model User {
  id: int @id @auto
  email: string(191) @unique
  posts: Post[] @via(author)
}
model Post {
  id: int @id @auto
  title: string(200)
  author: User
}
`;

/** Adds a nullable column, a column with default and an index. */
const V2 = `
model User {
  id: int @id @auto
  email: string(191) @unique
  name?: string(100)
  posts: Post[] @via(author)
}
model Post {
  id: int @id @auto
  title: string(200)
  published: boolean = false
  author: User
  @@index(published)
}
`;

/** Removes Post.title from V2; this is data loss when the table has rows. */
const V3 = V2.replace("  title: string(200)\n", "");

async function expectMigrationError(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => {
      return undefined;
    },
    (e) => {
      return e;
    },
  );
  expect(error).toBeInstanceOf(MigrationError);
  expect(error.code).toBe(code);
  return error as MigrationError;
}

/** Migration filenames are second-level timestamps; wait one second before generating successive migrations. */
const nextSecond = () => {
  return Bun.sleep(1100);
};

for (const target of targets) {
  describe(`migrations [${target}]`, () => {
    let box: Sandbox;
    let dir: string;
    let options: CommandOptions;
    const logs: string[] = [];
    const writeSchema = (text: string) => {
      return writeFileSync(join(dir, "schema.orm"), text);
    };
    const migrationFiles = () => {
      return readdirSync(join(dir, "migrations"))
        .filter((f) => {
          return f.endsWith(".sql");
        })
        .sort();
    };

    beforeEach(async () => {
      box = await sandbox(target);
      dir = mkdtempSync(join(tmpdir(), "tsorm-mig-"));
      logs.length = 0;
      options = {
        url: box.url,
        cwd: dir,
        log: (m) => {
          return void logs.push(m);
        },
      };
      writeSchema(V1);
    });
    afterEach(async () => {
      rmSync(dir, { recursive: true, force: true });
      await box.dispose();
    });

    // migrate creates the first migration, applies it and writes the lock file
    test("migrate creates the first migration, applies it and writes the lock file", async () => {
      const result = await migrate({ ...options, name: "init" });
      expect(result.migration).toMatch(/^\d{14}_init$/);
      expect(result.applied).toEqual([result.migration!]);
      expect(migrationFiles()).toEqual([result.migration + ".sql"]);
      const engines: Record<string, string> = {
        postgres: "postgresql",
        mysql: "mysql",
        mariadb: "mysql",
      };
      expect(readFileSync(join(dir, "migrations", "migration_lock.toml"), "utf8")).toContain(engines[target]);
      const st = await status(options);
      expect(st.exitCode).toBe(0);
      expect(st.applied).toEqual([result.migration!]);
      expect(st.pending).toEqual([]);
    });

    // migrate does not create a new file when the schema unchanged
    test('migrate reports "already in sync" when the schema did not change', async () => {
      await migrate(options);
      const again = await migrate(options);
      expect(again.migration).toBeUndefined();
      expect(migrationFiles()).toHaveLength(1);
    });

    // Schema changes produce an incremental migration; after applying, database matches schema
    test("schema changes produce an incremental migration", async () => {
      await migrate({ ...options, name: "init" });
      await nextSecond();
      writeSchema(V2);
      const result = await migrate({ ...options, name: "add name" });
      expect(result.migration).toMatch(/^\d{14}_add_name$/);
      const sql = readFileSync(join(dir, "migrations", result.migration + ".sql"), "utf8");
      expect(sql).toMatch(/name/);
      expect(sql).toMatch(/published/);
      const check = await diff({ ...options, from: "database", to: "schema" });
      expect(check.sql.trim()).toBe("-- This is an empty migration.");
    });

    // createOnly writes the file without applying; deploy applies pending migrations
    test("createOnly writes the file without applying it, and deploy applies pending migrations", async () => {
      const created = await migrate({ ...options, createOnly: true });
      expect(created.applied).toEqual([]);
      const pending = await status(options);
      expect(pending.exitCode).toBe(1);
      expect(pending.pending).toEqual([created.migration!]);
      const deployed = await deploy(options);
      expect(deployed.applied).toEqual([created.migration!]);
      expect((await status(options)).exitCode).toBe(0);
      expect((await deploy(options)).applied).toEqual([]);
    });

    // diff --from empty outputs full DDL without touching the database
    test("diff from empty renders the full DDL without touching the database", async () => {
      const result = await diff({ ...options, from: "empty" });
      expect(result.sql).toMatch(/CREATE TABLE/);
      expect(result.sql).toMatch(/User/);
      expect(result.sql).toMatch(/Post/);
    });

    // diff detects forgotten migrations
    test("diff from migrations detects a forgotten migration", async () => {
      await migrate(options);
      writeSchema(V2);
      const result = await diff(options);
      expect(result.sql.trim()).not.toBe("-- This is an empty migration.");
      expect(result.summary.length).toBeGreaterThan(0);
    });

    // deploy refuses a non-empty database without migration history
    test("deploy refuses a non-empty database without history", async () => {
      await push(options);
      const sql = (await diff({ ...options, from: "empty" })).sql;
      await Bun.write(join(dir, "migrations", "20260101000000_init.sql"), sql);
      await expectMigrationError(deploy(options), "DATABASE_NOT_EMPTY");
    });

    // migrate detects drift and needs confirmation before resetting
    test("migrate detects drift and needs confirmation before resetting", async () => {
      await push(options);
      const error = await expectMigrationError(migrate(options), "NON_INTERACTIVE");
      expect(error.message).toContain("Drift detected");
      const declined = await expectMigrationError(
        migrate({
          ...options,
          prompt: {
            confirm: async () => {
              return false;
            },
          },
        }),
        "ABORTED",
      );
      expect(declined.message.length).toBeGreaterThan(0);
      const accepted = await migrate({
        ...options,
        prompt: {
          confirm: async () => {
            return true;
          },
        },
      });
      expect(accepted.reset).toBeTrue();
      expect((await status(options)).exitCode).toBe(0);
    });

    // A failed migration blocks deploy until resolved with resolve
    test("a failed migration blocks deploy until resolved", async () => {
      await migrate({ ...options, name: "init" });
      await nextSecond();
      writeSchema(V2);
      const broken = await migrate({ ...options, name: "broken", createOnly: true });
      const file = join(dir, "migrations", broken.migration + ".sql");
      writeFileSync(file, "THIS IS NOT SQL;\n");

      await expectMigrationError(deploy(options), "MIGRATION_FAILED");
      expect((await status(options)).failed).toEqual([broken.migration!]);
      await expectMigrationError(deploy(options), "FAILED_MIGRATIONS");

      await resolve({ ...options, rolledBack: broken.migration });
      rmSync(file);
      await nextSecond();
      const fixed = await migrate({ ...options, name: "fixed" });
      expect(fixed.applied).toContain(fixed.migration!);
      expect((await status(options)).exitCode).toBe(0);
    });

    // resolve validates its arguments and migration names
    test("resolve validates its arguments and migration names", async () => {
      await migrate(options);
      await expectMigrationError(resolve(options), "VALIDATION");
      await expectMigrationError(resolve({ ...options, applied: "a", rolledBack: "b" }), "VALIDATION");
      await expectMigrationError(resolve({ ...options, applied: "20000101000000_missing" }), "MIGRATION_NOT_FOUND");
      const [name] = migrationFiles();
      await expectMigrationError(resolve({ ...options, applied: name.replace(".sql", "") }), "MIGRATION_ALREADY_APPLIED");
    });

    // Baseline an existing database with resolve --applied
    test("baselining an existing database with resolve --applied", async () => {
      await push(options);
      const baseline = await diff({ ...options, from: "empty" });
      const fresh = mkdtempSync(join(tmpdir(), "tsorm-mig-"));
      try {
        writeFileSync(join(fresh, "schema.orm"), V1);
        const opts = { ...options, cwd: fresh };
        const migrations = join(fresh, "migrations");
        await Bun.write(join(migrations, "00000000000000_init.sql"), baseline.sql);
        await resolve({ ...opts, applied: "00000000000000_init" });
        expect((await deploy(opts)).applied).toEqual([]);
        expect((await status(opts)).exitCode).toBe(0);
      } finally {
        rmSync(fresh, { recursive: true, force: true });
      }
    });

    // Rejects migration files with invalid names
    test("invalid migration file names are rejected", async () => {
      await migrate(options);
      writeFileSync(join(dir, "migrations", "oops.sql"), "SELECT 1;");
      await expectMigrationError(status(options), "INVALID_MIGRATION_FILE");
    });

    // push syncs the schema directly and refuses data loss without force
    test("push syncs the schema directly and refuses data loss without force", async () => {
      expect((await push(options)).changed).toBeTrue();
      expect((await push(options)).changed).toBeFalse();
      writeSchema(V2);
      expect((await push(options)).changed).toBeTrue();

      // Insert data first so removing a populated column counts as data loss.
      const { parseSchema } = await import("../../src/schema/index.js");
      const db = createClient(parseSchema(V2), { adapter: box.adapter(false) });
      const user = await db.user.create({ data: { email: "keep@x.com" } });
      await db.post.create({ data: { title: "populated", authorId: user.id } });
      await db.$close();

      writeSchema(V3);
      await expectMigrationError(push(options), "DATA_LOSS");
      expect((await push({ ...options, force: true })).changed).toBeTrue();
    });

    // Comments are written to the database and participate in migrations
    test("comments round-trip through migrate", async () => {
      const C1 = `// Note table
model Note {
  id: int @id @auto // Primary key
  title: string // Title
}
`;
      writeSchema(C1);
      await migrate({ ...options, name: "init" });
      expect((await diff({ ...options, from: "database", to: "schema" })).diff.empty).toBeTrue();

      // Modifying comments produces a change
      await nextSecond();
      const C2 = C1.replace("// Title", "// New title").replace("// Note table", "// New note table");
      writeSchema(C2);
      const result = await migrate({ ...options, name: "comments" });
      const sql = readFileSync(join(dir, "migrations", result.migration + ".sql"), "utf8");
      expect(sql).toContain("New title");
      expect(sql).toContain("New note table");
      expect((await diff({ ...options, from: "database", to: "schema" })).diff.empty).toBeTrue();

      // Still consistent after removing comments
      await nextSecond();
      const C3 = C2.replaceAll(/\/\/[^\n]*/g, "");
      writeSchema(C3);
      await migrate({ ...options, name: "drop comments" });
      expect((await diff({ ...options, from: "database", to: "schema" })).diff.empty).toBeTrue();
    });

    /** Execute SQL directly as an "other system" and return query results. */
    const foreign = async (sql: string) => {
      const p = await providerFor(box.url);
      const conn = await p.connect(p.parseDatasource(box.url, dir));
      try {
        return await conn.query(sql);
      } finally {
        await conn.close();
      }
    };
    const foreignTables = async () => {
      const p = await providerFor(box.url);
      const conn = await p.connect(p.parseDatasource(box.url, dir));
      try {
        return Object.keys((await p.introspect(conn)).tables)
          .filter((name) => {
            return name.startsWith("legacy_");
          })
          .sort();
      } finally {
        await conn.close();
      }
    };
    const IGNORED = 'ignore ["legacy_*"]\n';
    const createForeign = async () => {
      await foreign("CREATE TABLE legacy_options (id INT PRIMARY KEY, val VARCHAR(20))");
      await foreign("INSERT INTO legacy_options (id, val) VALUES (1, 'kept')");
    };

    // Without ignore, tables from other systems count as drift
    test("tables from other systems count as drift without ignore", async () => {
      await migrate(options);
      await createForeign();
      await expectMigrationError(migrate(options), "NON_INTERACTIVE");
    });

    // Ignored tables are invisible to drift detection, diff and push, and are not deleted
    test("ignored tables are invisible to migrate, diff and push", async () => {
      writeSchema(IGNORED + V1);
      await migrate(options);
      await createForeign();
      await nextSecond();
      writeSchema(IGNORED + V2);
      const result = await migrate(options);
      expect(result.reset).toBeFalse();
      expect(result.migration).toBeDefined();
      expect(readFileSync(join(dir, "migrations", result.migration + ".sql"), "utf8")).not.toContain("legacy_");
      expect((await diff({ ...options, from: "database", to: "schema" })).diff.empty).toBeTrue();
      expect((await diff({ ...options, from: "migrations", to: "database" })).diff.empty).toBeTrue();
      expect((await push(options)).changed).toBeFalse();
      expect(await foreignTables()).toEqual(["legacy_options"]);
    });

    // migrate --reset and push --reset only clear tables of this system
    test("resets keep ignored tables and their data", async () => {
      writeSchema(IGNORED + V1);
      await migrate(options);
      await createForeign();
      const result = await migrate({ ...options, reset: true, force: true });
      expect(result.reset).toBeTrue();
      expect(await foreignTables()).toEqual(["legacy_options"]);
      await push({ ...options, reset: true });
      expect(await foreignTables()).toEqual(["legacy_options"]);
      const rows = await foreign("SELECT val FROM legacy_options");
      expect(
        rows.map((r) => {
          return r.val;
        }),
      ).toEqual(["kept"]);
      expect((await diff({ ...options, from: "database", to: "schema" })).diff.empty).toBeTrue();
    });

    // deploy treats a database holding only ignored tables as empty; without ignore, baselining is still required first
    test("deploy treats a database holding only ignored tables as empty", async () => {
      writeSchema(IGNORED + V1);
      await migrate({ ...options, createOnly: true });
      const fresh = await sandbox(target);
      try {
        const p = await providerFor(fresh.url);
        const { conn } = await p.connectOrCreate(p.parseDatasource(fresh.url, dir));
        try {
          await conn.query("CREATE TABLE legacy_users (id INT PRIMARY KEY)");
        } finally {
          await conn.close();
        }
        writeSchema(V1);
        await expectMigrationError(deploy({ ...options, url: fresh.url }), "DATABASE_NOT_EMPTY");
        writeSchema(IGNORED + V1);
        expect((await deploy({ ...options, url: fresh.url })).applied).toHaveLength(1);
      } finally {
        await fresh.dispose();
      }
    });

    // Two apps with different prefixes share one database: their tables and migration histories do not interfere
    test("two prefixed schemas share one database", async () => {
      const app = (prefix: string, other: string) => {
        return `prefix "${prefix}"\nignore ["${other}*"]\nmodel User {\n  id: int @id @auto\n  email: string(191) @unique\n  tags: Tag[]\n}\nmodel Tag {\n  id: int @id @auto\n  name: string(50)\n  users: User[] @via(tags)\n}\n`;
      };
      const other = mkdtempSync(join(tmpdir(), "tsorm-mig-"));
      try {
        writeSchema(app("a_", "b_"));
        writeFileSync(join(other, "schema.orm"), app("b_", "a_"));
        const b = { ...options, cwd: other };
        await migrate(options);
        await migrate(b);
        const p = await providerFor(box.url);
        const conn = await p.connect(p.parseDatasource(box.url, dir));
        let names: string[];
        try {
          names = Object.keys((await p.introspect(conn)).tables).sort();
        } finally {
          await conn.close();
        }
        expect(names).toEqual(["a_Tag", "a_User", "a__User_tags", "a__tsorm_migrations", "b_Tag", "b_User", "b__User_tags", "b__tsorm_migrations"]);
        expect((await migrate(options)).migration).toBeUndefined();
        expect((await status(options)).applied).toHaveLength(1);
        expect((await status(b)).applied).toHaveLength(1);

        const db: any = createClient(parseSchema(app("a_", "b_")), { adapter: box.adapter(false) });
        try {
          await db.user.create({ data: { email: "x@a.com", tags: { create: [{ name: "ts" }] } } });
          const users = await db.user.findMany({ include: { tags: true } });
          expect(
            users.map((u: any) => {
              return [
                u.email,
                u.tags.map((t: any) => {
                  return t.name;
                }),
              ];
            }),
          ).toEqual([["x@a.com", ["ts"]]]);
        } finally {
          await db.$close();
        }

        await migrate({ ...options, reset: true, force: true });
        const rows = await foreign(`SELECT COUNT(*) AS n FROM ${p.quote("a_User")}`);
        expect(Number(rows[0].n)).toBe(0);
        expect((await status(b)).exitCode).toBe(0);
        expect((await migrate(b)).reset).toBeFalse();
      } finally {
        rmSync(other, { recursive: true, force: true });
      }
    });

    // The lock file pins the database type; switching raises PROVIDER_MISMATCH
    test("the lock file pins the provider", async () => {
      await migrate(options);
      const lock = join(dir, "migrations", "migration_lock.toml");
      const other = target === "postgres" ? "mysql" : "postgresql";
      writeFileSync(lock, readFileSync(lock, "utf8").replace(/provider = ".*"/, `provider = "${other}"`));
      await expectMigrationError(status(options), "PROVIDER_MISMATCH");
    });

    // migrate closes the main connection when scratch creation fails
    test("migrate and push close the main connection when scratch creation fails", async () => {
      const scratchDir = mkdtempSync(join(tmpdir(), "tsorm-cleanup-"));
      const provider = await providerFor(box.url);
      const originalScratch = provider.createScratch;
      const originalConnect = provider.connectOrCreate;
      let closed = 0;
      provider.connectOrCreate = async (ds) => {
        const result = await originalConnect(ds);
        const close = result.conn.close.bind(result.conn);
        result.conn.close = async () => {
          closed++;
          await close();
        };
        return result;
      };
      provider.createScratch = async () => {
        throw new Error("scratch creation failed");
      };
      try {
        writeFileSync(join(scratchDir, "schema.orm"), "model Item {\n id: int @id @auto\n}");
        await expect(migrate({ cwd: scratchDir, url: box.url })).rejects.toThrow("scratch creation failed");
        expect(closed).toBe(1);
      } finally {
        provider.createScratch = originalScratch;
        provider.connectOrCreate = originalConnect;
        rmSync(scratchDir, { recursive: true, force: true });
      }
    });
  });
}

describe("migration options", () => {
  // The shadow database URL must differ from the main database URL
  test("the shadow url must differ from the database url", async () => {
    await expectMigrationError(status({ url: "mysql://u:p@localhost/x", shadowDatabaseUrl: "mysql://u:p@localhost/x" }), "INVALID_URL");
  });

  // Equivalent target and shadow URLs are rejected even across host aliases
  test.each([
    ["mysql://u:p@localhost/app", "mysql://other:secret@localhost:3306/app?connectTimeout=1000"],
    ["postgresql://u:p@localhost/app", "postgresql://other:secret@localhost:5432/app?schema=public"],
    ["mysql://u:p@localhost/app", "mysql://u:p@127.0.0.1/app"],
    ["postgresql://u:p@localhost/app", "postgresql://u:p@127.0.0.1/app"],
  ])("rejects equivalent target and shadow URLs: %s", async (url, shadowUrl) => {
    const provider = await providerFor(url);
    await expect(provider.createScratch(provider.parseDatasource(url, "."), provider.parseDatasource(shadowUrl, "."))).rejects.toMatchObject({ code: "INVALID_URL" });
  });

  // Reports an error when the schema file is missing
  test("a missing schema file is reported", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tsorm-mig-"));
    try {
      await expectMigrationError(diff({ cwd: dir, from: "empty", url: "mysql://u:p@localhost/app" }), "SCHEMA_NOT_FOUND");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const namespace of ["", "pg_catalog", "information_schema", "a".repeat(64), "中".repeat(22), "bad\0name"]) {
    test(`migration rejects invalid PostgreSQL namespace ${JSON.stringify(namespace)}`, () => {
      expect(() => {
        return postgresProvider.parseDatasource("postgresql://localhost/app?schema=" + encodeURIComponent(namespace), ".");
      }).toThrow();
    });
  }
});
