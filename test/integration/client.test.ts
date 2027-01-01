// Client: capabilities, event logging, batched relation loading, timezones, virtual fields, global omit and lifecycle.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { OrmError, type ClientEvent } from "../../src/index.js";
import { sandbox, targets, type Sandbox } from "../helpers/databases.js";
import { createClient, eachDatabase, expectOrmError, makeUser, plain } from "../helpers/client.js";

eachDatabase("client basics", (ctx) => {
  // $capabilities describes the current adapter's capabilities
  test("$capabilities describes the adapter", () => {
    const caps = ctx.db.$capabilities;
    expect(caps.isolationLevels).toContain("serializable");
    expect(typeof caps.returning).toBe("boolean");
    expect(caps.returning).toBe(!(ctx.target === "mysql" || ctx.target === "mariadb"));
  });

  // Logger receives query and transaction events
  test("logger receives query and transaction events", async () => {
    await makeUser(ctx.db);
    await ctx.db.user.findMany({ where: { name: "nobody" } });
    const queries = ctx.events.filter((e) => {
      return e.type === "query";
    });
    expect(queries.length).toBeGreaterThanOrEqual(2);
    for (const event of queries) {
      expect(event.status).toBe("success");
      expect(event.durationMs).toBeGreaterThanOrEqual(0);
      expect(event.database).toBeString();
    }
    expect(
      ctx.queries().some((sql) => {
        return sql.startsWith("SELECT");
      }),
    ).toBeTrue();
    expect(
      ctx.events.some((e) => {
        return e.type === "transaction" && e.action === "commit";
      }),
    ).toBeTrue();
  });

  // Failed query events carry the mapped error
  test("logger receives failed queries with the mapped error", async () => {
    await makeUser(ctx.db, { email: "dup@x.com" });
    ctx.events.length = 0;
    await makeUser(ctx.db, { email: "dup@x.com" }).catch(() => {});
    const failed = ctx.events.find((e) => {
      return e.type === "query" && e.status === "error";
    });
    expect(failed).toBeDefined();
    expect((failed as any).error).toBeInstanceOf(OrmError);
    expect(
      ctx.events.some((e) => {
        return e.type === "transaction" && e.action === "rollback";
      }),
    ).toBeTrue();
  });

  // datetime writes only accept Date; both read and write sides use Date
  test("datetime writes require Date objects", async () => {
    const user = await makeUser(ctx.db);
    const post = await ctx.db.post.create({
      data: { title: "tz", authorId: user.id, createdAt: new Date("2026-11-02T07:30:00Z") },
    });
    expect(post.createdAt).toEqual(new Date("2026-11-02T07:30:00Z"));
    const local = await ctx.db.post.create({
      data: { title: "local", authorId: user.id, createdAt: new Date(2026, 1, 28, 23, 59, 59, 500) },
    });
    expect(local.createdAt).toEqual(new Date(2026, 1, 28, 23, 59, 59, 500));
    const found = await ctx.db.post.findMany({
      where: { createdAt: { gte: new Date("2026-11-02T07:00:00Z"), lt: new Date(2026, 10, 3) } },
    });
    expect(
      found.map((p) => {
        return p.title;
      }),
    ).toEqual(["tz"]);
  });
});

