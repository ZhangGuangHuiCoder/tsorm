// Statement counts (deterministic performance guarantee): relation loads query in batches of 200 parent keys, no N+1,
// createMany splits by a 900-parameter budget; nested write statement count grows linearly with data.
// Count query events received via logger, independent of duration, so it fits in regular tests.
import { expect, test } from "bun:test";
import { eachDatabase, makeUser } from "../helpers/client.js";

/** Parent key batch size limit for relation loading. */
const BATCH = 200;
const batches = (n: number) => {
  return Math.ceil(n / BATCH);
};

eachDatabase("statement batching", (ctx) => {
  const selects = () => {
    return ctx.queries().filter((sql) => {
      return /^\s*SELECT/i.test(sql);
    });
  };
  const inserts = () => {
    return ctx.queries().filter((sql) => {
      return /^\s*INSERT/i.test(sql);
    });
  };
  const mysqlLike = () => {
    return ctx.target === "mysql" || ctx.target === "mariadb";
  };

  /** Create n users, each with posts articles and one profile; use createMany to keep seeding fast. */
  async function seed(n: number, posts: number) {
    await ctx.db.user.createMany({
      data: Array.from({ length: n }, (_, i) => {
        return { email: `u${i}@x.com`, age: i };
      }),
    });
    const users = await ctx.db.user.findMany({ select: { id: true }, orderBy: { id: "asc" } });
    await ctx.db.profile.createMany({
      data: users.map((u) => {
        return { userId: u.id, bio: "b" };
      }),
    });
    await ctx.db.post.createMany({
      data: users.flatMap((u) => {
        return Array.from({ length: posts }, (_, j) => {
          return { title: `p${j}`, authorId: u.id };
        });
      }),
    });
    ctx.events.length = 0;
    return users;
  }

  // Nested includes of 250 parents: each relation loads in batches, query count independent of parent count
  test("nested includes load each relation in batches, not per parent", async () => {
    await seed(250, 2);
    const users = await ctx.db.user.findMany({
      include: { profile: true, posts: { include: { author: { select: { id: true } } } } },
    });
    expect(users).toHaveLength(250);
    expect(
      users.every((u) => {
        return u.posts.length === 2 && u.profile !== null;
      }),
    ).toBeTrue();
    // Root query + profile batch + posts batch + post-author batch; 500 posts share only 250 distinct authors, FKs deduplicated first
    expect(selects().length).toBe(1 + batches(250) + batches(250) + batches(250));
  });

  // _count also counts in batches, not per parent
  test("relation counts are batched", async () => {
    await seed(250, 3);
    const rows = await ctx.db.user.findMany({
      select: { id: true, _count: { select: { posts: true, comments: true } } },
    });
    expect(
      rows.every((r) => {
        return r._count.posts === 3 && r._count.comments === 0;
      }),
    ).toBeTrue();
    expect(selects().length).toBeLessThanOrEqual(1 + 2 * batches(250));
  });

  // Many-to-many includes are also batched
  test("many-to-many includes are batched", async () => {
    const author = await makeUser(ctx.db);
    await ctx.db.tag.createMany({
      data: Array.from({ length: 5 }, (_, i) => {
        return { name: `t${i}` };
      }),
    });
    for (let i = 0; i < 30; i++) {
      await ctx.db.post.create({
        data: {
          title: `p${i}`,
          authorId: author.id,
          tags: { connect: [{ name: "t0" }, { name: `t${i % 5}` }] },
        },
      });
    }
    ctx.events.length = 0;
    const posts = await ctx.db.post.findMany({ include: { tags: true } });
    expect(
      posts.every((p) => {
        return p.tags.length >= 1;
      }),
    ).toBeTrue();
    expect(selects().length).toBeLessThanOrEqual(1 + batches(30) + 1);
  });

  // Per-parent pagination on to-many relations is computed independently but stays one batched query
  test("per-parent pagination of a to-many include stays one batched query", async () => {
    await seed(120, 5);
    const users = await ctx.db.user.findMany({
      include: { posts: { orderBy: { id: "desc" }, take: 2 } },
    });
    expect(
      users.every((u) => {
        return u.posts.length === 2;
      }),
    ).toBeTrue();
    expect(selects().length).toBe(1 + batches(120));
  });

  // createMany splits rows by parameter budget: 450 rows per batch at 2 params per row
  test("createMany splits rows by the parameter budget", async () => {
    const rows = 2000;
    ctx.events.length = 0;
    await ctx.db.user.createMany({
      data: Array.from({ length: rows }, (_, i) => {
        return { email: `b${i}@x.com`, name: "n" };
      }),
    });
    expect(await ctx.db.user.count()).toBe(rows);
    const statements = inserts();
    // Column count per row depends on defaults (role, createdAt, updatedAt are also bound explicitly), so read it from the SQL
    const columns = statements[0].match(/\(([^)]*)\)/)?.[1].split(",").length ?? 1;
    expect(statements.length).toBe(Math.ceil(rows / Math.floor(900 / columns)));
  });

  // skipDuplicates stays batched on SQLite/PostgreSQL; MySQL executes row-by-row for accurate counts
  test("skipDuplicates stays batched where ON CONFLICT exists", async () => {
    const data = Array.from({ length: 300 }, (_, i) => {
      return { email: `s${i % 150}@x.com` };
    });
    ctx.events.length = 0;
    expect(await ctx.db.user.createMany({ data, skipDuplicates: true })).toEqual({ count: 150 });
    if (mysqlLike()) {
      expect(inserts().length).toBe(300);
    } else {
      expect(inserts().length).toBeLessThanOrEqual(2);
    }
  });

  // Nested create of 50 posts: statements grow linearly with children, no extra per-row read amplification
  test("nested create statements grow linearly with the children", async () => {
    const count = async (n: number) => {
      ctx.events.length = 0;
      await ctx.db.user.create({
        data: {
          email: `n${n}@x.com`,
          posts: {
            create: Array.from({ length: n }, (_, i) => {
              return { title: `c${i}` };
            }),
          },
        },
      });
      return ctx.queries().length;
    };
    const small = await count(10);
    const large = await count(50);
    const perChild = (large - small) / 40;
    // Each child is at most one insert plus one read-back (MySQL has no RETURNING)
    expect(perChild).toBeLessThanOrEqual(mysqlLike() ? 2 : 1);
  });

  // updateMany is a single set-based UPDATE when there is no soft-delete FK check
  test("updateMany is a single set-based statement", async () => {
    await seed(300, 0);
    await ctx.db.user.updateMany({ where: { age: { lt: 200 } }, data: { name: "bulk" } });
    const updates = ctx.queries().filter((sql) => {
      return /^\s*UPDATE/i.test(sql);
    });
    expect(updates).toHaveLength(1);
  });

  // findManyAndCount issues exactly two queries (list and total), plus a snapshot transaction
  test("findManyAndCount issues exactly one list and one count query", async () => {
    await seed(50, 0);
    await ctx.db.user.findManyAndCount({ take: 10, orderBy: { id: "asc" } });
    expect(selects()).toHaveLength(2);
  });
});
