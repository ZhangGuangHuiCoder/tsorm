// Concurrency against real databases: overlapping transactions, unique-key races, atomic upserts,
// concurrent active-row updates, mixed read/write load, multiple client pools and close races.
import { expect, test } from "bun:test";
import { createClient, eachDatabase, expectOrmError } from "../helpers/client.js";

eachDatabase("concurrency", (ctx) => {
  const emails = (count: number, prefix: string) => {
    return Array.from({ length: count }, (_, i) => {
      return `${prefix}${i}@x.com`;
    });
  };
  const listedEmails = async () => {
    return (await ctx.db.user.findMany({ select: { email: true } })).map((u) => {
      return u.email;
    });
  };

  test("concurrent transactions commit independently without lost writes", async () => {
    const expected = emails(8, "t");
    await Promise.all(
      expected.map((email, i) => {
        return ctx.db.$transaction(async (tx) => {
          const user = await tx.user.create({ data: { email, name: `n${i}` } });
          await tx.post.create({ data: { title: `p${i}`, authorId: user.id } });
        });
      }),
    );
    expect(await ctx.db.user.count()).toBe(expected.length);
    expect(await ctx.db.post.count()).toBe(expected.length);
    expect((await listedEmails()).sort()).toEqual([...expected].sort());
  });

  test("overlapping transactions isolate rollback from commit", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rolling = ctx.db.$transaction(async (tx) => {
      await tx.user.create({ data: { email: "rollback@x.com" } });
      await gate;
      throw new Error("undo");
    });
    const committing = ctx.db.$transaction(async (tx) => {
      await tx.user.create({ data: { email: "commit@x.com" } });
      release();
    });
    const [rolled, committed] = await Promise.allSettled([rolling, committing]);
    expect(rolled.status).toBe("rejected");
    expect(committed.status).toBe("fulfilled");
    expect(await listedEmails()).toEqual(["commit@x.com"]);
  });

  test("concurrent create on one unique key yields exactly one winner", async () => {
    const email = "race@x.com";
    const results = await Promise.allSettled(
      Array.from({ length: 8 }, () => {
        return ctx.db.user.create({ data: { email } });
      }),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const failed of results.filter((r) => r.status === "rejected")) {
      expect((failed as PromiseRejectedResult).reason.code).toBe("UNIQUE_CONSTRAINT");
    }
    expect(await ctx.db.user.count({ where: { email } })).toBe(1);
  });

  test("concurrent upsert on one key converges to a single row", async () => {
    const email = "upsert-race@x.com";
    await ctx.db.user.create({ data: { email, age: 0 } });
    const attempts = 6;
    await Promise.all(
      Array.from({ length: attempts }, () => {
        return ctx.db.user.upsert({
          where: { email },
          create: { email, age: 1 },
          update: { age: { increment: 1 } },
        });
      }),
    );
    expect(await ctx.db.user.count({ where: { email } })).toBe(1);
    expect((await ctx.db.user.findUniqueOrThrow({ where: { email } })).age).toBe(attempts);
  });

  test("concurrent active-row updates on one row keep the row intact", async () => {
    const user = await ctx.db.user.create({ data: { email: "active-race@x.com", name: "init", age: 0 } });
    const names = Array.from({ length: 6 }, (_, i) => {
      return `n${i}`;
    });
    await Promise.all(
      names.map((name) => {
        return user.update({ name, age: 42 });
      }),
    );
    const reread = await ctx.db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(reread.age).toBe(42);
    expect(names.includes(reread.name ?? "")).toBe(true);
    expect(await ctx.db.user.count()).toBe(1);
  });

  test("concurrent mixed reads and writes leave a consistent table", async () => {
    const count = 8;
    const ops = Array.from({ length: count * 2 }, (_, i) => {
      return i % 2 === 0 ? ctx.db.user.create({ data: { email: `mix${i / 2}@x.com` } }) : ctx.db.user.findMany({ where: { email: { contains: "mix" } } });
    });
    await Promise.all(ops);
    expect(await ctx.db.user.count()).toBe(count);
    // Connections are all released: a subsequent transaction still works.
    expect(
      await ctx.db.$transaction(async (tx) => {
        return tx.user.count();
      }),
    ).toBe(count);
  });

  test("two client pools writing the same database do not duplicate or lose rows", async () => {
    const other = createClient({ adapter: ctx.adapter() });
    try {
      const expected = emails(8, "pool");
      await Promise.all(
        expected.map((email, i) => {
          return (i % 2 === 0 ? ctx.db : other).user.create({ data: { email } });
        }),
      );
      expect(await ctx.db.user.count()).toBe(expected.length);
      expect(await other.user.count()).toBe(expected.length);

      const key = "shared@x.com";
      const results = await Promise.allSettled([ctx.db.user.create({ data: { email: key } }), other.user.create({ data: { email: key } })]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect(results.filter((r) => r.status === "rejected")).toHaveLength(1);
      expect(await ctx.db.user.count({ where: { email: key } })).toBe(1);
    } finally {
      await other.$close();
    }
  });

  test("$close waits for in-flight concurrent operations", async () => {
    const other = createClient({ adapter: ctx.adapter() });
    const pending = Array.from({ length: 6 }, () => {
      return other.user.count();
    });
    await other.$close();
    expect(await Promise.all(pending)).toEqual([0, 0, 0, 0, 0, 0]);
    await expectOrmError(other.user.count(), "CLIENT_CLOSED");
  });
});