for (const target of targets) {
  describe(`client options [${target}]`, () => {
    let box: Sandbox;
    const clients: { $close(): Promise<void> }[] = [];
    const open = async (options: Record<string, unknown> = {}, initialize = true) => {
      const db = createClient({ adapter: box.adapter(initialize), ...options } as any);
      clients.push(db);
      return db;
    };

    beforeAll(async () => {
      box = await sandbox(target);
      const db = await open();
      // The client connection is lazy; run an empty transaction first so the adapter finishes creating tables.
      await db.$transaction(async () => {});
    });
    afterAll(async () => {
      for (const db of clients) {
        await db.$close().catch(() => {});
      }
      await box.dispose();
    });

    // Virtual fields are computed from declared dependencies
    test("virtual fields are computed from declared dependencies", async () => {
      const base = createClient({ adapter: box.adapter(false) });
      const db = base.$extend({
        virtuals: {
          user: {
            label: {
              needs: { name: true, email: true },
              compute: (u) => {
                return u.name ?? u.email;
              },
            },
          },
        },
      });
      clients.push(base, db);
      await db.$clear("user", { force: true });
      await db.user.create({ data: { email: "v@x.com" } });
      await db.user.create({ data: { email: "w@x.com", name: "Named" } });
      const rows = await db.user.findMany({ orderBy: { email: "asc" } });
      expect(
        rows.map((r) => {
          return r.label;
        }),
      ).toEqual(["v@x.com", "Named"]);
      const selected = await db.user.findMany({
        select: { label: true },
        orderBy: { email: "asc" },
      });
      expect(plain(selected)).toEqual([{ label: "v@x.com" }, { label: "Named" }]);
      const omitted = await db.user.findFirstOrThrow({ omit: { label: true } });
      expect(omitted).not.toHaveProperty("label");
      await db.$clear("user", { force: true });
    });

    // Virtual fields reject unknown dependencies and async compute
    test("virtual fields reject unknown dependencies and async compute", async () => {
      // $extend validation throws synchronously, unlike createClient's async rejection.
      const base = createClient({ adapter: box.adapter(false) });
      clients.push(base);
      expect(() => {
        return base.$extend({
          virtuals: {
            user: {
              bad: {
                needs: { nope: true } as any,
                compute: () => {
                  return 1;
                },
              },
            },
          },
        });
      }).toThrow();
      const db = base.$extend({
        virtuals: {
          user: {
            later: {
              needs: { email: true },
              compute: async () => {
                return 1;
              },
            },
          },
        },
      });
      clients.push(db);
      // create returns the full record, so virtual fields are computed immediately and rejected here.
      await expectOrmError(db.user.create({ data: { email: "async@x.com" } }), "VALIDATION");
      // If projection fails, the insert also rolls back.
      expect(await db.user.count()).toBe(0);
    });

    // $extend extends the client: layered virtuals and omit, original unchanged, transactions and connection shared
    test("$extend extends a client with layered virtuals and omit", async () => {
      const base = createClient({ adapter: box.adapter(false) });
      clients.push(base);
      await base.$clear("user", { force: true });
      await base.user.create({ data: { email: "ext@x.com" } });
      const extended = base.$extend({
        virtuals: {
          user: {
            label: {
              needs: { name: true, email: true },
              compute: (u) => {
                return u.name ?? u.email;
              },
            },
          },
        },
        omit: { user: { age: true } },
      });
      const rows = await extended.user.findMany();
      expect(rows[0].label).toBe("ext@x.com");
      expect(rows[0]).not.toHaveProperty("age");
      const plain = await base.user.findMany();
      expect(plain[0]).not.toHaveProperty("label");
      expect(plain[0].age).toBeNull();
      // Extending on top of an extension layers virtual fields (both layers are usable)
      const twice = extended.$extend({
        virtuals: {
          user: {
            domain: {
              needs: { email: true },
              compute: (u) => {
                return String(u.email).split("@")[1];
              },
            },
          },
        },
      });
      const layered = (await twice.user.findMany({ select: { label: true, domain: true } }))[0];
      expect(layered.label).toBe("ext@x.com");
      expect(layered.domain).toBe("x.com");
      // Extended clients share transaction context: writes inside a transaction disappear on rollback
      await expect(
        base.$transaction(async () => {
          await extended.user.create({ data: { email: "in-tx@x.com" } });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(await extended.user.findMany({ where: { email: "in-tx@x.com" } })).toEqual([]);
    });

    // Successive $extend omit layers rather than replaces: later extensions keep fields from earlier ones
    test("$extend layers omit entries across extensions", async () => {
      const base = createClient({ adapter: box.adapter(false) });
      clients.push(base);
      await base.$clear("user", { force: true });
      await base.user.create({ data: { email: "layer@x.com", name: "L", age: 3 } });
      const first = base.$extend({ omit: { user: { email: true } } });
      const second = first.$extend({ omit: { user: { age: true } } });
      clients.push(first, second);
      const row = await second.user.findFirstOrThrow();
      expect(row).not.toHaveProperty("email");
      expect(row).not.toHaveProperty("age");
      expect(row.name).toBe("L");
      // When the same field appears again, the last occurrence wins
      const third = second.$extend({ omit: { user: { email: false } } });
      clients.push(third);
      expect((await third.user.findFirstOrThrow()).email).toBe("layer@x.com");
    });

    // $extend clients share connection lifecycle: any $close closes all
    test("$extend clients share the connection lifecycle", async () => {
      const base = createClient({ adapter: box.adapter(false) });
      const extended = base.$extend({});
      clients.push(base, extended);
      await extended.$close();
      await expect(base.user.findMany()).rejects.toThrow();
      await expect(extended.user.findMany()).rejects.toThrow();
    });

    // Global omit hides fields by default; queries can fetch them back explicitly
    test("global omit hides fields unless a query asks for them", async () => {
      const db = createClient({ adapter: box.adapter(false) }).$extend({
        omit: { user: { email: true } },
      });
      clients.push(db);
      const user = await db.user.create({ data: { email: "hidden@x.com", name: "H" } });
      expect(user).not.toHaveProperty("email");
      const found = await db.user.findUniqueOrThrow({ where: { email: "hidden@x.com" } });
      expect(found).not.toHaveProperty("email");
      const back = await db.user.findUniqueOrThrow({
        where: { id: user.id },
        omit: { email: false },
      });
      expect(back.email).toBe("hidden@x.com");
      const selected = await db.user.findUniqueOrThrow({
        where: { id: user.id },
        select: { email: true },
      });
      expect(selected.email).toBe("hidden@x.com");
      await db.$clear("user", { force: true });
    });

    // A throwing logger never breaks queries
    test("a throwing logger never breaks queries", async () => {
      const db = createClient({
        adapter: box.adapter(false),
        logger: () => {
          throw new Error("logger failure");
        },
      });
      clients.push(db);
      expect(await db.user.count()).toBe(0);
    });

    // Client lifecycle events: connect on first use, close on $close
    test("client lifecycle events", async () => {
      const events: ClientEvent[] = [];
      const db = createClient({
        adapter: box.adapter(false),
        logger: (e) => {
          return void events.push(e);
        },
      });
      await db.user.count();
      await db.$close();
      expect(
        events
          .filter((e) => {
            return e.type === "client";
          })
          .map((e: any) => {
            return e.action;
          }),
      ).toEqual(["connect", "close"]);
    });

    // Creating a client does not connect; closing without use also does not connect
    test("creating a client defers the connection until first use", async () => {
      const events: ClientEvent[] = [];
      const base = box.adapter(false);
      let connects = 0;
      const db = createClient({
        adapter: {
          ...base,
          connect: () => {
            connects++;
            return base.connect();
          },
        },
        logger: (e) => {
          return void events.push(e);
        },
      });
      expect(connects).toBe(0);
      await db.$close();
      expect(connects).toBe(0);
      expect(events).toEqual([]);
    });

    // Concurrent first operations share one connection
    test("concurrent first operations share one connection", async () => {
      const base = box.adapter(false);
      let connects = 0;
      const db = createClient({
        adapter: {
          ...base,
          connect: () => {
            connects++;
            return base.connect();
          },
        },
      });
      await Promise.all([db.user.count(), db.user.count(), db.user.count()]);
      expect(connects).toBe(1);
      await db.$close();
    });

    // Calls after $close raise CLIENT_CLOSED
    test("calls after $close raise CLIENT_CLOSED", async () => {
      const db = createClient({ adapter: box.adapter(false) });
      await db.$close();
      await expectOrmError(db.user.count(), "CLIENT_CLOSED");
    });

    // $close waits for in-flight operations to complete
    test("$close waits for in-flight operations", async () => {
      const db = createClient({ adapter: box.adapter(false) });
      const pending = db.user.count();
      await db.$close();
      expect(await pending).toBe(0);
    });

    // maxAffected blocks bulk writes above the row limit; $clear is unrestricted
    test("maxAffected blocks writes above the row limit", async () => {
      expect(() => {
        return createClient({ adapter: box.adapter(false), maxAffected: 0 });
      }).toThrow("maxAffected requires a positive integer");
      const db = await open({ maxAffected: 1 }, false);
      await db.user.createMany({ data: [{ email: "limit-1@x.com" }, { email: "limit-2@x.com" }] });
      const where = { email: { startsWith: "limit-" } };
      const error = await expectOrmError(db.user.updateMany({ where, data: { age: 1 } }), "MASS_WRITE_BLOCKED");
      expect(error.message).toBe("updateMany on User matched 2 rows, above maxAffected 1");
      await expectOrmError(db.user.updateManyAndReturn({ where, data: { age: 2 } }), "MASS_WRITE_BLOCKED");
      await expectOrmError(db.user.deleteMany({ where }), "MASS_WRITE_BLOCKED");
      // Executes normally when matched rows are within the limit
      expect(await db.user.updateMany({ where: { email: "limit-1@x.com" }, data: { age: 3 } })).toEqual({ count: 1 });
      // $clear is an explicit clear by itself, not bound by maxAffected
      expect((await db.$clear("user", { force: true })).count).toBeGreaterThanOrEqual(2);
      expect(await db.user.count()).toBe(0);
    });
  });
}
