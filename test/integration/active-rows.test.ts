// Active rows: returned rows carry update/delete/forceDelete/restore/refresh on a shared
// prototype, located by primary key. Covers the five methods, shadow primary keys for
// projections, distinct fallback, nested rows, transaction capture semantics and the
// `records` switch, plus the compatibility promise (methods stay invisible to equality,
// JSON and spreads).
import { expect, test } from "bun:test";
import { createClient, eachDatabase, expectOrmError, makeUser, plain } from "../helpers/client.js";
import { sandbox } from "../helpers/databases.js";

eachDatabase("active rows", (ctx) => {
  const email = "active@x.com";

  test("returned rows carry the row methods", async () => {
    const created = await ctx.db.user.create({ data: { email } });
    expect(typeof created.update).toBe("function");
    expect(typeof created.delete).toBe("function");
    expect(typeof created.forceDelete).toBe("function");
    expect(typeof created.restore).toBe("function");
    expect(typeof created.refresh).toBe("function");

    const found = await ctx.db.user.findUniqueOrThrow({ where: { email } });
    expect(typeof found.update).toBe("function");
    const listed = await ctx.db.user.findMany({ where: { email } });
    expect(typeof listed[0].update).toBe("function");

    // The methods live on the prototype: equality, JSON, spreads and keys stay data-only.
    expect(plain(found)).toEqual({ id: created.id, email, name: null, role: "member", age: null, createdAt: found.createdAt, updatedAt: found.updatedAt });
    expect(JSON.parse(JSON.stringify(found))).toEqual({ id: created.id, email, name: null, role: "member", age: null, createdAt: found.createdAt.toISOString(), updatedAt: found.updatedAt.toISOString() });
    expect(plain({ ...found })).toEqual({ id: created.id, email, name: null, role: "member", age: null, createdAt: found.createdAt, updatedAt: found.updatedAt });
    expect(Object.keys(found).sort()).toEqual(["age", "createdAt", "email", "id", "name", "role", "updatedAt"]);
    const forInKeys: string[] = [];
    for (const key in found) {
      forInKeys.push(key);
    }
    expect(forInKeys.sort()).toEqual(["age", "createdAt", "email", "id", "name", "role", "updatedAt"]);
    expect(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(found), "update")?.enumerable).toBe(false);
  });

  test("update applies by primary key and returns the re-read row", async () => {
    const user = await ctx.db.user.create({ data: { email, name: "before" } });
    const updated = await user.update({ name: "after" });
    expect(updated.name).toBe("after");
    expect(updated.id).toBe(user.id);
    const reread = await ctx.db.user.findUniqueOrThrow({ where: { email } });
    expect(reread.name).toBe("after");
    expect(reread.age).toBeNull();
  });

  test("delete, restore and forceDelete follow the delegate's soft-delete semantics", async () => {
    const account = await ctx.db.account.create({ data: { email } });
    await account.delete();
    expect(await ctx.db.account.count({ where: { email } })).toBe(0);
    await account.restore();
    expect(await ctx.db.account.count({ where: { email } })).toBe(1);
    await account.forceDelete();
    expect(await ctx.db.account.count({ where: { email }, deleted: "include" })).toBe(0);
  });

  test("delete on a model without soft delete removes the row", async () => {
    const user = await ctx.db.user.create({ data: { email } });
    expect(await user.delete()).toBeUndefined();
    expect(await ctx.db.user.count({ where: { email } })).toBe(0);
  });

  test("refresh re-reads the row in place and returns void", async () => {
    const user = await ctx.db.user.create({ data: { email, name: "before" } });
    await ctx.db.user.update({ where: { id: user.id }, data: { name: "after", age: 3 } });
    expect(await user.refresh()).toBeUndefined();
    expect(user.name).toBe("after");
    expect(user.age).toBe(3);
    // A projection row grows into the full row after refresh; a shadow key stays non-enumerable.
    const projection = await ctx.db.user.findFirst({ where: { email }, select: { email: true } });
    await projection!.refresh();
    expect((projection as any).name).toBe("after");
    expect((projection as any).id).toBe(user.id);
    expect(Object.getOwnPropertyDescriptor(projection, "id")?.enumerable).toBe(false);
  });

  test("methods on a missing row raise NOT_FOUND like the delegate", async () => {
    const user = await makeUser(ctx.db, { email });
    await ctx.db.user.delete({ where: { id: user.id } });
    await expectOrmError(user.update({ name: "x" }), "NOT_FOUND");
    await expectOrmError(user.delete(), "NOT_FOUND");
    await expectOrmError(user.forceDelete(), "NOT_FOUND");
    await expectOrmError(user.refresh(), "NOT_FOUND");
    // restore keeps the delegate's semantics: a model without soft delete rejects it outright.
    await expectOrmError(user.restore(), "VALIDATION");
  });

  test("composite primary keys locate the row with every @@id column", async () => {
    const membership = await ctx.db.membership.create({ data: { organization: "acme", email, level: 1 } });
    const updated = await membership.update({ level: 5 });
    expect(updated.level).toBe(5);
    await membership.delete();
    expect(await ctx.db.membership.count({ where: { organization: "acme", email } })).toBe(0);
  });

  test("a projection without the primary key still locates the row through the shadow key", async () => {
    const author = await makeUser(ctx.db, { email });
    await ctx.db.post.create({ data: { title: "T", author: { connect: { id: author.id } } } });

    const projection = await ctx.db.user.findFirst({ where: { email }, select: { email: true } });
    expect(plain(projection)).toEqual({ email });
    expect(Object.keys(projection!)).toEqual(["email"]);
    expect(JSON.parse(JSON.stringify(projection))).toEqual({ email });
    expect(plain({ ...projection })).toEqual({ email });
    expect((projection as any).id).toBe(author.id);

    await projection!.update({ name: "shadowed" });
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email } })).toEqual(expect.objectContaining({ name: "shadowed" }));
    await projection!.delete();
    expect(await ctx.db.user.count({ where: { email } })).toBe(0);
  });

  test("an omitted primary key stays invisible but keeps the row methods working", async () => {
    const user = await makeUser(ctx.db, { email });
    const noId = ctx.db.$extend({ omit: { user: { id: true } } });
    const row = await noId.user.findUniqueOrThrow({ where: { email } });
    expect(Object.keys(row)).not.toContain("id");
    expect(plain({ ...row })).toEqual({ email, name: null, role: "member", age: null, createdAt: row.createdAt, updatedAt: row.updatedAt });
    expect((row as any).id).toBe(user.id);
    await row.update({ name: "omitted-id" });
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email } })).toEqual(expect.objectContaining({ name: "omitted-id" }));
  });

  test("distinct rows without a projected primary key raise RECORD_NO_PRIMARY_KEY", async () => {
    const user = await makeUser(ctx.db, { email });
    const rows = await ctx.db.user.findMany({ distinct: ["role"], select: { email: true } });
    expect(rows.length).toBe(1);
    expect(plain(rows[0])).toEqual({ email: user.email });
    await expectOrmError(rows[0].update({ name: "x" }), "RECORD_NO_PRIMARY_KEY");
    await expectOrmError(rows[0].delete(), "RECORD_NO_PRIMARY_KEY");
    // A distinct full row still carries the key, so its methods keep working.
    const full = await ctx.db.user.findMany({ distinct: ["role"] });
    await full[0].update({ name: "distinct-ok" });
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email } })).toEqual(expect.objectContaining({ name: "distinct-ok" }));
  });

  test("nested rows carry methods located by their own table's key", async () => {
    const author = await makeUser(ctx.db, { email, name: "author" });
    await ctx.db.post.create({ data: { title: "T", author: { connect: { id: author.id } } } });
    const post = await ctx.db.post.findFirstOrThrow({ include: { author: { select: { email: true } } } });
    expect(typeof post.author.update).toBe("function");
    await post.author.update({ name: "nested" });
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email } })).toEqual(expect.objectContaining({ name: "nested" }));

    const tags = await ctx.db.post.findFirstOrThrow({ include: { author: { include: { posts: true } }, tags: true }, where: { title: "T" } });
    expect(typeof tags.author.update).toBe("function");
    expect(typeof tags.author.posts[0].update).toBe("function");
    await tags.author.posts[0].update({ title: "T2" });
    expect(await ctx.db.post.findFirstOrThrow({ where: { authorId: author.id } })).toEqual(expect.objectContaining({ title: "T2" }));
  });

  test("row.update runs nested relation writes and returns the re-read row", async () => {
    const user = await makeUser(ctx.db, { email, name: "before-rel" });
    const updated = await user.update({ name: "after-rel", posts: { create: [{ title: "rel-post-1" }, { title: "rel-post-2" }] } });
    expect(updated.id).toBe(user.id);
    expect(updated.name).toBe("after-rel");
    expect(typeof updated.update).toBe("function");
    const reloaded = await ctx.db.user.findUniqueOrThrow({ where: { id: user.id }, include: { posts: { orderBy: { title: "asc" } } } });
    expect(reloaded.posts.map((p) => p.title)).toEqual(["rel-post-1", "rel-post-2"]);
    expect(reloaded.posts.every((p) => p.authorId === user.id)).toBe(true);
  });

  test("a row born inside a transaction raises TRANSACTION_CLOSED outside it", async () => {
    await ctx.db.user.create({ data: { email, name: "tx" } });
    let inside: Awaited<ReturnType<typeof ctx.db.user.findFirstOrThrow>>;
    await ctx.db.$transaction(async (tx) => {
      inside = await tx.user.findFirstOrThrow({ where: { email } });
      await inside.update({ name: "in-tx" });
    });
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email } })).toEqual(expect.objectContaining({ name: "in-tx" }));
    await expectOrmError(inside!.update({ name: "closed" }), "TRANSACTION_CLOSED");
    await expectOrmError(inside!.delete(), "TRANSACTION_CLOSED");
    await expectOrmError(inside!.refresh(), "TRANSACTION_CLOSED");
  });

  test("a row created inside a transaction raises TRANSACTION_CLOSED outside it", async () => {
    let created: Awaited<ReturnType<typeof ctx.db.user.create>>;
    await ctx.db.$transaction(async (tx) => {
      created = await tx.user.create({ data: { email, name: "tx-created" } });
    });
    expect(await ctx.db.user.count({ where: { email } })).toBe(1);
    await expectOrmError(created!.update({ name: "closed" }), "TRANSACTION_CLOSED");
    await expectOrmError(created!.delete(), "TRANSACTION_CLOSED");
  });

  test("an outer row called inside a transaction joins it and commits with it", async () => {
    const user = await ctx.db.user.create({ data: { email, name: "outer" } });
    await ctx.db.$transaction(async () => {
      await user.update({ name: "joined" });
    });
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email } })).toEqual(expect.objectContaining({ name: "joined" }));
    // A row write that fails rolls the whole transaction back.
    const other = await ctx.db.user.create({ data: { email: "outer2@x.com", name: "outer" } });
    try {
      await ctx.db.$transaction(async () => {
        await other.update({ name: "rollback" });
        await ctx.db.user.update({ where: { email }, data: { age: { increment: 1 } } } as never);
        throw new Error("boom");
      });
    } catch {
      // the plain callback error propagates unchanged
    }
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email: "outer2@x.com" } })).toEqual(expect.objectContaining({ name: "outer" }));
    expect(await ctx.db.user.findUniqueOrThrow({ where: { email } })).toEqual(expect.objectContaining({ age: null }));
  });

  test("createClient({ records: false }) removes methods and shadow keys, and $extend keeps the setting", async () => {
    const box = await sandbox(ctx.target);
    const clients: { $close(): Promise<void> }[] = [];
    try {
      const off = createClient({ adapter: box.adapter(true), records: false });
      const on = createClient({ adapter: box.adapter(false) });
      clients.push(off, on);
      // Client connections are lazy: initialize DDL on first use.
      await off.$transaction(async () => {});
      await off.user.create({ data: { email, name: "quiet" } });

      // records:false — runtime and type both lack the methods.
      const row = await off.user.findUniqueOrThrow({ where: { email } });
      for (const method of ["update", "delete", "forceDelete", "restore", "refresh"] as const) {
        expect(method in row).toBe(false);
      }
      // @ts-expect-error records:false removes update from the row type.
      const rowUpdate: unknown = row.update;
      expect(rowUpdate).toBeUndefined();
      // Delegate writes still work normally.
      expect((await off.user.update({ where: { email }, data: { name: "still works" } })).name).toBe("still works");

      // records:false attaches no shadow primary key on projections.
      const projection = await off.user.findFirstOrThrow({ where: { email }, select: { email: true } });
      expect(plain(projection)).toEqual({ email });
      expect(Object.keys(projection)).toEqual(["email"]);
      expect(Object.getOwnPropertyDescriptor(projection, "id")).toBeUndefined();
      // @ts-expect-error select projections with records:false also omit row methods.
      const projectionRefresh: unknown = projection.refresh;
      expect(projectionRefresh).toBeUndefined();

      // Nested rows lack methods and shadow keys too.
      await off.post.create({ data: { title: "off-nested", author: { connect: { id: row.id } } } });
      const nested = await off.user.findFirstOrThrow({ where: { email }, include: { posts: { select: { title: true } } } });
      expect("update" in nested.posts[0]).toBe(false);
      expect(Object.getOwnPropertyDescriptor(nested.posts[0], "id")).toBeUndefined();

      // records:false survives $extend({ omit }) in both runtime and type.
      const offExtended = off.$extend({ omit: { user: { age: true } } });
      const extendedOffRow = await offExtended.user.findUniqueOrThrow({ where: { email } });
      expect("update" in extendedOffRow).toBe(false);
      expect("refresh" in extendedOffRow).toBe(false);
      // @ts-expect-error $extend({ omit }) keeps records:false from createClient.
      const extendedOffUpdate: unknown = extendedOffRow.update;
      expect(extendedOffUpdate).toBeUndefined();
      const offProjection = await offExtended.user.findFirstOrThrow({ where: { email }, select: { email: true } });
      expect(Object.getOwnPropertyDescriptor(offProjection, "id")).toBeUndefined();

      // Default createClient (records omitted) keeps methods through $extend({ omit }).
      const onRow = await on.user.findUniqueOrThrow({ where: { email } });
      expect(typeof onRow.update).toBe("function");
      const onExtendedRow = await on.$extend({ omit: { user: { age: true } } }).user.findUniqueOrThrow({ where: { email } });
      expect(await onExtendedRow.update({ name: "on" })).toEqual(expect.objectContaining({ name: "on" }));
      const onProjection = await on.user.findFirstOrThrow({ where: { email }, select: { email: true } });
      expect(Object.getOwnPropertyDescriptor(onProjection, "id")?.enumerable).toBe(false);
      expect(onProjection.email).toBe(email);
    } finally {
      for (const db of clients) {
        await db.$close().catch(() => {});
      }
      await box.dispose();
    }
  });
});
