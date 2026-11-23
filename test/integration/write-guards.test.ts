// Full-table write guards: bulk writes reject empty conditions, `$clear` is the only explicit clear entry, `maxAffected` limits affected rows per call.
import { expect, test } from "bun:test";
import { eachDatabase, expectOrmError } from "../helpers/client.js";

eachDatabase("write guards", (ctx) => {
  // An empty-object where is rejected like a missing where; the error message distinguishes the two cases
  test("bulk methods reject an empty where", async () => {
    const missing = await expectOrmError((ctx.db.user.updateMany as any)({ data: { name: "x" } }), "VALIDATION");
    expect(missing.message).toBe("updateMany requires where");
    const empty = await expectOrmError(ctx.db.user.updateMany({ where: {}, data: { name: "x" } }), "VALIDATION");
    expect(empty.message).toBe("updateMany requires a non-empty where");
    await expectOrmError(ctx.db.post.updateManyAndReturn({ where: {}, data: { views: 1 } }), "VALIDATION");
    await expectOrmError(ctx.db.user.deleteMany({ where: {} }), "VALIDATION");
    await expectOrmError(ctx.db.user.forceDeleteMany({ where: {} }), "VALIDATION");
    await expectOrmError(ctx.db.account.restoreMany({ where: {} }), "VALIDATION");
  });

  // $clear empties a table and returns the row count
  test("$clear empties a table and reports the row count", async () => {
    await ctx.db.user.createMany({ data: [{ email: "a@x.com" }, { email: "b@x.com" }] });
    expect(await ctx.db.$clear("user")).toEqual({ count: 2 });
    expect(await ctx.db.user.count()).toBe(0);
  });

  // $clear soft-deletes by default on soft-delete models, physically deletes with force
  test("$clear soft deletes by default and removes rows with force", async () => {
    await ctx.db.account.createMany({ data: [{ email: "a@x.com" }, { email: "b@x.com" }] });
    expect(await ctx.db.$clear("account")).toEqual({ count: 2 });
    expect(await ctx.db.account.count()).toBe(0);
    expect(await ctx.db.account.count({ deleted: "include" })).toBe(2);
    expect(await ctx.db.$clear("account", { force: true })).toEqual({ count: 2 });
    expect(await ctx.db.account.count({ deleted: "include" })).toBe(0);
  });

  // $clear is also available inside transactions and commits with them
  test("$clear runs inside a transaction", async () => {
    await ctx.db.user.create({ data: { email: "t@x.com" } });
    const count = await ctx.db.$transaction(async (tx) => {
      return (await tx.$clear("user")).count;
    });
    expect(count).toBe(1);
    expect(await ctx.db.user.count()).toBe(0);
  });

  // $clear validates the model name and options before execution
  test("$clear validates the model and options", async () => {
    await expectOrmError((ctx.db.$clear as any)("nope"), "VALIDATION");
    await expectOrmError((ctx.db.$clear as any)(), "VALIDATION");
    await expectOrmError((ctx.db.$clear as any)("user", { force: "yes" }), "VALIDATION");
    await expectOrmError((ctx.db.$clear as any)("user", { nope: true }), "VALIDATION");
  });
});
