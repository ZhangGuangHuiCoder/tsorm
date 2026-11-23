// Compile-time checks for generated client types, validated by `tsc -p tsconfig.types.json`. Never executed.
// Every @ts-expect-error line below MUST fail to compile on its successor, otherwise tsc will flag the directive as unused.
import { createClient, type PostRow, type UserRow } from "../fixtures/client.ts";
import { sqlite } from "../../src/adapters/sqlite/index.ts";
import { mysql } from "../../src/adapters/mysql/index.ts";
import { postgres } from "../../src/adapters/postgres/index.ts";

/** A type is considered equal iff assignable in both directions; tolerates intersection-style shapes emitted by the generator. */
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const assert = <T extends true>() => {
  return undefined as unknown as T;
};

export async function checks() {
  const db = createClient({ connection: "file::memory:" });

  // Field types on full record
  const user = await db.user.findUniqueOrThrow({ where: { id: 1 } });
  assert<Equal<typeof user.name, string | null>>();
  assert<Equal<typeof user.role, "admin" | "member">>();
  assert<Equal<typeof user.createdAt, Date>>();
  const maybe = await db.user.findUnique({ where: { email: "a" } });
  assert<Equal<typeof maybe, UserRow | null>>();

  // select narrows fields, include attaches relations, omit strips fields
  const selected = await db.user.findMany({
    select: { email: true, posts: { select: { title: true } } },
  });
  assert<Equal<(typeof selected)[number], { email: string; posts: { title: string }[] }>>();
  const included = await db.post.findFirstOrThrow({ include: { author: true, reviewer: true } });
  assert<Equal<typeof included.author, UserRow>>();
  assert<Equal<typeof included.reviewer, UserRow | null>>();
  const omitted = await db.post.findFirstOrThrow({ omit: { content: true } });
  assert<Equal<keyof typeof omitted, Exclude<keyof PostRow, "content">>>();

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
  mysql({ connection: "mysql://u:p@localhost/app?connectionLimit=10&minimumIdle=1&acquireTimeout=5000&idleTimeout=60" });
  postgres({ connection: "postgresql://u:p@localhost/app?max=10&connectionTimeoutMillis=5000&schema=app" });
  // @ts-expect-error Pool sizing belongs in the connection URL
  mysql({ connection: "mysql://u:p@localhost/app", pool: { max: 10 } });
  // @ts-expect-error Pool sizing belongs in the connection URL
  postgres({ connection: "postgresql://u:p@localhost/app", pool: { max: 10 } });
  // @ts-expect-error Target schema goes in the connection URL's schema param
  postgres({ connection: "postgresql://u:p@localhost/app", dbSchema: "app" });
  // @ts-expect-error SQLite has a single connection only; no pooling allowed
  sqlite({ connection: "file::memory:", pool: { max: 4 } });
}

// The connection URL is the single entry point; adapter is no longer a client option, and createClient returns synchronously.
export function connectionOptions() {
  createClient({ connection: "file::memory:" });
  // @ts-expect-error connection is required
  createClient({});
  // @ts-expect-error adapter is no longer a client option
  createClient({ adapter: sqlite(), connection: "file::memory:" });
}
