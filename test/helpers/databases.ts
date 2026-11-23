import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mariadb, { type PoolConfig as MariaPoolConfig } from "mariadb";
import pg from "pg";
import { mysql, mysqlSchemaSQL } from "../../src/adapters/mysql/index.js";
import { postgres, postgresSchemaSQL } from "../../src/adapters/postgres/index.js";
import { sqlite, sqliteSchemaSQL } from "../../src/adapters/sqlite/index.js";
import { parseSchema, type Schema } from "../../src/schema/index.js";
import type { Adapter } from "../../src/index.js";

/**
 * Databases to run in integration tests.
 *
 * SQLite always runs; server databases come from `examples/compose.yaml` and are automatically
 * included when reachable. Use `TEST_DATABASES=sqlite,postgres` to specify explicitly; a database
 * listed explicitly but unreachable causes the test run to fail instead of being silently skipped.
 */
export type Target = "sqlite" | "postgres" | "mysql" | "mariadb";

const env = process.env;

let fixture: Schema | undefined;
const fixtureSchema = (): Schema => {
  return (fixture ??= parseSchema(readFileSync("test/fixtures/schema.orm", "utf8")));
};

/** Adapter that creates tables from the schema after connecting (adapters themselves do not provide DDL; tests set up their own). */
export function initialized(adapter: Adapter, schema: Schema = fixtureSchema()): Adapter {
  const ddl = { sqlite: sqliteSchemaSQL, postgres: postgresSchemaSQL, mysql: mysqlSchemaSQL }[adapter.name as "sqlite"];
  return {
    name: adapter.name,
    dialect: adapter.dialect,
    capabilities: adapter.capabilities,
    translate: adapter.translate,
    connect: async () => {
      const runtime = await adapter.connect();
      try {
        const session = await runtime.acquire();
        try {
          for (const text of ddl(schema)) {
            await session.execute({ text, values: [] });
          }
        } finally {
          await session.release();
        }
      } catch (error) {
        await runtime.close();
        throw error;
      }
      return runtime;
    },
  };
}

const pgConfig = (database = env.PGDATABASE ?? "test_database"): pg.PoolConfig => {
  return {
    host: env.PGHOST ?? "127.0.0.1",
    port: Number(env.PGPORT ?? 5433),
    user: env.PGUSER ?? "postgres",
    password: env.PGPASSWORD ?? "test_password",
    database,
    connectionTimeoutMillis: 2000,
    max: 5,
  };
};

const mysqlConfig = (target: "mysql" | "mariadb", database?: string): MariaPoolConfig => {
  return {
    host: env.MYSQL_HOST ?? "127.0.0.1",
    port: Number(target === "mysql" ? (env.MYSQL_PORT ?? 3307) : (env.MARIADB_PORT ?? 3308)),
    user: env.MYSQL_USER ?? "root",
    password: env.MYSQL_PASSWORD ?? "test_password",
    database,
    allowPublicKeyRetrieval: true,
    connectTimeout: 2000,
    connectionLimit: 5,
  };
};

/** Attempt a single connection to determine whether a database is reachable. */
async function reachable(target: Target): Promise<boolean> {
  try {
    if (target === "postgres") {
      const client = new pg.Client(pgConfig());
      await client.connect();
      await client.end();
    } else if (target !== "sqlite") {
      const conn = await mariadb.createConnection(mysqlConfig(target));
      await conn.end();
    }
    return true;
  } catch {
    return false;
  }
}

/** Validate explicit targets before any server probing or sandbox creation. */
export function parseTargets(value: string | undefined): Target[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  const selected = value
    .split(",")
    .map((item) => {
      return item.trim();
    })
    .filter(Boolean);
  const allowed: Target[] = ["sqlite", "postgres", "mysql", "mariadb"];
  if (
    !selected.length ||
    selected.some((item) => {
      return !allowed.includes(item as Target);
    })
  ) {
    throw new Error("TEST_DATABASES must list sqlite, postgres, mysql or mariadb");
  }
  return [...new Set(selected)] as Target[];
}

/** Decide which databases to run this time from env vars or connectivity probing. */
async function detect(): Promise<Target[]> {
  const requested = parseTargets(env.TEST_DATABASES);
  if (requested) {
    for (const target of requested) {
      if (!(await reachable(target))) {
        throw new Error(`TEST_DATABASES lists ${target}, but it is unreachable`);
      }
    }
    return requested;
  }
  const servers: Target[] = ["postgres", "mysql", "mariadb"];
  const found = await Promise.all(servers.map(reachable));
  return [
    "sqlite",
    ...servers.filter((_, i) => {
      return found[i];
    }),
  ];
}

export const targets: Target[] = await detect();

/** Random sandbox name, so parallel runs and leftover data do not interfere with each other. */
const uniqueName = () => {
  return "tsorm_t_" + randomBytes(6).toString("hex");
};

/** Isolated empty database for a single test file (a separate schema under PostgreSQL). */
export interface Sandbox {
  target: Target;
  /** Create an adapter pointing at the sandbox; pass a `Schema` to build tables from it; pass true (default) to build from the fixture schema; pass `false` to skip DDL. */
  adapter(initialize?: boolean | Schema): Adapter;
  /** Migration-tool URL pointing at the same sandbox. */
  url: string;
  dispose(): Promise<void>;
}

/** Create a sandbox: SQLite uses a temp file, PostgreSQL creates a schema, MySQL / MariaDB creates a database. */
export async function sandbox(target: Target): Promise<Sandbox> {
  const name = uniqueName();
  if (target === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "tsorm-test-"));
    const filename = join(dir, name + ".db");
    return {
      target,
      adapter: (initialize: boolean | Schema = true) => {
        const adapter = sqlite({ connection: "file:" + filename });
        return initialize === false ? adapter : initialized(adapter, initialize === true ? undefined : initialize);
      },
      url: "file:" + filename,
      dispose: async () => {
        return rmSync(dir, { recursive: true, force: true });
      },
    };
  }
  if (target === "postgres") {
    const admin = new pg.Client(pgConfig());
    await admin.connect();
    await admin.query(`CREATE SCHEMA "${name}"`);
    await admin.end();
    const c = pgConfig();
    return {
      target,
      adapter: (initialize: boolean | Schema = true) => {
        const adapter = postgres({
          connection: `postgresql://${encodeURIComponent(String(c.user))}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${c.database}?schema=${name}`,
        });
        return initialize === false ? adapter : initialized(adapter, initialize === true ? undefined : initialize);
      },
      url: `postgresql://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}?schema=${name}`,
      dispose: async () => {
        const client = new pg.Client(pgConfig());
        await client.connect();
        await client.query(`DROP SCHEMA IF EXISTS "${name}" CASCADE`);
        await client.end();
      },
    };
  }
  const admin = await mariadb.createConnection(mysqlConfig(target));
  await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  await admin.end();
  const c = mysqlConfig(target);
  return {
    target,
    adapter: (initialize: boolean | Schema = true) => {
      const adapter = mysql({
        connection: `mysql://${encodeURIComponent(String(c.user))}:${encodeURIComponent(String(c.password))}@${c.host}:${c.port}/${name}?allowPublicKeyRetrieval=true`,
      });
      return initialize === false ? adapter : initialized(adapter, initialize === true ? undefined : initialize);
    },
    url: `mysql://${c.user}:${c.password}@${c.host}:${c.port}/${name}?allowPublicKeyRetrieval=true`,
    dispose: async () => {
      const conn = await mariadb.createConnection(mysqlConfig(target));
      await conn.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await conn.end();
    },
  };
}
