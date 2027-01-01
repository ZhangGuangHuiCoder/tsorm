// Active-row relation readers: `user.posts()` / `post.author()` resolve the current row by primary
// key and reuse the `include` path, so all relation shapes, soft-delete visibility and nested active
// rows behave identically to `include`. Multiple relations stay on `include` with no extra queries.
import { expect, test } from "bun:test";
import { createClient, eachDatabase, expectOrmError, makeUser, plain } from "../helpers/client.js";

eachDatabase("active row relations", (ctx) => {
  test("to-many reader returns active rows and accepts include sub-options", async () => {
    const user = await makeUser(ctx.db, { email: "rel@x.com" });
    const others = await makeUser(ctx.db, { email: "other@x.com" });
    await ctx.db.post.create({ data: { title: "a", published: true, views: 3, authorId: user.id } });
    await ctx.db.post.create({ data: { title: "b", published: false, views: 9, authorId: user.id } });
    await ctx.db.post.create({ data: { title: "c", authorId: others.id } });

    expect(typeof user.posts).toBe("function");
    const all = await user.posts();
    expect(all.map((p) => p.title).sort()).toEqual(["a", "b"]);
    expect(typeof all[0].update).toBe("function");
    expect(typeof all[0].author).toBe("function");
    expect(Object.keys(all[0])).not.toContain("update");

    const filtered = await user.posts({ where: { published: true }, select: { title: true, views: true } });
    expect(plain(filtered)).toEqual([{ title: "a", views: 3 }]);
    expect(typeof filtered[0].update).toBe("function");

    const paged = await user.posts({ orderBy: { views: "desc" }, skip: 1, take: 1 });
    expect(paged.map((p) => p.title)).toEqual(["a"]);
  });

  test("to-one reader returns null for optional relations and supports projections", async () => {
    const author = await makeUser(ctx.db, { email: "author@x.com" });
    const reviewer = await makeUser(ctx.db, { email: "reviewer@x.com" });
    const post = await ctx.db.post.create({ data: { title: "p", authorId: author.id, reviewerId: reviewer.id } });
    const bare = await ctx.db.post.create({ data: { title: "q", authorId: author.id } });

    expect((await post.author()).email).toBe("author@x.com");
    expect((await post.reviewer())?.email).toBe("reviewer@x.com");
    expect(await bare.reviewer()).toBeNull();
    expect(plain(await post.author({ select: { email: true } }))).toEqual({ email: "author@x.com" });
  });

  test("readers chain and nested rows carry their own readers", async () => {
    const user = await makeUser(ctx.db, { email: "chain@x.com" });
    const post = await ctx.db.post.create({ data: { title: "p", authorId: user.id } });
    const comment = await ctx.db.comment.create({ data: { body: "hi", postId: post.id, authorId: user.id } });

    const back = await (await post.author()).posts({ take: 1 });
    expect(back.map((p) => p.title)).toEqual(["p"]);

    const nested = await ctx.db.post.findFirstOrThrow({ include: { comments: true } });
    expect(typeof nested.comments[0].author).toBe("function");
    expect((await nested.comments[0].author()).email).toBe("chain@x.com");
    expect(typeof comment.delete).toBe("function");
  });

  test("covers junction, self and polymorphic inverse relations", async () => {
    const user = await makeUser(ctx.db, { email: "junction@x.com" });
    const friend = await makeUser(ctx.db, { email: "friend@x.com" });
    await ctx.db.user.update({ where: { id: user.id }, data: { following: { connect: [{ id: friend.id }] } } });
    expect((await user.following()).map((u) => u.email)).toEqual(["friend@x.com"]);

    const root = await ctx.db.category.create({ data: { name: "root", children: { create: [{ name: "child" }] } } });
    expect((await root.children()).map((c) => c.name)).toEqual(["child"]);
    const child = await ctx.db.category.findFirstOrThrow({ where: { name: "child" } });
    expect((await child.parent())?.name).toBe("root");

    const post = await ctx.db.post.create({ data: { title: "p", authorId: user.id, attachments: { create: [{ name: "a1" }, { name: "a2" }] } } });
    expect((await post.attachments()).map((a) => a.name).sort()).toEqual(["a1", "a2"]);
    expect((await user.attachments({ deleted: "include" })).map((a) => a.name)).toEqual([]);
  });

  test("respects soft-delete visibility on related rows", async () => {
    const account = await ctx.db.account.create({ data: { email: "soft@x.com", entries: { create: [{ title: "live" }, { title: "gone" }] } } });
    const gone = await ctx.db.entry.findFirstOrThrow({ where: { title: "gone" } });
    await gone.delete();

    expect((await account.entries()).map((e) => e.title)).toEqual(["live"]);
    expect((await account.entries({ deleted: "include" })).map((e) => e.title).sort()).toEqual(["gone", "live"]);
    expect((await account.entries({ deleted: "only" })).map((e) => e.title)).toEqual(["gone"]);
  });

  test("include data shadows the reader without issuing extra queries", async () => {
    const user = await makeUser(ctx.db, { email: "incl@x.com" });
    await ctx.db.post.create({ data: { title: "p", authorId: user.id } });

    const withPosts = await ctx.db.user.findFirstOrThrow({ where: { id: user.id }, include: { posts: true, profile: true } });
    expect(Array.isArray(withPosts.posts)).toBe(true);
    expect(typeof withPosts.posts).not.toBe("function");
    const before = ctx.queries().length;
    expect(withPosts.posts.map((p) => p.title)).toEqual(["p"]);
    expect(ctx.queries().length).toBe(before);
  });

  test("shares shadow keys, distinct fallback, records switch and transaction capture", async () => {
    const user = await makeUser(ctx.db, { email: "edge@x.com" });
    await ctx.db.post.create({ data: { title: "p", authorId: user.id } });

    const proj = await ctx.db.user.findFirstOrThrow({ select: { email: true } });
    expect(Object.keys(proj)).toEqual(["email"]);
    expect(await proj.posts()).toHaveLength(1);

    const distinct = await ctx.db.user.findFirstOrThrow({ select: { email: true }, distinct: ["email"] });
    await expectOrmError(distinct.posts(), "RECORD_NO_PRIMARY_KEY");

    const off = createClient({ adapter: ctx.adapter(), records: false });
    const offUser = await off.user.findFirstOrThrow({ where: { id: user.id } });
    // @ts-expect-error records:false removes relation readers from the row type.
    expect(offUser.posts).toBeUndefined();
    await off.$close();

    let captured: typeof user | undefined;
    await ctx.db.$transaction(async (tx) => {
      captured = await tx.user.findFirstOrThrow({ where: { id: user.id } });
      expect(await captured.posts()).toHaveLength(1);
    });
    await expectOrmError(captured!.posts(), "TRANSACTION_CLOSED");
  });
});
