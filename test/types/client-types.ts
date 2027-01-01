// Compile-time checks for generated client types, validated by `tsc -p tsconfig.types.json`. Never executed.
// Every @ts-expect-error line below MUST fail to compile on its successor, otherwise tsc will flag the directive as unused.
import { createClient, schema, type Models, type PostRow } from "../fixtures/client.ts";
import type { Client, RowMethods, Spec, WithRecords } from "../../src/index.ts";
import { createClient as coreCreateClient } from "../../src/core/client.ts";
import { mysql } from "../../src/adapters/mysql/index.ts";
import { postgres } from "../../src/adapters/postgres/index.ts";

/** A type is considered equal iff assignable in both directions; tolerates intersection-style shapes emitted by the generator. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const assert = <T extends true>() => {
  return undefined as unknown as T;
};

/** A returned row: its fields plus the active-row methods it carries on the prototype. */
type Row<M extends keyof Models> = Models[M]["row"] & RowMethods<Models, M>;

export async function checks() {
  const db = createClient({ connection: "postgresql://u:p@localhost/app" });

  // Field types on full record
  const user = await db.user.findUniqueOrThrow({ where: { id: 1 } });
  assert<Equal<typeof user.name, string | null>>();
  assert<Equal<typeof user.role, "admin" | "member">>();
  assert<Equal<typeof user.createdAt, Date>>();
  const maybe = await db.user.findUnique({ where: { email: "a" } });
  assert<Equal<typeof maybe, Row<"User"> | null>>();

  // select narrows fields, include attaches relations, omit strips fields
  const selected = await db.user.findMany({
    select: { email: true, posts: { select: { title: true } } },
  });
  assert<Equal<(typeof selected)[number], { email: string; posts: ({ title: string } & RowMethods<Models, "Post">)[] } & Omit<RowMethods<Models, "User">, "posts">>>();
  const included = await db.post.findFirstOrThrow({ include: { author: true, reviewer: true } });
  assert<Equal<typeof included.author, Row<"User">>>();
  assert<Equal<typeof included.reviewer, Row<"User"> | null>>();
  const omitted = await db.post.findFirstOrThrow({ omit: { content: true } });
  assert<Equal<Exclude<keyof typeof omitted, keyof RowMethods<Models, "Post">>, Exclude<keyof PostRow, "content">>>();

  // Active-row relation readers: to-many returns active rows, to-one returns a nullable row.
  const relUser = await db.user.findFirstOrThrow({ where: { id: 1 } });
  const relPosts = await relUser.posts({ where: { published: true }, select: { title: true } });
  assert<Equal<(typeof relPosts)[number], { title: string } & RowMethods<Models, "Post">>>();
  const relPost = await db.post.findFirstOrThrow({ where: { id: 1 } });
  assert<Equal<Awaited<ReturnType<typeof relPost.author>>, Row<"User">>>();
  assert<Equal<Awaited<ReturnType<typeof relPost.reviewer>>, Row<"User"> | null>>();
  // @ts-expect-error include-loaded relations are data, not callable readers.
  await included.author();
  // @ts-expect-error to-one readers reject where, matching include validation.
  await relPost.author({ where: { id: 1 } });
  // @ts-expect-error to-one readers reject take.
  await relPost.reviewer({ take: 1 });
  // @ts-expect-error to-many readers reject cursor.
  await relUser.posts({ cursor: { id: 1 } });

  // Scalar types
  const product = await db.product.findFirstOrThrow();
  assert<Equal<typeof product.price, string>>();
  assert<Equal<typeof product.stock, string>>();
  assert<Equal<typeof product.payload, Uint8Array | null>>();
  const account = await db.account.findFirstOrThrow();
  assert<Equal<NonNullable<typeof account.settings>["theme"], "light" | "dark">>();

  // Aggregate result types
  const agg = await db.post.aggregate({
    _count: true,
    _sum: { views: true },
    _avg: { views: true },
  });
  assert<Equal<typeof agg._count, number>>();
  assert<Equal<typeof agg._avg.views, number | null>>();

  // bigint fields support arithmetic updates; operands may be bigint or safe integer
  await db.product.update({ where: { sku: "s" }, data: { stock: { increment: 1n } } });
  await db.product.update({ where: { sku: "s" }, data: { stock: { decrement: 2 } } });

  // Chained $extend must match runtime merge semantics.
  const restoredFields = db.$extend({ omit: { user: { name: true } } }).$extend({ omit: { user: { name: false, age: true } } });
  const restoredUser = await restoredFields.user.findFirstOrThrow();
  assert<Equal<typeof restoredUser.name, string | null>>();
  // @ts-expect-error Subsequent omit still excludes age.
  restoredUser.age; // oxlint-disable-line no-unused-expressions
  // records is a createClient option (default true); $extend preserves whatever was chosen.
  const offClient = createClient({ connection: "postgresql://u:p@localhost/app", records: false });
  const offRow = await offClient.user.findFirstOrThrow({ where: { id: 1 } });
  // @ts-expect-error records:false removes update from the type.
  offRow.update; // oxlint-disable-line no-unused-expressions
  // @ts-expect-error records:false removes delete from the type.
  offRow.delete; // oxlint-disable-line no-unused-expressions
  // @ts-expect-error records:false removes relation readers too.
  offRow.posts; // oxlint-disable-line no-unused-expressions
  const offNested = await offClient.user.findFirstOrThrow({ where: { id: 1 }, include: { posts: true } });
  // @ts-expect-error records:false removes row methods from nested rows too.
  offNested.posts[0].update; // oxlint-disable-line no-unused-expressions
  const offExtendedRow = await offClient.$extend({ omit: { user: { age: true } } }).user.findFirstOrThrow({ where: { id: 1 } });
  // @ts-expect-error $extend({ omit }) keeps records:false from createClient.
  offExtendedRow.refresh; // oxlint-disable-line no-unused-expressions
  const offNoArgRow = await offClient.$extend().user.findFirstOrThrow({ where: { id: 1 } });
  // @ts-expect-error $extend() without arguments also keeps records:false.
  offNoArgRow.update; // oxlint-disable-line no-unused-expressions
  // Explicit true and the default both carry methods, also after $extend.
  await (await createClient({ connection: "postgresql://u:p@localhost/app", records: true }).user.findFirstOrThrow()).update({ name: "x" });
  await (await db.$extend({ omit: { user: { age: true } } }).user.findFirstOrThrow()).update({ name: "x" });
  // WithRecords handles the default S = Spec and explicit model specs without widening errors.
  const specOff: Client<WithRecords<Spec, false>> = coreCreateClient(schema, { adapter: mysql("mysql://u:p@localhost/app"), records: false });
  const modelsOn: Client<WithRecords<Models, true>> = coreCreateClient<Models>(schema, { adapter: mysql("mysql://u:p@localhost/app"), records: true });
  void specOff;
  void modelsOn;
  const overriddenVirtual = db
    .$extend({
      virtuals: {
        user: {
          label: {
            needs: {},
            compute: () => {
              return "text";
            },
          },
        },
      },
    })
    .$extend({
      virtuals: {
        user: {
          label: {
            needs: {},
            compute: () => {
              return 42;
            },
          },
        },
      },
    });
  const virtualUser = await overriddenVirtual.user.findFirstOrThrow();
  assert<Equal<typeof virtualUser.label, number>>();

  const numericStats = await db.product.aggregate({
    _sum: { price: true, stock: true },
    _avg: { price: true, stock: true },
  });
  assert<Equal<typeof numericStats._sum.price, string | null>>();
  assert<Equal<typeof numericStats._sum.stock, string | null>>();
  assert<Equal<typeof numericStats._avg.price, string | null>>();
  assert<Equal<typeof numericStats._avg.stock, string | null>>();
  await db.product.groupBy({
    by: ["sku"],
    _avg: { price: true },
    having: { price: { _avg: { gt: "0.50" } } },
  });
  // @ts-expect-error Non-numeric fields do not accept sum-aggregate filters.
  await db.user.groupBy({ by: ["email"], _count: true, having: { email: { _sum: { gt: 1 } } } });
  const booleanStats = await db.post.aggregate({ _min: { published: true } });
  assert<Equal<typeof booleanStats._min.published, boolean | null>>();

  // Single-value aggregates reuse aggregate's numeric result types
  const totalViews = await db.post.sum("views", { where: { published: true } });
  assert<Equal<typeof totalViews, number | null>>();
  const avgViews = await db.post.avg("views");
  assert<Equal<typeof avgViews, number | null>>();
  const minViews = await db.post.min("views", { deleted: "include" });
  const maxViews = await db.post.max("views");
  assert<Equal<typeof minViews, number | null>>();
  assert<Equal<typeof maxViews, number | null>>();
  const totalPrice = await db.product.sum("price");
  const avgPrice = await db.product.avg("price");
  const minPrice = await db.product.min("price");
  const maxPrice = await db.product.max("price");
  assert<Equal<typeof totalPrice, string | null>>();
  assert<Equal<typeof avgPrice, string | null>>();
  assert<Equal<typeof minPrice, string | null>>();
  assert<Equal<typeof maxPrice, string | null>>();
  const present = await db.user.exists({ where: { email: "a" } });
  assert<Equal<typeof present, boolean>>();
  await db.user.exists();
  // @ts-expect-error Non-numeric fields do not accept the single-value aggregates
  await db.post.sum("title");
  // @ts-expect-error Unknown fields do not either
  await db.post.avg("nope");
  // @ts-expect-error exists only accepts where and deleted
  await db.user.exists({ take: 1 });

  // Invalid inputs must fail at compile time
  // @ts-expect-error Unknown field
  await db.user.findMany({ where: { nope: 1 } });
  // @ts-expect-error findUnique requires a unique key
  await db.user.findUnique({ where: { name: "x" } });
  // @ts-expect-error Composite keys must supply every component
  await db.membership.findUnique({ where: { organization: "acme" } });
  await db.membership.update({
    where: { organization: "acme", email: "a" },
    // @ts-expect-error Composite primary-key components are not updatable
    data: { organization: "other" },
  });
  // @ts-expect-error Batch updates also forbid mutating composite primary keys
  await db.membership.updateMany({ where: { organization: "acme" }, data: { email: "b" } });
  // @ts-expect-error Batch updates require a where clause
  await db.user.updateMany({ data: { name: "x" } });
  // @ts-expect-error Batch update-and-return requires a where clause
  await db.user.updateManyAndReturn({ data: { name: "x" } });
  // @ts-expect-error Batch restore requires a where clause
  await db.account.restoreMany();
  // @ts-expect-error Batch delete requires a where clause
  await db.user.deleteMany();
  // @ts-expect-error Batch physical delete requires a where clause
  await db.user.forceDeleteMany();

  // $clear is the only explicit table-wipe entry point; the model name is type-checked
  await db.$clear("user", { force: true });
  await db.$clear("account");
  // @ts-expect-error Unknown model
  await db.$clear("nope");
  // @ts-expect-error @auto primary keys are read-only
  await db.user.create({ data: { id: 1, email: "a" } });
  // @ts-expect-error Missing required field
  await db.user.create({ data: { name: "no email" } });
  // @ts-expect-error Enum values are validated
  await db.user.create({ data: { email: "a", role: "owner" } });
  // @ts-expect-error Foreign-key columns and relation objects are mutually exclusive
  await db.post.create({ data: { title: "t", authorId: 1, author: { connect: { id: 1 } } } });
  await db.account.create({
    // @ts-expect-error JSON shape is validated
    data: { email: "a", settings: { theme: "blue", notifications: true, tags: [] } },
  });
}

// Pool sizing and target schema both live inside the connection URL; adapter options no longer accept pool or dbSchema.
export function poolOptions() {
  mysql("mysql://u:p@localhost/app?connectionLimit=10&minimumIdle=1&acquireTimeout=5000&idleTimeout=60");
  postgres("postgresql://u:p@localhost/app?max=10&connectionTimeoutMillis=5000&schema=app");
  // @ts-expect-error Pool sizing belongs in the connection URL
  mysql("mysql://u:p@localhost/app", { pool: { max: 10 } });
  // @ts-expect-error Pool sizing belongs in the connection URL
  postgres("postgresql://u:p@localhost/app", { pool: { max: 10 } });
  // @ts-expect-error Target schema goes in the connection URL's schema param
  postgres("postgresql://u:p@localhost/app", { dbSchema: "app" });
}

// The connection URL is the single entry point; adapter is no longer a client option, and createClient returns synchronously.
export function connectionOptions() {
  createClient({ connection: "mysql://u:p@localhost/app" });
  // @ts-expect-error connection is required
  createClient({});
  // @ts-expect-error adapter is no longer a client option
  createClient({ adapter: mysql("mysql://u:p@localhost/app"), connection: "mysql://u:p@localhost/app" });
}
