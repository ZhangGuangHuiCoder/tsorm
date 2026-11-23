// where filtering: comparison operators, string matching, NULL semantics, logical combinations and relation filters.
import { beforeEach, expect, test } from "bun:test";
import { eachDatabase, expectOrmError } from "../helpers/client.js";

eachDatabase("filters", (ctx) => {
  /** Returns the name list of matching users, ordered by email. */
  const names = async (where: any) => {
    return (await ctx.db.user.findMany({ where, orderBy: { email: "asc" } })).map((u) => {
      return u.name;
    });
  };

  // Prepares four users before each test, including records with name or age NULL.
  beforeEach(async () => {
    await ctx.db.user.createMany({
      data: [
        { email: "a@x.com", name: "Alice", age: 30, role: "admin" },
        { email: "b@x.com", name: "Bob", age: 20 },
        { email: "c@x.com", name: "Carol", age: null },
        { email: "d@x.com", name: null, age: 40 },
      ],
    });
  });

  // Equality: bare values and equals
  test("equality, bare values and equals", async () => {
    expect(await names({ name: "Bob" })).toEqual(["Bob"]);
    expect(await names({ name: { equals: "Bob" } })).toEqual(["Bob"]);
    expect(await names({ role: "admin" })).toEqual(["Alice"]);
  });

  // NULL matching and not
  test("null matching and not", async () => {
    expect(await names({ age: null })).toEqual(["Carol"]);
    expect(await names({ name: null })).toEqual([null]);
    expect(await names({ name: { not: null } })).toEqual(["Alice", "Bob", "Carol"]);
    // { not: x } also matches NULL
    expect(await names({ age: { not: 20 } })).toEqual(["Alice", "Carol", null]);
  });

  // Filtering a required field with null is rejected
  test("null on a required field is rejected", async () => {
    await expectOrmError(ctx.db.user.findMany({ where: { email: null } as any }), "VALIDATION");
  });

  // in / notIn, including empty lists
  test("in and notIn, including empty lists", async () => {
    expect(await names({ age: { in: [20, 40] } })).toEqual(["Bob", null]);
    // Negated conditions include NULL, consistent with { not: x }
    expect(await names({ age: { notIn: [20, 40] } })).toEqual(["Alice", "Carol"]);
    expect(await names({ age: { in: [] } })).toEqual([]);
    expect((await names({ age: { notIn: [] } })).length).toBe(4);
  });

  // Comparisons on numbers, strings and dates
  test("comparisons on numbers, strings and dates", async () => {
    expect(await names({ age: { gt: 20 } })).toEqual(["Alice", null]);
    expect(await names({ age: { gte: 20, lt: 40 } })).toEqual(["Alice", "Bob"]);
    expect(await names({ age: { lte: 20 } })).toEqual(["Bob"]);
    expect(await names({ name: { gt: "Bob" } })).toEqual(["Carol"]);
    expect((await names({ createdAt: { lte: new Date(Date.now() + 60_000) } })).length).toBe(4);
    expect(await names({ createdAt: { gt: new Date("2999-01-01T00:00:00") } })).toEqual([]);
  });

  // String matching: contains / startsWith / endsWith
  test("string matching with contains, startsWith and endsWith", async () => {
    expect(await names({ name: { contains: "o" } })).toEqual(["Bob", "Carol"]);
    expect(await names({ name: { startsWith: "Al" } })).toEqual(["Alice"]);
    expect(await names({ name: { endsWith: "ol" } })).toEqual(["Carol"]);
    expect(await names({ email: { endsWith: "@x.com" }, name: { startsWith: "C" } })).toEqual(["Carol"]);
  });

  // mode: 'insensitive' ignores case
  test("case-insensitive mode", async () => {
    expect(await names({ name: { equals: "alice", mode: "insensitive" } })).toEqual(["Alice"]);
    expect(await names({ name: { contains: "AR", mode: "insensitive" } })).toEqual(["Carol"]);
    expect(await names({ name: { startsWith: "bo", mode: "insensitive" } })).toEqual(["Bob"]);
  });

  // LIKE wildcards (% _ !) in patterns are matched literally
  test("LIKE wildcards in the pattern are matched literally", async () => {
    await ctx.db.user.createMany({
      data: [
        { email: "p1@y.com", name: "100%" },
        { email: "p2@y.com", name: "100 points" },
        { email: "p3@y.com", name: "a_b" },
        { email: "p4@y.com", name: "axb" },
        { email: "p5@y.com", name: "wow!" },
      ],
    });
    expect(await names({ name: { contains: "%" } })).toEqual(["100%"]);
    expect(await names({ name: { contains: "_" } })).toEqual(["a_b"]);
    expect(await names({ name: { endsWith: "!" } })).toEqual(["wow!"]);
  });

  // AND / OR / NOT combined conditions
  test("AND, OR and NOT combinations", async () => {
    expect(await names({ OR: [{ name: "Alice" }, { age: 40 }] })).toEqual(["Alice", null]);
    expect(await names({ AND: [{ age: { gte: 20 } }, { age: { lte: 30 } }] })).toEqual(["Alice", "Bob"]);
    expect(await names({ NOT: { name: { startsWith: "A" } } })).toEqual(["Bob", "Carol", null]);
    expect(await names({ NOT: { OR: [{ name: "Alice" }, { name: "Bob" }] } })).toEqual(["Carol", null]);
    // NOT only accepts a single condition object, not an array.
    await expectOrmError(ctx.db.user.findMany({ where: { NOT: [{ name: "Alice" }] } as any }), "VALIDATION");
    expect(
      await names({
        OR: [{ AND: [{ role: "admin" }, { age: 30 }] }, { NOT: { age: { not: 20 } } }],
      }),
    ).toEqual(["Alice", "Bob"]);
  });

  // Empty AND is always true, empty OR is always false
  test("empty AND is always true and empty OR always false", async () => {
    expect((await names({ AND: [] })).length).toBe(4);
    expect(await names({ OR: [] })).toEqual([]);
  });

  // not with a nested filter
  test("not with a nested filter", async () => {
    expect(await names({ age: { not: { gte: 30 } } })).toEqual(["Bob", "Carol"]);
  });

  // Filters reject excessive nesting
  test("filters reject excessive nesting", async () => {
    let where: any = { name: "Alice" };
    for (let i = 0; i < 20; i++) {
      where = { AND: [where] };
    }
    await expectOrmError(ctx.db.user.findMany({ where }), "VALIDATION");
  });

  // Rejects unknown fields and unknown operators
  test("unknown fields and operators are rejected", async () => {
    await expectOrmError(ctx.db.user.findMany({ where: { nope: 1 } as any }), "VALIDATION");
    await expectOrmError(ctx.db.user.findMany({ where: { age: { like: 1 } } as any }), "VALIDATION");
  });

  // Relation filters: some / none / every
  test("relation filters: some, none and every", async () => {
    const [alice, bob] = await ctx.db.user.findMany({ orderBy: { email: "asc" }, take: 2 });
    await ctx.db.post.createMany({
      data: [
        { title: "A1", authorId: alice.id, published: true },
        { title: "A2", authorId: alice.id, published: false },
        { title: "B1", authorId: bob.id, published: true },
      ],
    });
    expect(await names({ posts: { some: { published: false } } })).toEqual(["Alice"]);
    expect(await names({ posts: { some: {} } })).toEqual(["Alice", "Bob"]);
    expect(await names({ posts: { none: {} } })).toEqual(["Carol", null]);
    expect(await names({ posts: { none: { published: false } } })).toEqual(["Bob", "Carol", null]);
    // Users with no posts also satisfy every (vacuously true on empty sets)
    expect(await names({ posts: { every: { published: true } } })).toEqual(["Bob", "Carol", null]);
  });

  // Relation filters: is / isNot on to-one relations
  test("relation filters: is and isNot on to-one relations", async () => {
    const [alice, bob] = await ctx.db.user.findMany({ orderBy: { email: "asc" }, take: 2 });
    await ctx.db.post.create({
      data: { title: "reviewed", authorId: alice.id, reviewerId: bob.id },
    });
    await ctx.db.post.create({ data: { title: "unreviewed", authorId: alice.id } });
    await ctx.db.profile.create({ data: { userId: bob.id, bio: "hi" } });

    const titles = async (where: any) => {
      return (await ctx.db.post.findMany({ where, orderBy: { title: "asc" } })).map((p) => {
        return p.title;
      });
    };
    expect(await titles({ reviewer: { is: null } })).toEqual(["unreviewed"]);
    expect(await titles({ reviewer: { isNot: null } })).toEqual(["reviewed"]);
    expect(await titles({ reviewer: { is: { name: "Bob" } } })).toEqual(["reviewed"]);
    expect(await titles({ author: { is: { name: "Alice" } } })).toEqual(["reviewed", "unreviewed"]);
    expect(await titles({ author: { isNot: { name: "Alice" } } })).toEqual([]);

    expect(await names({ profile: { is: { bio: "hi" } } })).toEqual(["Bob"]);
    expect(await names({ profile: { is: null } })).toEqual(["Alice", "Carol", null]);
    await expectOrmError(ctx.db.user.findMany({ where: { profile: null } as any }), "VALIDATION");
  });

  // Filter through many-to-many and nested relations
  test("relation filters through many-to-many and nested relations", async () => {
    const [alice] = await ctx.db.user.findMany({ orderBy: { email: "asc" }, take: 1 });
    await ctx.db.post.create({
      data: {
        title: "tagged",
        authorId: alice.id,
        tags: { create: [{ name: "ts" }, { name: "orm" }] },
      },
    });
    await ctx.db.post.create({ data: { title: "plain", authorId: alice.id } });
    const tagged = await ctx.db.post.findMany({ where: { tags: { some: { name: "ts" } } } });
    expect(
      tagged.map((p) => {
        return p.title;
      }),
    ).toEqual(["tagged"]);
    expect(await names({ posts: { some: { tags: { some: { name: "orm" } } } } })).toEqual(["Alice"]);
    const tags = await ctx.db.tag.findMany({
      where: { posts: { some: { author: { is: { name: "Alice" } } } } },
    });
    expect(
      tags
        .map((t) => {
          return t.name;
        })
        .sort(),
    ).toEqual(["orm", "ts"]);
  });

  // Foreign key fields work directly in filters
  test("foreign keys work directly in filters", async () => {
    const [alice] = await ctx.db.user.findMany({ orderBy: { email: "asc" }, take: 1 });
    await ctx.db.post.create({ data: { title: "fk", authorId: alice.id } });
    expect(await ctx.db.post.count({ where: { authorId: alice.id } })).toBe(1);
    expect(await ctx.db.post.count({ where: { authorId: { not: alice.id } } })).toBe(0);
  });
});
