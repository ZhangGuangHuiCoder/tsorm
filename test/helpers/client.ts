import { afterAll, beforeAll, beforeEach, describe, expect } from "bun:test";
import { createClient as createFixtureClient, schema } from "../fixtures/client.js";
import type { Models } from "../fixtures/client.js";
import { createClient as createORMClient, type ClientOptions } from "../../src/core/client.js";
import { OrmError, type Client, type ClientEvent, type WithRecords } from "../../src/index.js";
import type { Adapter } from "../../src/core/adapter.js";
import { sandbox, targets, type Sandbox, type Target } from "./databases.js";

/**
 * Type-level only: the value without its function members, recursively. Row objects carry their
 * methods on the prototype, so runtime equality never sees them — this strips them from the type
 * so whole-row `toEqual` literals stay assignable. Runtime pass-through, no copying.
 */
export type Plain<T> = T extends (infer U)[] ? Plain<U>[] : T extends Date | Uint8Array ? T : T extends object ? { [K in keyof T as T[K] extends (...args: any[]) => any ? never : K]: Plain<T[K]> } : T;
export const plain = <T>(value: T): Plain<T> => {
  return value as Plain<T>;
};

/** Test client type: virtual fields and global omit are both disabled. */
export type Db = ReturnType<typeof createFixtureClient>;

/** Test-only: inject an adapter that already has tables; the public entry only accepts a connection URL. */
export function createClient<const R extends boolean = true>(options: Omit<ClientOptions, "records"> & { records?: R }): Client<WithRecords<Models, R>> {
  return createORMClient<Models, R>(schema, options);
}

/** Clear all tables, child tables before parent tables, so every test case starts from an empty state. All bulk writes go through `$clear`. */
export async function resetData(db: Db): Promise<void> {
  await db.$clear("note", { force: true });
  await db.$clear("attachment", { force: true });
  await db.$clear("comment", { force: true });
  await db.$clear("post", { force: true });
  await db.$clear("profile", { force: true });
  await db.$clear("user", { force: true });
  await db.$clear("tag", { force: true });
  await db.category.updateMany({ where: { id: { gt: 0 } }, data: { parentId: null } });
  await db.$clear("category", { force: true });
  await db.$clear("membership", { force: true });
  await db.$clear("product", { force: true });
  await db.$clear("slot", { force: true });
  await db.$clear("entry", { force: true });
  await db.$clear("account", { force: true });
  await db.$clear("restrictChild", { force: true });
  await db.$clear("restrictParent", { force: true });
  await db.$clear("noActionChild", { force: true });
  await db.$clear("noActionParent", { force: true });
  await db.$clear("keyedChild", { force: true });
  await db.$clear("keyedParent", { force: true });
}

export interface Context {
  target: Target;
  db: Db;
  /** Uninitialized adapter pointing at the same sandbox, for creating additional clients. */
  adapter(): Adapter;
  /** All client events recorded since the current test case started. */
  events: ClientEvent[];
  /** SQL text of every `query` event since the current test case started. */
  queries(): string[];
}

/**
 * Run `body` once for each available database. All databases share a single sandbox and client
 * within the file, and all tables are cleared before each test case.
 */
export function eachDatabase(title: string, body: (ctx: Context) => void): void {
  for (const target of targets) {
    describe(`${title} [${target}]`, () => {
      let box: Sandbox;
      const ctx = {
        target,
        events: [] as ClientEvent[],
        adapter: () => {
          return box.adapter(false);
        },
      } as Context;
      ctx.queries = () => {
        return ctx.events.flatMap((e) => {
          return e.type === "query" ? [e.sql] : [];
        });
      };
      beforeAll(async () => {
        box = await sandbox(target);
        ctx.db = createClient({
          adapter: box.adapter(),
          logger: (event) => {
            ctx.events.push(event);
          },
        });
        // Client connections are lazy: run an empty transaction once so the adapter finishes creating tables.
        await ctx.db.$transaction(async () => {});
      });
      afterAll(async () => {
        await ctx.db?.$close();
        await box?.dispose();
      });
      beforeEach(async () => {
        await resetData(ctx.db);
        ctx.events.length = 0;
      });
      body(ctx);
    });
  }
}

/** Assert that `promise` rejects with an `OrmError` carrying the specified `code`, and return that error. */
export async function expectOrmError(promise: Promise<unknown>, code: string): Promise<OrmError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(OrmError);
    expect((error as OrmError).code).toBe(code);
    return error as OrmError;
  }
  throw new Error(`Expected OrmError ${code}, but the promise resolved`);
}

/** Create a user with a unique email. */
export function makeUser(db: Db, data: { email?: string; name?: string | null; age?: number | null } = {}) {
  return db.user.create({
    data: {
      email: data.email ?? `user-${crypto.randomUUID()}@example.com`,
      name: data.name,
      age: data.age,
    },
  });
}
