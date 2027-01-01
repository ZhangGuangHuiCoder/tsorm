// Aggregations and grouping: aggregate, groupBy, having and their parameter validation.
import { beforeEach, expect, test } from "bun:test";
import { eachDatabase, expectOrmError } from "../helpers/client.js";

eachDatabase("aggregations", (ctx) => {
  // Two authors each have two posts, total views 100, one rating is NULL.
  beforeEach(async () => {
    const a = await ctx.db.user.create({ data: { email: "a@x.com", name: "A" } });
    const b = await ctx.db.user.create({ data: { email: "b@x.com", name: "B" } });
    await ctx.db.post.createMany({
      data: [
        { title: "p1", authorId: a.id, views: 10, published: true, rating: 4 },
        { title: "p2", authorId: a.id, views: 30, published: false, rating: null },
        { title: "p3", authorId: b.id, views: 20, published: true, rating: 2 },
        { title: "p4", authorId: b.id, views: 40, published: true, rating: 3 },
      ],
    });
  });

  // aggregate: _count / _sum / _avg / _min / _max
  test("aggregate count, sum, avg, min and max", async () => {
    const result = await ctx.db.post.aggregate({
      _count: true,
      _sum: { views: true },
      _avg: { views: true, rating: true },
      _min: { views: true, title: true, published: true },
      _max: { views: true, title: true, published: true },
    });
    expect(result).toEqual({
      _count: 4,
      _sum: { views: 100 },
      _avg: { views: 25, rating: 3 },
      _min: { views: 10, title: "p1", published: false },
      _max: { views: 40, title: "p4", published: true },
    });
  });

  // Field counts skip NULLs
  test("aggregate field counts skip NULLs", async () => {
    const result = await ctx.db.post.aggregate({ _count: { _all: true, rating: true } });
    expect(result._count).toEqual({ _all: 4, rating: 3 });
  });

  // Aggregation results on empty datasets
  test("aggregate over an empty set", async () => {
    const result = await ctx.db.post.aggregate({
      where: { views: { gt: 1000 } },
      _count: true,
      _sum: { views: true },
      _avg: { views: true },
      _max: { views: true },
    });
    expect(result).toEqual({
      _count: 0,
      _sum: { views: null },
      _avg: { views: null },
      _max: { views: null },
    });
  });

  // where / orderBy / skip / take apply before aggregating
  test("aggregate applies where, orderBy, skip and take before aggregating", async () => {
    const result = await ctx.db.post.aggregate({
      where: { published: true },
      orderBy: { views: "desc" },
      take: 2,
      _sum: { views: true },
    });
    expect(result._sum.views).toBe(60);
  });

  // aggregate requires at least one aggregation
  test("aggregate requires at least one aggregation", async () => {
    await expectOrmError(ctx.db.post.aggregate({} as any), "VALIDATION");
  });

  // Single-value aggregates: sum / avg / min / max over numeric fields
  test("sum, avg, min and max return single values", async () => {
    expect(await ctx.db.post.sum("views")).toBe(100);
    expect(await ctx.db.post.avg("views")).toBe(25);
    expect(await ctx.db.post.min("views")).toBe(10);
    expect(await ctx.db.post.max("views")).toBe(40);
    expect(await ctx.db.post.sum("views", { where: { published: true } })).toBe(70);
    expect(await ctx.db.post.avg("rating", { where: { published: true } })).toBe(3);
  });

  // Single-value aggregates return null on empty sets instead of 0
  test("single-value aggregates return null on empty sets", async () => {
    const where = { views: { gt: 1000 } };
    expect(await ctx.db.post.sum("views", { where })).toBeNull();
    expect(await ctx.db.post.avg("views", { where })).toBeNull();
    expect(await ctx.db.post.min("views", { where })).toBeNull();
    expect(await ctx.db.post.max("views", { where })).toBeNull();
  });

  // decimal and bigint fields return string aggregates, aligned with aggregate
  test("sum, avg, min and max on decimal and bigint fields", async () => {
    await ctx.db.product.createMany({
      data: [
        { sku: "quick-a", price: "10.50", stock: 5n },
        { sku: "quick-b", price: "2.50", stock: 9007199254740995n },
      ],
    });
    expect(await ctx.db.product.sum("price")).toBe("13.00");
    // The exact decimal places of avg depend on the dialect; compare the value instead.
    expect(Number(await ctx.db.product.avg("price"))).toBeCloseTo(6.5, 8);
    expect(await ctx.db.product.min("price")).toBe("2.50");
    expect(await ctx.db.product.max("price")).toBe("10.50");
    expect(await ctx.db.product.sum("stock")).toBe("9007199254741000");
    expect(await ctx.db.product.min("stock")).toBe("5");
    expect(await ctx.db.product.max("stock")).toBe("9007199254740995");
    expect(Number(await ctx.db.product.avg("stock"))).toBeCloseTo(4503599627370500, -3);
  });

  // Single-value aggregates follow the soft-delete visibility modes
  test("single-value aggregates follow deleted modes", async () => {
    const visible = await ctx.db.account.create({ data: { email: "agg-visible@x.com" } });
    const hidden = await ctx.db.account.create({ data: { email: "agg-hidden@x.com" } });
    await ctx.db.account.delete({ where: { id: hidden.id } });
    const where = { id: { in: [visible.id, hidden.id] } };
    expect(await ctx.db.account.sum("id", { where })).toBe(visible.id);
    expect(await ctx.db.account.sum("id", { where, deleted: "only" })).toBe(hidden.id);
    expect(await ctx.db.account.sum("id", { where, deleted: "include" })).toBe(visible.id + hidden.id);
  });

  // Field validation is delegated to aggregate
  test("single-value aggregates validate fields", async () => {
    await expectOrmError(ctx.db.post.sum("title" as any), "VALIDATION");
    await expectOrmError(ctx.db.post.avg("title" as any), "VALIDATION");
    await expectOrmError(ctx.db.post.min("nope" as any), "VALIDATION");
    await expectOrmError(ctx.db.post.max("nope" as any), "VALIDATION");
  });

  // groupBy with aggregates, having and ordering
  test("groupBy with aggregates, having and ordering", async () => {
    const groups = await ctx.db.post.groupBy({
      by: ["authorId"],
      _count: { _all: true },
      _sum: { views: true },
      _avg: { views: true },
      orderBy: { _sum: { views: "desc" } },
    });
    expect(
      groups.map((g) => {
        return [g._count._all, g._sum.views, g._avg.views];
      }),
    ).toEqual([
      [2, 60, 30],
      [2, 40, 20],
    ]);

    const having = await ctx.db.post.groupBy({
      by: ["authorId"],
      _sum: { views: true },
      having: { views: { _sum: { gt: 50 } } },
    });
    expect(having).toHaveLength(1);
    expect(having[0]._sum.views).toBe(60);
  });

  // Group by multiple fields with where and pagination
  test("groupBy several fields with where and pagination", async () => {
    const groups = await ctx.db.post.groupBy({
      by: ["authorId", "published"],
      where: { views: { gte: 10 } },
      _count: true,
      orderBy: [{ authorId: "asc" }, { published: "asc" }],
      skip: 1,
      take: 2,
    });
    expect(
      groups.map((g) => {
        return [g.published, g._count];
      }),
    ).toEqual([
      [true, 1],
      [true, 2],
    ]);
  });

  // groupBy validation rules
  test("groupBy validation rules", async () => {
    await expectOrmError(ctx.db.post.groupBy({ by: [], _count: true } as any), "VALIDATION");
    await expectOrmError(ctx.db.post.groupBy({ by: ["authorId", "authorId"], _count: true }), "VALIDATION");
    await expectOrmError(ctx.db.post.groupBy({ by: ["authorId"], _count: true, take: 1 }), "VALIDATION");
    await expectOrmError(ctx.db.post.groupBy({ by: ["authorId"], _count: true, orderBy: { views: "asc" } } as any), "VALIDATION");
  });
});
