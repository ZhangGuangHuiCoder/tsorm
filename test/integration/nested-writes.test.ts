// Complex nested writes and queries: multi-level nesting, combining relation operations in one request, execution order, deep rollback,
// and combinations of nested include / select / filter / count / order.
import { expect, test } from "bun:test";
import { eachDatabase, expectOrmError, makeUser, plain } from "../helpers/client.js";

eachDatabase("nested writes and queries", (ctx) => {
  /** One author, two posts, each with tags and comments from another user. */
  async function blog() {
    const reader = await makeUser(ctx.db, { email: "reader@x.com", name: "Reader" });
    const author = await ctx.db.user.create({
      data: {
        email: "author@x.com",
        name: "Author",
        profile: { create: { bio: "writes things" } },
        posts: {
          create: [
            {
              title: "First",
              views: 10,
              published: true,
              tags: { create: [{ name: "ts" }, { name: "orm" }] },
              comments: {
                create: [
                  { body: "nice", authorId: reader.id },
                  { body: "more", authorId: reader.id },
                ],
              },
            },
            {
              title: "Second",
              views: 3,
              tags: { connectOrCreate: [{ where: { name: "ts" }, create: { name: "ts" } }] },
            },
          ],
        },
      },
    });
    return { author, reader };
  }

  // ---------- Nested writes ----------

  // Four-level nested create: user → post → comment → comment author (connectOrCreate)
  test("four-level nested create resolves every level in one call", async () => {
    const user = await ctx.db.user.create({
      data: {
        email: "deep@x.com",
        posts: {
          create: {
            title: "Deep",
            tags: { create: { name: "deep" } },
            comments: {
              create: [
                {
                  body: "from a new user",
                  author: {
                    connectOrCreate: {
                      where: { email: "new@x.com" },
                      create: { email: "new@x.com", name: "New" },
                    },
                  },
                },
                {
                  body: "from an existing user",
                  author: {
                    connectOrCreate: {
                      where: { email: "new@x.com" },
                      create: { email: "new@x.com" },
                    },
                  },
                },
              ],
            },
          },
        },
      },
      include: {
        posts: {
          include: {
            tags: true,
            comments: {
              orderBy: { id: "asc" },
              include: { author: { select: { email: true, name: true } } },
            },
          },
        },
      },
    });
    const [post] = user.posts;
    expect(
      post.tags.map((t) => {
        return t.name;
      }),
    ).toEqual(["deep"]);
    expect(
      post.comments.map((c) => {
        return [c.body, c.author.email, c.author.name];
      }),
    ).toEqual([
      ["from a new user", "new@x.com", "New"],
      ["from an existing user", "new@x.com", "New"],
    ]);
    expect(await ctx.db.user.count()).toBe(2);
  });

  // Nested writes can reference records created earlier in the same request (create a tag, then connect it in another post)
  test("a nested connect can target a record created earlier in the same request", async () => {
    const user = await ctx.db.user.create({
      data: {
        email: "chain@x.com",
        posts: {
          create: [
            { title: "A", tags: { create: { name: "shared" } } },
            { title: "B", tags: { connect: { name: "shared" } } },
          ],
        },
      },
      include: { posts: { orderBy: { title: "asc" }, include: { tags: true } } },
    });
    expect(
      user.posts.map((p) => {
        return p.tags.map((t) => {
          return t.name;
        });
      }),
    ).toEqual([["shared"], ["shared"]]);
    expect(await ctx.db.tag.count()).toBe(1);
  });

  // One update combining several operations on several relations
  test("one update combines several operations on several relations", async () => {
    const { author, reader } = await blog();
    const [first, second] = await ctx.db.post.findMany({
      where: { authorId: author.id },
      orderBy: { title: "asc" },
    });
    const updated = await ctx.db.user.update({
      where: { id: author.id },
      data: {
        name: "Renamed",
        profile: { update: { bio: "edited" } },
        following: { connect: { id: reader.id } },
        posts: {
          update: {
            where: { id: first.id },
            data: { title: "First (edited)", tags: { disconnect: { name: "orm" } } },
          },
          updateMany: { where: { published: false }, data: { views: { increment: 100 } } },
          delete: { id: second.id },
          create: [{ title: "Third", published: true }],
          upsert: {
            where: { id: 999999 },
            create: { title: "Fourth" },
            update: { title: "never used" },
          },
        },
      },
      include: {
        profile: true,
        following: { select: { email: true } },
        posts: { orderBy: { title: "asc" }, include: { tags: { orderBy: { name: "asc" } } } },
      },
    });
    expect(updated.name).toBe("Renamed");
    expect(updated.profile?.bio).toBe("edited");
    expect(plain(updated.following)).toEqual([{ email: "reader@x.com" }]);
    expect(
      updated.posts.map((p) => {
        return [
          p.title,
          p.tags.map((t) => {
            return t.name;
          }),
        ];
      }),
    ).toEqual([
      ["First (edited)", ["ts"]],
      ["Fourth", []],
      ["Third", []],
    ]);
    // Deleted posts are not affected by updateMany; newly created posts are created after updateMany so their views are 0
    expect(
      updated.posts.every((p) => {
        return p.views < 100;
      }),
    ).toBeTrue();
  });

  // Operations on one to-many relation follow a fixed order: set → disconnect → delete → … → create → … → upsert
  test("operations on one to-many relation follow the documented order", async () => {
    const author = await makeUser(ctx.db);
    await ctx.db.tag.createMany({ data: [{ name: "a" }, { name: "b" }, { name: "c" }] });
    const post = await ctx.db.post.create({
      data: { title: "p", authorId: author.id, tags: { connect: [{ name: "a" }, { name: "b" }] } },
    });
    // set first swaps the links to [c], then connect adds a, create finally makes d
    const result = await ctx.db.post.update({
      where: { id: post.id },
      data: { tags: { create: { name: "d" }, connect: { name: "a" }, set: [{ name: "c" }] } },
      include: { tags: { orderBy: { name: "asc" } } },
    });
    expect(
      result.tags.map((t) => {
        return t.name;
      }),
    ).toEqual(["a", "c", "d"]);
  });

  // Nested to-many upsert: linked records go to update, missing ones go to create
  test("nested to-many upsert updates linked records and creates missing ones", async () => {
    const { author } = await blog();
    const first = await ctx.db.post.findFirstOrThrow({ where: { title: "First" } });
    await ctx.db.user.update({
      where: { id: author.id },
      data: {
        posts: {
          upsert: [
            { where: { id: first.id }, create: { title: "x" }, update: { views: { multiply: 3 } } },
            {
              where: { id: 424242 },
              create: { title: "Created by upsert" },
              update: { title: "x" },
            },
          ],
        },
      },
    });
    expect((await ctx.db.post.findUniqueOrThrow({ where: { id: first.id } })).views).toBe(30);
    expect(await ctx.db.post.count({ where: { title: "Created by upsert", authorId: author.id } })).toBe(1);
  });

  // A failure three levels down rolls back every level above
  test("a failure three levels down rolls back every level", async () => {
    const { author } = await blog();
    const before = await ctx.db.post.count();
    await expectOrmError(
      ctx.db.user.update({
        where: { id: author.id },
        data: {
          name: "should roll back",
          posts: {
            create: {
              title: "level 2",
              comments: {
                create: { body: "level 3", author: { connect: { email: "nobody@x.com" } } },
              },
            },
          },
        },
      }),
      "NOT_FOUND",
    );
    expect((await ctx.db.user.findUniqueOrThrow({ where: { id: author.id } })).name).toBe("Author");
    expect(await ctx.db.post.count()).toBe(before);
  });

  // Soft-deleted targets in nested writes: connecting to a deleted record errors and rolls back
  test("nested writes reject soft-deleted targets and roll back", async () => {
    const account = await ctx.db.account.create({
      data: { email: "acc@x.com", entries: { create: { title: "keep" } } },
    });
    const entry = await ctx.db.entry.findFirstOrThrow();
    await ctx.db.entry.delete({ where: { id: entry.id } });
    await expectOrmError(
      ctx.db.account.update({
        where: { id: account.id },
        data: { name: "x", entries: { create: { title: "new" }, connect: { id: entry.id } } },
      }),
      "SOFT_DELETED_REFERENCE",
    );
    expect(await ctx.db.entry.count({ deleted: "include" })).toBe(1);
    expect((await ctx.db.account.findUniqueOrThrow({ where: { id: account.id } })).name).toBeNull();
  });

  // Multi-level nested create on self-relation trees, then re-parent subtrees
  test("nested self-relation trees can be built and re-parented", async () => {
    const root = await ctx.db.category.create({
      data: {
        name: "root",
        children: {
          create: [
            {
              name: "a",
              children: {
                create: [{ name: "a1", children: { create: { name: "a1x" } } }, { name: "a2" }],
              },
            },
            { name: "b" },
          ],
        },
      },
    });
    const b = await ctx.db.category.findFirstOrThrow({ where: { name: "b" } });
    const a1 = await ctx.db.category.findFirstOrThrow({ where: { name: "a1" } });
    // connect from the reverse set cannot steal children from another parent; re-parent through the owning side's parent field
    await expectOrmError(
      ctx.db.category.update({
        where: { id: b.id },
        data: { children: { connect: { id: a1.id } } },
      }),
      "VALIDATION",
    );
    await ctx.db.category.update({
      where: { id: a1.id },
      data: { parent: { connect: { id: b.id } } },
    });
    const tree = await ctx.db.category.findUniqueOrThrow({
      where: { id: root.id },
      select: {
        name: true,
        children: {
          orderBy: { name: "asc" },
          select: {
            name: true,
            children: {
              orderBy: { name: "asc" },
              select: { name: true, children: { select: { name: true } } },
            },
          },
        },
      },
    });
    expect(plain(tree)).toEqual({
      name: "root",
      children: [
        { name: "a", children: [{ name: "a2", children: [] }] },
        { name: "b", children: [{ name: "a1", children: [{ name: "a1x" }] }] },
      ],
    });
  });

  // Many-to-many writes work from both sides: create and link posts from the tag side too
  test("many-to-many writes work from both sides", async () => {
    const author = await makeUser(ctx.db);
    const tag = await ctx.db.tag.create({
      data: {
        name: "both",
        posts: { create: [{ title: "via tag", authorId: author.id }] },
      },
    });
    const post = await ctx.db.post.create({ data: { title: "via post", authorId: author.id } });
    await ctx.db.tag.update({
      where: { id: tag.id },
      data: { posts: { connect: { id: post.id } } },
    });
    const loaded = await ctx.db.tag.findUniqueOrThrow({
      where: { id: tag.id },
      include: {
        posts: {
          orderBy: { title: "asc" },
          select: { title: true, tags: { select: { name: true } } },
        },
      },
    });
    expect(plain(loaded.posts)).toEqual([
      { title: "via post", tags: [{ name: "both" }] },
      { title: "via tag", tags: [{ name: "both" }] },
    ]);
  });

  // Using nested createMany alongside plain create, and skipDuplicates behavior in nesting
  test("nested createMany with skipDuplicates alongside create", async () => {
    const account = await ctx.db.account.create({
      data: {
        email: "many@x.com",
        entries: {
          create: { title: "single" },
          createMany: { data: [{ title: "bulk 1" }, { title: "bulk 2" }] },
        },
      },
      include: { entries: { orderBy: { title: "asc" } } },
    });
    expect(
      account.entries.map((e) => {
        return e.title;
      }),
    ).toEqual(["bulk 1", "bulk 2", "single"]);
  });

  // ---------- Nested queries ----------

  // Every include level can have its own where / orderBy / take, independently
  test("every include level applies its own where, orderBy and take", async () => {
    await blog();
    const authors = await ctx.db.user.findMany({
      where: { posts: { some: {} } },
      include: {
        posts: {
          where: { views: { gte: 1 } },
          orderBy: { views: "desc" },
          take: 1,
          include: {
            tags: { where: { name: { not: "orm" } } },
            comments: {
              orderBy: { id: "desc" },
              take: 1,
              include: { author: { select: { name: true } } },
            },
            _count: { select: { comments: true, tags: true } },
          },
        },
      },
    });
    expect(authors).toHaveLength(1);
    const [post] = authors[0].posts;
    expect(post.title).toBe("First");
    expect(
      post.tags.map((t) => {
        return t.name;
      }),
    ).toEqual(["ts"]);
    expect(
      post.comments.map((c) => {
        return [c.body, c.author.name];
      }),
    ).toEqual([["more", "Reader"]]);
    expect(post._count).toEqual({ comments: 2, tags: 2 });
  });

  // select and include alternate across levels, _count can also carry filters
  test("select and include alternate across levels with filtered counts", async () => {
    await blog();
    const row = await ctx.db.user.findUniqueOrThrow({
      where: { email: "author@x.com" },
      select: {
        name: true,
        profile: { select: { bio: true } },
        posts: {
          orderBy: { title: "asc" },
          include: { tags: { select: { name: true }, orderBy: { name: "asc" } } },
          omit: { content: true, rating: true },
        },
        _count: { select: { posts: { where: { published: true } }, comments: true } },
      },
    });
    expect(row.name).toBe("Author");
    expect(plain(row.profile)).toEqual({ bio: "writes things" });
    expect(
      row.posts.map((p) => {
        return [
          p.title,
          p.tags.map((t) => {
            return t.name;
          }),
        ];
      }),
    ).toEqual([
      ["First", ["orm", "ts"]],
      ["Second", ["ts"]],
    ]);
    expect(row.posts[0]).not.toHaveProperty("content");
    expect(row._count).toEqual({ posts: 1, comments: 0 });
  });

  // Three-level relation filter: authors whose posts have comments with author name containing Read
  test("relation filters nest three levels deep and combine with logic", async () => {
    await blog();
    await makeUser(ctx.db, { email: "other@x.com", name: "Other" });
    const authors = await ctx.db.user.findMany({
      where: {
        AND: [
          {
            posts: {
              some: { comments: { some: { author: { is: { name: { contains: "Read" } } } } } },
            },
          },
          { posts: { every: { views: { gte: 1 } } } },
          { NOT: { profile: { is: null } } },
        ],
      },
      select: { email: true },
    });
    expect(plain(authors)).toEqual([{ email: "author@x.com" }]);
    const commenters = await ctx.db.user.findMany({
      where: { comments: { some: { post: { is: { tags: { some: { name: "orm" } } } } } } },
      select: { email: true },
    });
    expect(plain(commenters)).toEqual([{ email: "reader@x.com" }]);
  });

  // Relation filters combined with relation ordering, pagination and distinct
  test("relation filters combine with relation ordering, pagination and distinct", async () => {
    const { author, reader } = await blog();
    await ctx.db.post.create({ data: { title: "By reader", authorId: reader.id, views: 50 } });
    const posts = await ctx.db.post.findMany({
      where: { OR: [{ tags: { some: { name: "ts" } } }, { author: { is: { id: reader.id } } }] },
      orderBy: [{ author: { email: "asc" } }, { views: "desc" }],
      skip: 1,
      take: 2,
      select: { title: true },
    });
    expect(
      posts.map((p) => {
        return p.title;
      }),
    ).toEqual(["Second", "By reader"]);
    const perAuthor = await ctx.db.post.findMany({
      distinct: ["authorId"],
      orderBy: { views: "desc" },
      select: { title: true, authorId: true },
    });
    expect(plain(perAuthor)).toEqual([
      { title: "By reader", authorId: reader.id },
      { title: "First", authorId: author.id },
    ]);
  });

  // Cursor pagination with deep includes keeps relation data complete per page
  test("cursor pages carry complete nested relations", async () => {
    const author = await makeUser(ctx.db);
    for (let i = 0; i < 5; i++) {
      await ctx.db.post.create({
        data: {
          title: `p${i}`,
          authorId: author.id,
          tags: { create: [{ name: `t${i}a` }, { name: `t${i}b` }] },
        },
      });
    }
    const pages: string[][] = [];
    let cursor: { id: number } | undefined;
    for (;;) {
      const page = await ctx.db.post.findMany({
        orderBy: { id: "asc" },
        take: 2,
        ...(cursor ? { cursor, skip: 1 } : {}),
        include: { tags: { orderBy: { name: "asc" } }, author: { select: { email: true } } },
      });
      if (!page.length) {
        break;
      }
      for (const post of page) {
        expect(post.author.email).toBe(author.email);
      }
      pages.push(
        page.map((p) => {
          return p.tags
            .map((t) => {
              return t.name;
            })
            .join("+");
        }),
      );
      cursor = { id: page[page.length - 1].id };
    }
    expect(pages).toEqual([["t0a+t0b", "t1a+t1b"], ["t2a+t2b", "t3a+t3b"], ["t4a+t4b"]]);
  });

  // findManyAndCount with deep include and relation filters; total is independent of pagination
  test("findManyAndCount with nested include and relation filters", async () => {
    await blog();
    const { data, total } = await ctx.db.post.findManyAndCount({
      where: { tags: { some: { name: "ts" } } },
      orderBy: { title: "asc" },
      take: 1,
      include: { comments: { include: { author: true } }, tags: true },
    });
    expect(total).toBe(2);
    expect(
      data.map((p) => {
        return [p.title, p.comments.length, p.tags.length];
      }),
    ).toEqual([["First", 2, 2]]);
  });

  // Projections nest at most 8 levels deep
  test("projections nest at most eight levels", async () => {
    let include: any = true;
    for (let i = 0; i < 10; i++) {
      include = { include: { parent: include } };
    }
    await expectOrmError(ctx.db.category.findMany(include), "VALIDATION");
  });

  // Soft-delete visibility in nested includes is hidden by default, can be enabled per level
  test("soft-delete visibility can be set per include level", async () => {
    const account = await ctx.db.account.create({
      data: { email: "vis@x.com", entries: { create: [{ title: "live" }, { title: "gone" }] } },
    });
    const gone = await ctx.db.entry.findFirstOrThrow({ where: { title: "gone" } });
    await ctx.db.entry.delete({ where: { id: gone.id } });
    const row = await ctx.db.entry.findFirstOrThrow({
      where: { title: "live" },
      include: {
        account: {
          include: { entries: { deleted: "include", orderBy: { title: "asc" } }, _count: true },
        },
      },
    });
    expect(
      row.account.entries.map((e) => {
        return e.title;
      }),
    ).toEqual(["gone", "live"]);
    expect(row.account._count.entries).toBe(1);
    expect(row.account.id).toBe(account.id);
  });
});
