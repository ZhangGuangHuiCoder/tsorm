import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import mariadb from "mariadb";
import pg from "pg";
import { providerFor } from "../../src/adapters/registry.js";
import { modified } from "../../src/migrations/history.js";
import { isTypeWidening } from "../../src/migrations/diff.js";

// Stub external I/O to verify ORM-owned cleanup after migration failures.
describe("migration provider lifecycle", () => {
  test.each(["clear", "close"])("MySQL scratch cleanup after %s failure", async (failure) => {
    const original = mariadb.createConnection;
    let tempClosed = 0;
    let dropped = 0;
    mariadb.createConnection = (async (options: any) => {
      const temporary = String(options.database ?? "").startsWith("tsorm_shadow_db_");
      return {
        async query(sql: string) {
          if (sql.startsWith("DROP DATABASE")) {
            dropped++;
          }
          if (temporary && sql.startsWith("SELECT TABLE_NAME") && failure === "clear") {
            throw new Error("clear failed");
          }
          return [];
        },
        async end() {
          if (temporary) {
            tempClosed++;
            if (failure === "close") {
              throw new Error("close failed");
            }
          }
        },
      };
    }) as typeof mariadb.createConnection;
    try {
      const provider = await providerFor("mysql://u:p@host/app");
      const scratch = await provider.createScratch(provider.parseDatasource("mysql://u:p@host/app", "."));
      if (failure === "clear") {
        await expect(scratch.open()).rejects.toThrow("clear failed");
        await scratch.dispose();
      } else {
        await scratch.open();
        await expect(scratch.dispose()).rejects.toThrow("close failed");
      }
      expect(tempClosed).toBe(1);
      expect(dropped).toBe(1);
    } finally {
      mariadb.createConnection = original;
    }
  });

  test.each(["clear", "close"])("PostgreSQL scratch cleanup after %s failure", async (failure) => {
    const original = pg.Client;
    let tempClosed = 0;
    let dropped = 0;
    pg.Client = class {
      temporary: boolean;
      constructor(options: any) {
        this.temporary = new URL(options.connectionString).pathname.startsWith("/tsorm_shadow_db_");
      }
      on() {}
      async connect() {}
      async query(sql: string) {
        if (sql.startsWith("SELECT current_setting")) {
          return { rows: [{ v: "140000" }] };
        }
        if (sql.startsWith("DROP DATABASE")) {
          dropped++;
        }
        if (this.temporary && sql.startsWith("DROP SCHEMA") && failure === "clear") {
          throw new Error("clear failed");
        }
        return { rows: [] };
      }
      async end() {
        if (this.temporary) {
          tempClosed++;
          if (failure === "close") {
            throw new Error("close failed");
          }
        }
      }
    } as unknown as typeof pg.Client;
    try {
      const provider = await providerFor("postgresql://u:p@host/app");
      const scratch = await provider.createScratch(provider.parseDatasource("postgresql://u:p@host/app", "."));
      if (failure === "clear") {
        await expect(scratch.open()).rejects.toThrow("clear failed");
        await scratch.dispose();
      } else {
        await scratch.open();
        await expect(scratch.dispose()).rejects.toThrow("close failed");
      }
      expect(tempClosed).toBe(1);
      expect(dropped).toBe(1);
    } finally {
      pg.Client = original;
    }
  });

  test("PostgreSQL closes the connection when namespace inspection fails", async () => {
    const original = pg.Client;
    let targetClosed = 0;
    pg.Client = class {
      target: boolean;
      constructor(options: any) {
        this.target = new URL(options.connectionString).pathname === "/app";
      }
      on() {}
      async connect() {}
      async query(sql: string) {
        if (sql.startsWith("SELECT current_setting")) {
          return { rows: [{ v: "140000" }] };
        }
        if (sql.startsWith("SELECT 1 FROM pg_database")) {
          return { rows: [{ exists: 1 }] };
        }
        if (this.target && sql.startsWith("SELECT 1 FROM pg_namespace")) {
          throw new Error("namespace failed");
        }
        return { rows: [] };
      }
      async end() {
        if (this.target) {
          targetClosed++;
        }
      }
    } as unknown as typeof pg.Client;
    try {
      const provider = await providerFor("postgresql://u:p@host/app");
      await expect(provider.connectOrCreate(provider.parseDatasource("postgresql://u:p@host/app", "."))).rejects.toThrow("namespace failed");
      expect(targetClosed).toBe(1);
    } finally {
      pg.Client = original;
    }
  });

  test("migration checksums accept LF and legacy CRLF in either direction", () => {
    for (const [stored, local] of [
      ["SELECT 1;\r\nSELECT 2;\r\n", "SELECT 1;\nSELECT 2;\n"],
      ["SELECT 1;\n", "SELECT 1;\r\n"],
    ]) {
      const hash = (s: string) => {
        return createHash("sha256").update(s).digest("hex");
      };
      expect(modified({ checksum: hash(stored) } as any, { sql: local } as any)).toBe(false);
      expect(modified({ checksum: hash(stored) } as any, { sql: local + "SELECT 3;" } as any)).toBe(true);
    }
  });

  test("unsigned integer widening only accepts targets covering the full source range", () => {
    expect(isTypeWidening("int unsigned", "bigint unsigned")).toBe(true);
    expect(isTypeWidening("int unsigned", "bigint")).toBe(true);
    expect(isTypeWidening("smallint unsigned", "int unsigned")).toBe(true);
    expect(isTypeWidening("int(10) unsigned", "int(11) unsigned")).toBe(true);
    expect(isTypeWidening("int unsigned", "bigint unsigned zerofill")).toBe(true);
    expect(isTypeWidening("bigint unsigned", "bigint unsigned")).toBe(true);
    expect(isTypeWidening("int", "int unsigned")).toBe(false);
    expect(isTypeWidening("int unsigned", "int")).toBe(false);
    expect(isTypeWidening("int", "bigint unsigned")).toBe(false);
    expect(isTypeWidening("bigint unsigned", "bigint")).toBe(false);
    expect(isTypeWidening("decimal(18,2)", "decimal")).toBe(false);
    expect(isTypeWidening("decimal", "decimal(18,2)")).toBe(false);
    expect(isTypeWidening("decimal(5,2)", "decimal(10,2)")).toBe(true);
    expect(isTypeWidening("float", "double unsigned")).toBe(false);
    expect(isTypeWidening("float unsigned", "double")).toBe(true);
  });

  test("MySQL introspection preserves unsigned and zerofill modifiers in column types", async () => {
    const original = mariadb.createConnection;
    const createTable = [
      "CREATE TABLE `T` (",
      "  `id` int(11) unsigned NOT NULL AUTO_INCREMENT,",
      "  `total` bigint(20) unsigned zerofill DEFAULT NULL,",
      "  `amount` decimal(10,2) unsigned DEFAULT NULL,",
      "  `mood` enum('a)b','it''s') DEFAULT NULL,",
      "  `name` varchar(255) NOT NULL,",
      "  PRIMARY KEY (`id`)",
      ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin",
    ].join("\n");
    mariadb.createConnection = (async () => ({
      async query(sql: string) {
        if (sql.startsWith("SET SESSION")) {
          return [];
        }
        if (sql.startsWith("SELECT TABLE_NAME")) {
          return [{ name: "T" }];
        }
        if (sql.startsWith("SHOW CREATE TABLE")) {
          return [{ "Create Table": createTable }];
        }
        return [];
      },
      async end() {},
    })) as unknown as typeof mariadb.createConnection;
    try {
      const provider = await providerFor("mysql://u:p@host/app");
      const conn = await provider.connect(provider.parseDatasource("mysql://u:p@host/app", "."));
      try {
        const table = (await provider.introspect(conn)).tables.T;
        expect(table.columns.map((c) => c.type)).toEqual(["int(11) unsigned", "bigint(20) unsigned zerofill", "decimal(10,2) unsigned", "enum('a)b','it''s')", "varchar(255)"]);
      } finally {
        await conn.close();
      }
    } finally {
      mariadb.createConnection = original;
    }
  });
});
